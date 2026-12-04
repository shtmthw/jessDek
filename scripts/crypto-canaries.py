"""Canary runs: break the crypto on purpose, one way at a time, and check the attack tests catch it.

Usage, from the repo root (server tests need Postgres, as for `npm test -w apps/server`):
    export DATABASE_URL=… DATABASE_URL_TEST=…
    python3 scripts/crypto-canaries.py /tmp/canaries.json

Each break must turn at least one attack test red (*.attacks.test.ts, apps/server/test/attacks.test.ts).
Each mutation must match exactly once. Backups live inside the repo (.canary-backup/), every file is
restored and compared byte for byte after its run, and every test run is capped in memory and time
(systemd-run, Linux). See CRYPTO.md.
"""
import filecmp
import json
import os
import shutil
import subprocess
import sys

ROOT = os.getcwd()
BACKUP = os.path.join(ROOT, '.canary-backup')
OUT = sys.argv[1]
CAP = ['systemd-run', '--user', '--scope', '-q', '-p', 'MemoryMax=3G', '-p', 'MemorySwapMax=0',
       'timeout', '300']
WEB = ('apps/web', ['src/lib/pqc.attacks.test.ts', 'src/features/media/attacks.test.ts'])
SERVER = ('apps/server', ['test/attacks.test.ts'])

PQC = 'apps/web/src/lib/pqc.ts'
SECURE = 'apps/web/src/features/media/secure.ts'
FETCH = 'apps/web/src/features/media/fetch.ts'
AUTH = 'apps/server/src/auth.ts'

MUTATIONS = [
    ('Encryption becomes a no-op (plaintext on the wire)', WEB, [
        (PQC, 'new Uint8Array(await crypto.subtle.encrypt(params(iv), k, plain as BufferSource)),',
         '(void params(iv), void k, plain.slice()),'),
        (PQC, 'new Uint8Array(await crypto.subtle.decrypt(params(iv), k, sealed as BufferSource)),',
         '(void params(iv), void k, sealed.slice()),')]),
    ('Both directions share one nonce space', WEB, [
        (SECURE, "const out = role === 'requester' ? FROM_REQUESTER : FROM_HOLDER;", 'const out = FROM_REQUESTER;'),
        (SECURE, "const into = role === 'requester' ? FROM_HOLDER : FROM_REQUESTER;", 'const into = FROM_REQUESTER;')]),
    ('The receive counter never advances', WEB, [
        (SECURE, 'const iv = nonce(into, receivedFrames++);', 'const iv = nonce(into, receivedFrames);')]),
    ('A fixed key instead of the handshake secret', WEB, [
        (SECURE, "return kdf('media', shared, transcriptHash(hello, accept));",
         'return (void kdf, void shared, void transcriptHash, void hello, void accept, new Uint8Array(32));')]),
    ('The key ignores the handshake transcript', WEB, [
        (SECURE, "return kdf('media', shared, transcriptHash(hello, accept));",
         "return (void transcriptHash, void hello, void accept, kdf('media', shared, new Uint8Array(0)));")]),
    ('The handshake version is not checked', WEB, [
        (SECURE, 'bytes[1] !== HANDSHAKE_VERSION', 'false')]),
    ('The key-derivation label ignores the job', WEB, [
        (PQC, '`jessdek/v1/${context}`', '`jessdek/v1/media`'), ]),
    ('The received file’s hash is not checked', WEB, [
        (FETCH, "if (result.digest !== expected.digest) return fail('HASH', 'HASH');",
         "if (false as boolean) return fail('HASH', 'HASH');")]),
    ('Session tokens: any HMAC algorithm accepted', SERVER, [
        (AUTH, "{ algorithms: ['HS256'] }", '{}')]),
    ('Session tokens: signature not verified', SERVER, [
        (AUTH, "import { SignJWT, jwtVerify } from 'jose';", "import { SignJWT, decodeJwt, jwtVerify } from 'jose';"),
        (AUTH, "const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });",
         'const payload = (void jwtVerify, decodeJwt(token));')]),
    ('Passwords: every password verifies', SERVER, [
        (AUTH, 'return await verify(passwordHash, password);',
         'return (await verify(passwordHash, password)) || true;')]),
]


def run(target):
    cwd, files = target
    report = os.path.join(BACKUP, 'report.json')
    env = dict(os.environ)
    subprocess.run(CAP + ['npx', 'vitest', 'run', *files, '--reporter=json', f'--outputFile={report}',
                          '--testTimeout=15000'], cwd=os.path.join(ROOT, cwd), env=env,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    data = json.load(open(report))
    failed = [a['fullName'] for t in data['testResults'] for a in t['assertionResults']
              if a['status'] == 'failed']
    total = sum(len(t['assertionResults']) for t in data['testResults'])
    return failed, total, data.get('success', False)


os.makedirs(BACKUP, exist_ok=True)
results = []
missed = []
baseline = {name: run(t) for name, t in [('web', WEB), ('server', SERVER)]}
for label, (failed, total, _ok) in baseline.items():
    if failed:
        raise SystemExit(f'baseline {label} has failures: {failed}')
results.append({'mutation': 'none (baseline)', 'web_total': baseline['web'][1], 'server_total': baseline['server'][1]})

for name, target, edits in MUTATIONS:
    files = sorted({f for f, _, _ in edits})
    for f in files:
        shutil.copy2(f, os.path.join(BACKUP, os.path.basename(f) + '.orig'))
    try:
        for f, old, new in edits:
            text = open(f).read()
            if text.count(old) != 1:
                raise SystemExit(f'{name}: expected one match in {f} for {old!r}, found {text.count(old)}')
            open(f, 'w').write(text.replace(old, new, 1))
        failed, total, _ = run(target)
    finally:
        for f in files:
            shutil.copy2(os.path.join(BACKUP, os.path.basename(f) + '.orig'), f)
            if not filecmp.cmp(f, os.path.join(BACKUP, os.path.basename(f) + '.orig'), shallow=False):
                raise SystemExit(f'RESTORE FAILED for {f}')
    results.append({'mutation': name, 'failed': failed, 'total': total})
    print(f'{len(failed):2d} red  {name}', flush=True)
    if not failed:
        missed.append(name)

json.dump(results, open(OUT, 'w'), indent=1)
shutil.rmtree(BACKUP)
print('all files restored and verified; backups removed')
if missed:
    raise SystemExit(f'NOT CAUGHT by any attack test: {missed}')
