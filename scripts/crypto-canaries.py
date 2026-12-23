"""Canary runs: break the security on purpose, one way at a time, and check the tests catch it.

Usage, from the repo root (server tests need Postgres, as for `npm test -w apps/server`):
    export DATABASE_URL=… DATABASE_URL_TEST=…
    python3 scripts/crypto-canaries.py /tmp/canaries.json

Each break must turn at least one test red: the attack tests (*.attacks.test.ts,
apps/server/test/attacks.test.ts, abuse.test.ts), the trust store's and the server's session and
device tests. The crypto (CRYPTO.md) and the hardening (HARDENING.md) both have breaks here.
Each mutation must match exactly once. CANARY_ONLY=<text> runs only the breaks whose name contains it
(for checking a new defence's breaks; CI and the final check run them all). Backups live inside the repo (.canary-backup/), every file is
restored and compared byte for byte after its run, and every test run is capped in time, and in
memory too where systemd can do it (a systemd user session; CI runners usually have none, so there
the runs are only time-capped; CANARY_CAP=none forces that). See CRYPTO.md. CI runs this before
the tests; the exit code is non-zero if any break goes uncaught or any file fails to restore.
"""
import filecmp
import json
import os
import shutil
import subprocess
import sys
import time

STARTED = time.monotonic()
ROOT = os.getcwd()
BACKUP = os.path.join(ROOT, '.canary-backup')
OUT = sys.argv[1]
TIME_CAP = ['timeout', '300']


def systemd_scopes_work():
    """True if `systemd-run --user --scope` works here (it needs a systemd user session)."""
    try:
        return subprocess.run(['systemd-run', '--user', '--scope', '-q', 'true'], timeout=15,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


if os.environ.get('CANARY_CAP') != 'none' and systemd_scopes_work():
    CAP = ['systemd-run', '--user', '--scope', '-q', '-p', 'MemoryMax=3G', '-p', 'MemorySwapMax=0',
           *TIME_CAP]
else:
    CAP = TIME_CAP
    print('no systemd scopes (or CANARY_CAP=none): test runs are only time-capped, not memory-capped',
          flush=True)
WEB = ('apps/web', ['src/lib/pqc.attacks.test.ts', 'src/features/media/attacks.test.ts',
                    'src/features/media/serve.attacks.test.ts', 'src/features/devices/trust.test.ts',
                    'src/features/devices/vouch.test.ts',
                    'src/features/messages/epochKeys.attacks.test.ts',
                    'src/features/messages/epochKeys.history.test.ts',
                    'src/features/messages/epochs.attacks.test.ts',
                    'src/features/messages/seal.attacks.test.ts',
                    'src/features/messages/open.attacks.test.ts',
                    'src/features/messages/openWorker.test.ts',
                    'src/features/messages/send.test.ts',
                    'src/features/messages/files.test.ts',
                    'src/features/messages/rules.test.ts',
                    'src/features/messages/reactions.attacks.test.ts'])
SERVER = ('apps/server', ['test/attacks.test.ts', 'test/devices.test.ts', 'test/sessions.test.ts',
                          'test/abuse.test.ts', 'test/relay.attacks.test.ts', 'test/messageIds.attacks.test.ts',
                          'test/epochs.attacks.test.ts', 'test/messages.attacks.test.ts',
                          'test/reactions.attacks.test.ts', 'test/history.attacks.test.ts',
                          'test/vouch.attacks.test.ts'])
# The group size cap (it bounds the devices one epoch must reach): run on its own, the file is slow.
GROUPS = ('apps/server', ['test/requests.test.ts'])
# Roulette (CRYPTO.md §5) has its own tests on both sides, so its breaks run only those.
ROULETTE_WEB = ('apps/web', ['src/features/roulette/session.attacks.test.ts',
                             'src/features/roulette/live.test.ts',
                             'src/features/roulette/games/table.attacks.test.ts'])
ROULETTE_SERVER = ('apps/server', ['test/address.test.ts', 'test/rouletteQueue.test.ts',
                                   'test/guests.attacks.test.ts', 'test/roulette.attacks.test.ts',
                                   'test/reports.attacks.test.ts'])

R_SESSION = 'apps/web/src/features/roulette/session.ts'
R_LIVE = 'apps/web/src/features/roulette/live.ts'
R_TABLE = 'apps/web/src/features/roulette/games/table.ts'
R_ADDRESS = 'apps/server/src/address.ts'
R_GUESTS = 'apps/server/src/services/guests.ts'
R_QUEUE = 'apps/server/src/services/rouletteQueue.ts'
R_SOCKET = 'apps/server/src/roulette.ts'
R_REPORTS = 'apps/server/src/services/reports.ts'
R_CLI = 'apps/server/src/cli/reports.ts'
R_APP = 'apps/server/src/app.ts'
R_RESOLVERS = 'apps/server/src/resolvers.ts'
R_SAFETY = 'apps/server/src/services/safety.ts'
PQC = 'apps/web/src/lib/pqc.ts'
SECURE = 'apps/web/src/features/media/secure.ts'
FETCH = 'apps/web/src/features/media/fetch.ts'
SERVE = 'apps/web/src/features/media/serve.ts'
TRUST = 'apps/web/src/features/devices/trust.ts'
AUTH = 'apps/server/src/auth.ts'
DEVICES = 'apps/server/src/services/devices.ts'
SESSIONS = 'apps/server/src/services/sessions.ts'
RESOLVERS = 'apps/server/src/resolvers.ts'
APP = 'apps/server/src/app.ts'
CONFIG = 'apps/server/src/config.ts'
LIMITS = 'apps/server/src/limits.ts'
USERS = 'apps/server/src/services/users.ts'
RELAY = 'apps/server/src/relay.ts'
MEDIA = 'apps/server/src/services/media.ts'
MESSAGES = 'apps/server/src/services/messages.ts'
BYTES = 'apps/server/src/bytes.ts'
EPOCH_KEYS = 'apps/web/src/features/messages/epochKeys.ts'
EPOCHS = 'apps/web/src/features/messages/epochs.ts'
SERVER_EPOCHS = 'apps/server/src/services/epochs.ts'
HISTORY = 'apps/server/src/services/history.ts'
SERVER_VOUCH = 'apps/server/src/services/vouch.ts'
VOUCH = 'apps/web/src/features/devices/vouch.ts'
CONVERSATIONS = 'apps/server/src/services/conversations.ts'
REQUESTS = 'apps/server/src/services/requests.ts'
SEAL = 'apps/web/src/features/messages/seal.ts'
PAYLOAD = 'apps/web/src/features/messages/payload.ts'
OPEN = 'apps/web/src/features/messages/open.ts'
OPENER = 'apps/web/src/features/messages/opener.ts'
OPEN_WORKER = 'apps/web/src/features/messages/openWorker.ts'
OPEN_JOBS = 'apps/web/src/features/messages/openJobs.ts'
REACTION_SEAL = 'apps/web/src/features/messages/reactionSeal.ts'
SEND_REACTION = 'apps/web/src/features/messages/sendReaction.ts'
SERVER_REACTIONS = 'apps/server/src/services/reactions.ts'
FILES = 'apps/web/src/features/messages/files.ts'
SEND = 'apps/web/src/features/messages/send.ts'
RULES = 'apps/web/src/features/messages/rules.ts'

MUTATIONS = [
    ('Encryption becomes a no-op (plaintext on the wire)', WEB, [
        (PQC, 'new Uint8Array(await crypto.subtle.encrypt(params(iv, aad), k, plain as BufferSource)),',
         '(void params(iv, aad), void k, plain.slice()),'),
        (PQC, 'new Uint8Array(await crypto.subtle.decrypt(params(iv, aad), k, sealed as BufferSource)),',
         '(void params(iv, aad), void k, sealed.slice()),')]),
    ('Encryption becomes a no-op on plain HTTP (the JavaScript cipher)', WEB, [
        (PQC, 'seal: async (iv, plain, aad) => gcm(k, iv, aad).encrypt(plain),',
         'seal: async (iv, plain, aad) => (void gcm(k, iv, aad), plain.slice()),'),
        (PQC, 'open: async (iv, sealed, aad) => gcm(k, iv, aad).decrypt(sealed),',
         'open: async (iv, sealed, aad) => (void gcm(k, iv, aad), sealed.slice()),')]),
    # Message encryption (CRYPTO.md §3): where a ciphertext belongs.
    ('The AAD is ignored (WebCrypto)', WEB, [
        (PQC, '...(aad && { additionalData: aad as BufferSource }),', '...(void aad, {}),')]),
    ('The AAD is ignored on plain HTTP (the JavaScript cipher)', WEB, [
        (PQC, 'gcm(k, iv, aad).encrypt(plain)', '(void aad, gcm(k, iv)).encrypt(plain)'),
        (PQC, 'gcm(k, iv, aad).decrypt(sealed)', '(void aad, gcm(k, iv)).decrypt(sealed)')]),
    ('Message encryption accepts an empty AAD', WEB, [
        (PQC, "if (!aad?.length) throw new TypeError('Message encryption needs AAD');", '')]),
    ('A message’s AAD leaves out the message id', WEB, [
        (PQC, '    conversationId,\n    messageId,\n    senderId,\n    deviceId,\n    field,\n    uint32(',
         '    conversationId,\n    senderId,\n    deviceId,\n    field,\n    uint32(')]),
    ('A message’s AAD lets a key generation wrap round to another', WEB, [
        (PQC, "if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`Invalid ${what}`);",
         'void what;')]),
    ('Both directions share one nonce space', WEB, [
        (SECURE, "const out = role === 'requester' ? FROM_REQUESTER : FROM_HOLDER;", 'const out = FROM_REQUESTER;'),
        (SECURE, "const into = role === 'requester' ? FROM_HOLDER : FROM_REQUESTER;", 'const into = FROM_REQUESTER;')]),
    ('The receive counter never advances', WEB, [
        (SECURE, 'const iv = nonce(into, receivedFrames++);', 'const iv = nonce(into, receivedFrames);')]),
    ('A fixed key instead of the handshake secret', WEB, [
        (SECURE, "return kdf('media', shared, transcriptHash(binding, hello, accept));",
         'return (void kdf, void shared, void transcriptHash, void binding, void hello, void accept, new Uint8Array(32));')]),
    ('The key ignores the handshake transcript', WEB, [
        (SECURE, "return kdf('media', shared, transcriptHash(binding, hello, accept));",
         "return (void transcriptHash, void binding, void hello, void accept, kdf('media', shared, new Uint8Array(0)));")]),
    ('The handshake version is not checked', WEB, [
        (SECURE, 'bytes[1] !== HANDSHAKE_VERSION', 'false')]),
    ('A tab on an older handshake version isn’t told to reload', WEB, [
        (SECURE, 'markOutdated();', 'void markOutdated;')]),
    ('The key-derivation label ignores the job', WEB, [
        (PQC, 'concatBytes(new TextEncoder().encode(`jessdek/v1/${context}`), SEPARATOR, extra)',
         'concatBytes(new TextEncoder().encode(`jessdek/v1/media`), SEPARATOR, extra)'), ]),
    # Device keys (CNSA_PLAN.md phase C1).
    ('ML-DSA verification accepts any signature', WEB, [
        (PQC, 'return ml_dsa87.verify(signature, message, publicKey, { context: signLabel(context) });',
         'return (ml_dsa87.verify(signature, message, publicKey, { context: signLabel(context) }), true);')]),
    ('Signatures ignore the job (one context for media and messages)', WEB, [
        (PQC, 'new TextEncoder().encode(`jessdek/v1/${context}`);',
         '(void context, new TextEncoder().encode(`jessdek/v1/media`));')]),
    ('The holder doesn’t check the requester’s signature', WEB, [
        (SECURE, "requesterKey,\n        )\n      )", "requesterKey,\n        ) && false\n      )")]),
    ('The requester doesn’t check the holder’s signature', WEB, [
        (SECURE, "holderKey,\n        )\n      )", "holderKey,\n        ) && false\n      )")]),
    ('The requester sends its HELLO to an untrusted holder', WEB, [
        (SECURE, "if (!holderKey) throw new HandshakeError('UNTRUSTED_DEVICE');",
         "if (false as boolean) throw new HandshakeError('UNTRUSTED_DEVICE');")]),
    ('The signatures and key leave out the request id', WEB, [
        (SECURE, "'jessdek media handshake v4',\n    requestId,", "'jessdek media handshake v4',\n    (void requestId, 'any'),")]),
    ('A pending (unapproved) device is trusted', WEB, [
        (TRUST, "entry !== undefined && entry.state === 'trusted'",
         "entry !== undefined && entry.state !== 'rejected'")]),
    ('History: a pending (unapproved) sender device is trusted to open messages', WEB, [
        (TRUST, "entry && entry.state === 'trusted' && !entry.keyChanged ?",
         "entry && entry.state !== 'rejected' && !entry.keyChanged ?")]),
    ('A changed key under a known device id replaces the old one', WEB, [
        (TRUST, '    const first = !entry.keyChanged;\n    entry.keyChanged = true;',
         '    const first = !entry.keyChanged;\n    entry.publicKey = key;')]),
    # Device KEM keys (CRYPTO.md, "Device keys").
    ('A device’s KEM key is kept without checking its signature', WEB, [
        (TRUST, '  if (!check(d.userId, entry.publicKey, kemKey, signature)) return false;',
         '  void signature;')]),
    ('A device that signed a second KEM key gets it swapped in', WEB, [
        (TRUST, 'refused for good, and the first one is kept.\n  const first = !entry.keyChanged;\n  entry.keyChanged = true;',
         'refused for good, and the first one is kept.\n  const first = !entry.keyChanged;\n  entry.kemPublicKey = kemKey;')]),
    ('An untrusted (pending, rejected, removed) device’s KEM key is handed out', WEB, [
        (TRUST, "  return usable(entry) ? (entry.kemPublicKey ?? null) : null;",
         "  return entry ? (entry.kemPublicKey ?? null) : null;")]),
    ('The KEM-key signature leaves out the user id', WEB, [
        (PQC, '  encodeFields(userId, signingKey, kemKey);', '  encodeFields((void userId, signingKey), kemKey);')]),
    ('KEM-key signatures share the media context', WEB, [
        (PQC, "sign.sign('kem-key', kemKeyBinding(", "sign.sign('media', kemKeyBinding("),
        (PQC, "sign.verify('kem-key', signature, kemKeyBinding(", "sign.verify('media', signature, kemKeyBinding(")]),
    ('A device’s KEM key can be replaced once set', SERVER, [
        (DEVICES, '  if (device.kemPublicKey) return settled(device);\n', ''),
        (DEVICES, '      where: { ...where, kemPublicKey: null },\n', '      where,\n')]),
    ('Two KEM-key publishes at once can both win', SERVER, [
        (DEVICES, '      where: { ...where, kemPublicKey: null },\n', '      where,\n')]),
    ('Any account or session can publish a device’s KEM key', SERVER, [
        (DEVICES, '  const where = { id, userId, sessionId, removedAt: null, session: liveSession() };',
         '  const where = { id, removedAt: null, session: (void [userId, sessionId], liveSession()) };')]),
    ('Live connections can claim any user’s device', SERVER, [
        (DEVICES, 'where: { id: deviceId, userId, sessionId, removedAt: null, session: liveSession() },',
         'where: { id: deviceId },')]),
    ('Live connections can claim another session’s device of the same account', SERVER, [
        (DEVICES, 'where: { id: deviceId, userId, sessionId, removedAt: null, session: liveSession() },',
         'where: { id: deviceId, userId, removedAt: null, session: (void sessionId, liveSession()) },')]),
    ('A strict-mode first look still trusts what it finds', WEB, [
        (TRUST, 'const firstSight = trust.people[userId] === undefined && !trust.strict;',
         'const firstSight = trust.people[userId] === undefined;')]),
    ('The received file’s hash is not checked', WEB, [
        (FETCH, "if (result.digest !== expected.digest) return fail('HASH', 'HASH');",
         "if (false as boolean) return fail('HASH', 'HASH');")]),
    ('A holder can stall a download forever (no progress check)', WEB, [
        (FETCH, "if (left === 0 || moved < Math.min(MIN_PROGRESS_BYTES, left)) return fail('SLOW');",
         "if ((void left, void moved, false as boolean)) return fail('SLOW');")]),
    ('A holder can put off starting forever (no deadline for `head`)', WEB, [
        (FETCH, "headBy = setTimeout(() => fail('SLOW'), TRANSFER_IDLE_MS);",
         "headBy = setTimeout(() => undefined, TRANSFER_IDLE_MS);")]),
    ('A requester can hold a serve slot forever (no progress check)', WEB, [
        (SERVE, 'if (left > 0 && now - windowStart < Math.min(MIN_PROGRESS_BYTES, left)) return finish();',
         'if ((void left, void now, false as boolean)) return finish();')]),
    ('A requester that never asks keeps the holder’s channel open', WEB, [
        (SERVE, 'const asked = setTimeout(finish, TRANSFER_IDLE_MS);',
         'const asked = setTimeout(() => undefined, TRANSFER_IDLE_MS);')]),
    ('Session tokens: any HMAC algorithm accepted', SERVER, [
        (AUTH, "{ algorithms: ['HS256'] }", '{}')]),
    ('Session tokens: signature not verified', SERVER, [
        (AUTH, "import { SignJWT, jwtVerify } from 'jose';", "import { SignJWT, decodeJwt, jwtVerify } from 'jose';"),
        (AUTH, "const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });",
         'const payload = (void jwtVerify, decodeJwt(token));')]),
    ('Passwords: every password verifies', SERVER, [
        (AUTH, 'return await verify(argon, password);',
         'return (await verify(argon, password)) || true;')]),
    # The pepper: argon2id hashes sealed with AES-256-GCM under a key outside the database.
    ('Sign-in skips the password check for an account that doesn’t exist (timing)', SERVER, [
        (USERS, '    : (await burnPasswordCheck(password), false);',
         '    : (void burnPasswordCheck, false);')]),
    ('Passwords: a bare argon2id hash (no pepper) is accepted', SERVER, [
        (AUTH, 'if (!stored.startsWith(prefix)) return null;',
         "if (!stored.startsWith(prefix)) return stored.startsWith('$argon2') ? stored : null;")]),
    ('Passwords: a pepper being rotated out still opens hashes at sign-in', SERVER, [
        (AUTH, 'const argon = openPasswordHash(stored, userId);',
         'const argon = openPasswordHash(stored, userId) ?? previousPeppers.map(({ key, prefix }) => '
         'openPasswordHash(stored, userId, key, prefix)).find(Boolean) ?? null;')]),
    ('Passwords: the sealed hash is not bound to its account', SERVER, [
        (AUTH, "Buffer.from(`jessdek/v1/password\\0${userId}`, 'utf8');",
         "Buffer.from(`jessdek/v1/password\\0${void userId ?? ''}`, 'utf8');")]),
    # Server-side sessions (HARDENING.md §1).
    ('Sessions: an ended (signed-out, removed) session’s cookie still works', SERVER, [
        (SESSIONS, '    session.revokedAt ||\n', '')]),
    ('Sessions: a session unused for 30 days still works', SERVER, [
        (SESSIONS, '    session.revokedAt ||\n    session.expiresAt.getTime() <= now\n', '    session.revokedAt\n')]),
    ('Sessions: a token can name another account’s session', SERVER, [
        (SESSIONS, '    session.userId !== claims.userId ||\n', '')]),
    ('Sessions: tokens from before sessions (no session id) are read', SERVER, [
        (AUTH, 'return userId && SESSION_ID.test(sessionId) ? { userId, sessionId } : null;',
         'return userId ? { userId, sessionId } : null;')]),
    ('Signing out only clears the cookie (the session stays live)', SERVER, [
        (RESOLVERS, '      // Ends the session on the server too, so a copy of the cookie stops working.\n'
                    '      if (ctx.sessionId) await sessions.endSession(ctx.sessionId);\n', '')]),
    ('A new sign-in leaves the browser’s old session live', SERVER, [
        (RESOLVERS, '  if (ctx.sessionId) await sessions.endSession(ctx.sessionId);\n  const { sessionId, token }',
         '  const { sessionId, token }')]),
    ('Removing a device leaves its browser signed in', SERVER, [
        (DEVICES, '    await endSession(device.sessionId);\n    return true;\n', '')]),
    ('Ending a session leaves its sockets open', SERVER, [
        (SESSIONS, "      socket.close(SESSION_ENDED_CLOSE, 'Session ended');", '      void SESSION_ENDED_CLOSE;'),
        (SESSIONS, '    setTimeout(() => socket.terminate(), 1000).unref();', '')]),
    ('A socket still acts for its session after the session ends', SERVER, [
        (APP, 'const live = s && socketIsLive(s.sessionId, socket) ? s : null;',
         'const live = (void socketIsLive, s ?? null);')]),
    # The media relay, attacked through the real server (test/relay.attacks.test.ts).
    ('Relay: anyone signed in can join with a peer id they know', SERVER, [
        (RELAY, '    getPeer(peerId)?.userId === userId &&\n    relay.users[side] === userId &&\n', '')]),
    ('Relay: a second connection can take a side already joined', SERVER, [
        (RELAY, '    relay.users[side] === userId &&\n    !relay.sockets[side];',
         '    relay.users[side] === userId;')]),
    ('Relay: a page on another site can join', SERVER, [
        (RELAY, '  if (!sameOrigin(req)) return deny(socket);', '  void sameOrigin;')]),
    ('Relay: the requester’s 64 KiB budget isn’t enforced', SERVER, [
        (RELAY, "const cap = from === 'b' ? relay.maxBytes : MAX_REQUESTER_BYTES;",
         "const cap = from === 'b' ? relay.maxBytes : (void MAX_REQUESTER_BYTES, Infinity);")]),
    ('Relay: the holder may send more than the file', SERVER, [
        (RELAY, "const cap = from === 'b' ? relay.maxBytes : MAX_REQUESTER_BYTES;",
         "const cap = from === 'b' ? Infinity : MAX_REQUESTER_BYTES;")]),
    ('Relay: frames of any size', SERVER, [
        (RELAY, 'maxPayload: MAX_FRAME', 'maxPayload: (void MAX_FRAME, 0)')]),
    ('Relay: a silent relay stays open', SERVER, [
        (RELAY, 'setTimeout(() => close(relay, RELAY_CLOSE.timeout), relayTimeouts.idleMs)',
         'setTimeout(() => void relay, relayTimeouts.idleMs)')]),
    ('Relay: signing out leaves its relays open', SERVER, [
        (APP, '          if (getPeer(peerId)?.socket === ctx.extra.socket) closeRelaysOf(peerId);\n', '')]),
    ('Relay: no cap on relays at once', SERVER, [
        (MEDIA, 'relayCountFor(userId) >= MAX_CONCURRENT_RELAYS',
         '(void relayCountFor, void MAX_CONCURRENT_RELAYS, false)')]),
    # Message ids made by the browser (test/messageIds.attacks.test.ts).
    ('Message ids: any text is accepted', SERVER, [
        (MESSAGES, "z.string().regex(/^m_[A-Za-z0-9_-]{21}[AQgw]$/, 'Invalid message id')", 'z.string()')]),
    ('Message ids: a taken id answers with the stored message, whatever was sent', SERVER, [
        (MESSAGES, "  if (!same) throw fail('CONFLICT', 'This message id is already in use', { field: 'id' });\n",
         '  void same;\n')]),
    ('Message ids: an id from another chat can be reused', SERVER, [
        (MESSAGES, '    stored.conversationId === sent.conversationId &&\n', '')]),
    ('Message ids: a file’s kind and size may differ', SERVER, [
        (MESSAGES, '        file.kind === row.kind &&\n        file.size === row.size &&\n', '')]),
    ('Message ids: a video’s poster size may differ', SERVER, [
        (MESSAGES, '        file.posterSize === row.posterSize &&\n', '')]),
    ('Message ids: a file’s sealed details may differ', SERVER, [
        (MESSAGES, '        sameBytes(file.sealed, row.sealed)\n', '        (void sameBytes, true)\n')]),
    ('Message ids: the number of files may differ', SERVER, [
        (MESSAGES, '    stored.attachments.length === sent.attachments.length &&\n', '')]),
    ('Message ids: the sealed body may differ', SERVER, [
        (MESSAGES, '    sameBytes(stored.sealedBody, sent.sealedBody) &&\n', '')]),
    ('Message ids: the signature may differ', SERVER, [
        (MESSAGES, '    sameBytes(stored.signature, sent.signature) &&\n', '')]),
    ('Message ids: the epoch may differ', SERVER, [
        (MESSAGES, '    stored.epoch.number === sent.epoch &&\n', '')]),
    ('Message ids: the sending device may differ', SERVER, [
        (MESSAGES, '    stored.senderDeviceId === sent.senderDeviceId &&\n', '')]),
    ('Message ids: the reply link may differ', SERVER, [
        (MESSAGES, '    stored.replyToId === sent.replyToId &&\n', '')]),
    ('Message ids: of two sends at once, one gets an error', SERVER, [
        (MESSAGES, '    if (winner) return winner;\n', '    void winner;\n')]),
    # What the server stores and checks (CRYPTO.md §3, message encryption step 5): test/messages.attacks.test.ts.
    ('Messages: the sending device is any device of the user, not the session’s', SERVER, [
        (MESSAGES, '  const deviceId = await sessionDevice(userId, sessionId);',
         "  const deviceId = (await prisma.device.findFirst({ where: { userId, removedAt: null }, orderBy: { id: 'desc' } }))?.id ?? (void sessionDevice, null);")]),
    ('Messages: a non-member can send', SERVER, [
        (MESSAGES, '  await requireMember(userId, conversationId);\n  const conversation = await prisma.conversation.findUniqueOrThrow({',
         '  const conversation = await prisma.conversation.findUniqueOrThrow({')]),
    ('Messages: the key may be another member’s', SERVER, [
        (MESSAGES, '  const key = await prisma.keyEpoch.findUnique({\n    where: { conversationId_userId_number: { conversationId, userId, number: epoch } },',
         '  const key = await prisma.keyEpoch.findFirst({\n    where: { conversationId, number: epoch },')]),
    ('Messages: the key may be another chat’s', SERVER, [
        (MESSAGES, '  const key = await prisma.keyEpoch.findUnique({\n    where: { conversationId_userId_number: { conversationId, userId, number: epoch } },',
         '  const key = await prisma.keyEpoch.findFirst({\n    where: { userId, number: epoch },')]),
    ('Messages: the key needn’t be ready', SERVER, [
        (MESSAGES, "  if (!key.readyAt) throw fail('BAD_USER_INPUT', 'That key isn’t ready yet', { field: 'epoch' });\n", '')]),
    ('Messages: the key needn’t have been sealed to the sending device', SERVER, [
        (MESSAGES, "  if (!key.recipientDeviceIds.includes(deviceId))\n    throw fail('BAD_USER_INPUT', 'This browser doesn’t have that key', { field: 'epoch' });\n", '')]),
    ('Messages: a signature of any length is stored', SERVER, [
        (MESSAGES, '    { exact: MESSAGE_SIGNATURE_BYTES },', '    { max: 1_000_000 },')]),
    ('Messages: a sealed body of any length is stored', SERVER, [
        (MESSAGES, '    sealedLength(MAX_SEALED_BODY_BYTES),', '    { max: 1_000_000 },')]),
    ('Messages: sealed details of any length are stored', SERVER, [
        (MESSAGES, '    sealedLength(MAX_SEALED_DETAILS_BYTES),', '    { max: 1_000_000 },')]),
    ('Messages: sealed parts needn’t be padded to a step', SERVER, [
        (MESSAGES, '(n - SEALED_OVERHEAD) % PAD_STEP === 0,', '(void PAD_STEP, true),')]),
    ('Messages: a photo can have a poster size', SERVER, [
        (MESSAGES, '  posterSize: z.null().optional(),', '  posterSize: z.number().nullish(),')]),
    ('Messages: a video needn’t have a poster size', SERVER, [
        (MESSAGES, '  posterSize: z.number().int().min(1).max(config.media.maxPosterBytes),',
         '  posterSize: z.number().int().min(1).max(config.media.maxPosterBytes).nullish(),')]),
    ('Messages: bytes in another spelling of base64 are stored', SERVER, [
        (BYTES, "bytes.toString('base64') !== text", 'false')]),
    # Epoch keys (CRYPTO.md §3, message encryption step 3): the browser's checks.
    ('Epoch keys: the commitment isn’t checked', WEB, [
        (EPOCH_KEYS, "  if (!same(epochCommitment(key, expected), announcement.commitment))\n    throw new EpochError('COMMITMENT');",
         '  void announcement.commitment;')]),
    ('Epoch keys: the announcement’s signature isn’t checked', WEB, [
        (EPOCH_KEYS, "  if (!sign.verify('message', stored.signature, stored.announcement, makerKey))\n    throw new EpochError('SIGNATURE');",
         '  void sign;')]),
    ('Epoch keys: an envelope isn’t compared with its announced hash', WEB, [
        (EPOCH_KEYS, "  if (!same(mine.envelopeHash, transcriptHash(stored.envelope))) throw new EpochError('ENVELOPE');\n",
         '')]),
    ('Epoch keys: an announcement for another place is accepted', WEB, [
        (EPOCH_KEYS, "  if (!samePlace(announcement, expected)) throw new EpochError('PLACE');", '  void samePlace;')]),
    ('Epoch keys: an envelope’s binding leaves out the epoch', WEB, [
        (EPOCH_KEYS, "    place.ownerId,\n    uint32(place.epoch, 'epoch'),\n    place.creatorDeviceId,\n    userId,",
         '    place.ownerId,\n    place.creatorDeviceId,\n    userId,')]),
    ('Epoch keys: an envelope’s binding leaves out the recipient device', WEB, [
        (EPOCH_KEYS, '    place.creatorDeviceId,\n    userId,\n    deviceId,\n  );',
         "    place.creatorDeviceId,\n    userId,\n    '',\n  );")]),
    ('Epochs: the maker is looked up under the owner the server claims', WEB, [
        (EPOCHS, '    (await historyKeyFor(ownerId, row.creatorDeviceId)) ??',
         '    (await historyKeyFor(row.userId, row.creatorDeviceId)) ??')]),
    ('Epochs: an epoch is sent under whatever devices it was sealed to', WEB, [
        (EPOCHS, '    sameRecipients(epoch.recipients, recipients) &&\n', '    (void sameRecipients, true) &&\n')]),
    # Epoch keys: the server's checks (test/epochs.attacks.test.ts).
    ('Epochs: any number is accepted', SERVER, [
        (SERVER_EPOCHS, '  if (n !== next) throw notNext(next);', '  void notNext;')]),
    ('Epochs: a recipient needn’t be in the chat', SERVER, [
        (SERVER_EPOCHS, '      id: { in: ids },\n      userId: { in: members },\n', '      id: { in: ids },\n')]),
    ('Epochs: a removed device can be a recipient', SERVER, [
        (SERVER_EPOCHS, '      id: { in: ids },\n      userId: { in: members },\n      removedAt: null,\n      kemPublicKey: { not: null },\n      session: liveSession(),\n',
         '      id: { in: ids },\n      userId: { in: members },\n      kemPublicKey: { not: null },\n      session: liveSession(),\n')]),
    ('Epochs: an envelope for a device that isn’t listed is stored', SERVER, [
        (SERVER_EPOCHS, '  if (!list.every((e) => listed.has(e.deviceId)))', '  if (false as boolean)')]),
    ('Epochs: a device’s envelope can be swapped for another', SERVER, [
        (SERVER_EPOCHS, '  if (!list.every((e) => Buffer.from(byDevice.get(e.deviceId) ?? []).equals(e.envelope)))',
         '  if ((void byDevice, false as boolean))')]),
    ('Epochs: another device of the same account adds envelopes', SERVER, [
        (SERVER_EPOCHS, '    where: { id: String(epochId), userId, creatorDeviceId },',
         '    where: { id: String(epochId), userId, ...(void creatorDeviceId, {}) },')]),
    ('Epochs: anyone can read an epoch', SERVER, [
        (SERVER_EPOCHS, '): Promise<EpochView | null> {\n  await requireMember(userId, String(conversationId));\n',
         '): Promise<EpochView | null> {\n')]),
    ('Epochs: a device is handed another device’s envelope', SERVER, [
        (SERVER_EPOCHS, '    include: { envelopes: { where: { deviceId: device } } },',
         "    include: { envelopes: { where: { deviceId: { not: (void device, '') } } } },")]),
    # History on a new device (CRYPTO.md §3, message encryption step 11).
    ('History: any device may answer a request, for anyone', SERVER, [
        (HISTORY, '  if (\n    request.requesterUserId !== userId ||\n    !request.candidates.has(fromPeerId) ||\n    answer.toPeerId !== request.requesterPeerId\n  )\n    throw fail(\'FORBIDDEN\', \'You can’t answer that here\');\n', '')]),
    # History on a new device (CRYPTO.md §3, message encryption step 11).
    ('History: an answer’s signature isn’t checked', WEB, [
        (EPOCH_KEYS, "  if (!sign.verify('message', signature, historySigned(binding, envelope), helperKey))\n    throw new EpochError('SIGNATURE');",
         '  void sign;')]),
    ('History: a new device accepts the key in any answer (the commitment isn’t checked)', WEB, [
        (EPOCHS, '  if (!matchesCommitment(key, place, announcement)) {\n    key.fill(0);\n    return;\n  }\n', '')]),
    # Removed devices on a new device: the founding device hands a key down (CRYPTO.md §3).
    ('Vouch: an answer’s signature isn’t checked', WEB, [
        (VOUCH, "  if (!sign.verify('message', signature, statement, voucherKey)) return;", '  void sign;')]),
    ('Vouch: an answer from a device this browser doesn’t trust is taken', WEB, [
        (VOUCH, '  if (!voucherKey || !publicKey || !signature || !TIME.test(event.removedAt)) return;',
         '  if (!publicKey || !signature || !TIME.test(event.removedAt)) return;')]),
    ('Vouch: any trusted device of the account may hand a key down, not only the founder', WEB, [
        (TRUST, '  if (!people || foundingDevice(trust, trust.owner) !== voucherId || voucherId === deviceId)',
         '  if (!people || !usable(people[voucherId]) || voucherId === deviceId)')]),
    ('Vouch: a pending device can be the founder', WEB, [
        (TRUST, '    if (!usable(e)) continue;\n    if (\n      !best',
         "    if (e.removed || e.keyChanged || e.state === 'rejected') continue;\n    if (\n      !best")]),
    ('Vouch: a vouch overwrites a device known here', WEB, [
        (TRUST, '  if (people[deviceId] || Object.values(people).some((e) => sameKey(e.publicKey, publicKey)))',
         '  if (Object.values(people).some((e) => sameKey(e.publicKey, publicKey)))')]),
    ('Vouch: a handed-down device is usable for new things', WEB, [
        (TRUST, "    createdAt: '',\n    removed: true,", "    createdAt: '',\n    removed: false,")]),
    ('Vouch: any removal time is taken', WEB, [
        (TRUST, '    removedAt: Math.min(removedAt, now),', '    removedAt: removedAt + 365 * 24 * 60 * 60_000,')]),
    ('Vouch: a handed-down device comes back when the server lists it again', WEB, [
        (TRUST, '  if (entry.vouchedBy) return false;\n', '')]),
    ('Vouch: the founding device answers devices it doesn’t trust', WEB, [
        (VOUCH, '  if (!(await keyFor(own.userId, event.fromDeviceId))) return; // not one we trust (yet)\n', '')]),
    ('Vouch: any device may answer a request', SERVER, [
        (SERVER_VOUCH, '  if (\n    request.requesterUserId !== userId ||\n    !request.candidates.has(fromPeerId) ||\n    answer.toPeerId !== request.requesterPeerId\n  )\n    throw fail(\'FORBIDDEN\', \'You can’t answer that here\');\n', '')]),
    ('Vouch: anyone’s device, or a listed one, can be asked about', SERVER, [
        (SERVER_VOUCH, '    where: { id, userId, removedAt: { not: null } },', '    where: { id },')]),
    # Removed devices: the words on screen (CRYPTO.md §3).
    ('Open: an epoch maker that can’t be approved asks for approval', WEB, [
        (OPEN, "      if (err.code === 'PENDING') return 'PENDING';",
         "      if (err.code === 'PENDING' || err.code === 'UNTRUSTED') return 'PENDING';")]),
    # Sealing and signing a message (CRYPTO.md §3, message encryption step 4).
    ('Messages: the signature isn’t checked', WEB, [
        (SEAL, "  if (!sign.verify('message', stored.signature, signedBytes(where, stored), senderKey))\n    throw new OpenError('SIGNATURE');",
         '  void sign;')]),
    ('Messages: the signature leaves out the reply link', WEB, [
        (SEAL, "    m.replyToId ?? '',\n", "    '',\n")]),
    ('Messages: the signature leaves out a file’s kind and size', WEB, [
        (SEAL, '        a.kind,\n        String(a.size),\n', '')]),
    ('Messages: every part of a message shares one nonce', WEB, [
        (SEAL, '  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));',
         '  const nonce = new Uint8Array(NONCE_BYTES);')]),
    ('Messages: one key per epoch, not per message', WEB, [
        (SEAL, "      uint32(where.epoch, 'epoch'),\n      where.messageId,\n    ),\n  );",
         "      uint32(where.epoch, 'epoch'),\n    ),\n  );")]),
    ('Messages: message keys are derived in the media context', WEB, [
        (SEAL, "  kdf(\n    'message',\n    epochKey,", "  kdf(\n    'media',\n    epochKey,")]),
    ('Messages: a part’s AAD leaves out its field and position', WEB, [
        (SEAL, '  messageAad({ ...where, field, position });',
         "  messageAad({ ...where, field: (void field, 'body'), position: (void position, 0) });")]),
    ('Messages: no padding (the exact length shows)', WEB, [
        (PAYLOAD, 'Math.ceil((1 + encoded.length) / PAD_TO) * PAD_TO', '1 + encoded.length')]),
    # Abuse (HARDENING.md §2–3).
    ('Any client may set its address with X-Forwarded-For', SERVER, [
        (CONFIG, "z.string().default('loopback,linklocal,uniquelocal')", "z.string().default('true')")]),
    ('Sign-in: no limit per address across accounts', SERVER, [
        (USERS, '    !signInAddressLimiter.allow(ip) ||\n', '')]),
    ('Sign-in: no limit per account across addresses', SERVER, [
        (USERS, '    !signInLimiter.allow(key) ||\n    !signInAddressLimiter.allow(ip) ||\n    !signInAccountLimiter.allow(identifier)\n',
         '    !signInLimiter.allow(key) ||\n    !signInAddressLimiter.allow(ip)\n')]),
    ('Sign-up: no limit per address', SERVER, [
        (USERS, '  if (!signUpLimiter.allow(ip))', '  if (false as boolean)')]),
    ('GraphQL: no depth limit', SERVER, [
        (LIMITS, '      if (depth > LIMITS.depth)', '      if (false as boolean)')]),
    ('GraphQL: no alias limit', SERVER, [
        (LIMITS, '      if (aliases > LIMITS.aliases)', '      if (false as boolean)')]),
    ('GraphQL: no field limit', SERVER, [
        (LIMITS, '      if (fields > LIMITS.fields)', '      if (false as boolean)')]),
    ('GraphQL: no top-level field limit', SERVER, [
        (LIMITS, '      if (rootFields > LIMITS.rootFields)', '      if (false as boolean)')]),
    ('GraphQL: the WebSocket skips the limits', SERVER, [
        (APP, '      validate: limitedValidate,\n', '')]),
    ('WebSocket: no cap on sockets per account', SERVER, [
        (APP, 'if (open >= MAX_SOCKETS_PER_USER) {', 'if (false as boolean) {')]),
    # Opening a stored message (message encryption step 6): open.attacks.test.ts, openWorker.test.ts,
    # rules.test.ts, send.test.ts, files.test.ts and the trust store's tests.
    ('Open: the signature isn’t checked before a message is opened', WEB, [
        (OPEN, '    await opener.verify(where, stored, senderKey);', '    void opener.verify;')]),
    ('Open: the worker doesn’t check the signature', WEB, [
        (OPEN_JOBS, '      return void verifyMessage(job.where, job.stored, job.senderKey);',
         '      return void verifyMessage;')]),
    ('Open: the same code on the main thread doesn’t check the signature', WEB, [
        (OPENER, '    return await runJob(job);',
         "    if (job.op === 'verify' || job.op === 'verifyReaction') return;\n    return await runJob(job);")]),
    ('Open: the worker keeps the epoch key it was given', WEB, [
        (OPEN_JOBS, '        job.epochKey.fill(0);\n', '')]),
    ('Open: a device’s messages stay hidden after it is approved', WEB, [
        (OPEN, "const maySettle = (s: Answer) => !s.ok && s.reason !== 'UNSHOWABLE';",
         'const maySettle = (_s: Answer) => false;')]),
    ('Open: a message that can never be valid is looked at again', WEB, [
        (OPEN, "const maySettle = (s: Answer) => !s.ok && s.reason !== 'UNSHOWABLE';",
         'const maySettle = (s: Answer) => !s.ok;')]),
    ('Open: a kept answer is used for a row with another reply link', WEB, [
        (OPEN, "    m.replyToId ?? '',\n", '')]),
    ('Open: a kept answer is used for a row with other sealed bytes', WEB, [
        (OPEN, '    m.signature,\n    m.sealedBody,\n', '')]),
    ('Open: what was opened is kept after sign-out', WEB, [
        (OPEN, 'onSignOut(() => {\n  entries.clear();\n', 'onSignOut(() => {\n')]),
    ('Open: decrypted text isn’t checked', WEB, [
        (OPEN, '    const body = checkBody(opened.body);', '    const body = opened.body;')]),
    ('Open: decrypted file details aren’t checked', WEB, [
        (OPEN, '        ...checkAttachment(kind, details),', '        ...details,')]),
    ('Open: a message that opens to nothing is shown', WEB, [
        (OPEN, "    if (!body.text && list.length === 0) return refused('UNSHOWABLE');\n", '')]),
    ('History: any known device checks old messages', WEB, [
        (TRUST, "  return entry && entry.state === 'trusted' && !entry.keyChanged ? entry.publicKey : null;",
         '  return entry ? entry.publicKey : null;')]),
    ('History: a device whose key changed checks old messages', WEB, [
        (TRUST, "  return entry && entry.state === 'trusted' && !entry.keyChanged ? entry.publicKey : null;",
         "  return entry && entry.state === 'trusted' ? entry.publicKey : null;")]),
    ('History: a removed contact’s old messages stop checking', WEB, [
        (TRUST, "  return entry && entry.state === 'trusted' && !entry.keyChanged ? entry.publicKey : null;",
         "  return entry && entry.state === 'trusted' && !entry.keyChanged && !entry.removed\n    ? entry.publicKey\n    : null;")]),
    ('Rules: text of any length is shown', WEB, [
        (RULES, "  if (text.length > MAX_TEXT) refuse('text too long');\n", '')]),
    ('Rules: a file hash of any shape is accepted', WEB, [
        (RULES, "  if (!DIGEST.test(a.digest)) refuse('file hash');\n", '')]),
    ('Rules: a photo of any type is accepted', WEB, [
        (RULES, "    if (!IMAGE_TYPES.has(a.mimeType)) refuse('photo type');\n", '')]),
    ('Rules: a photo can carry a video’s details', WEB, [
        (RULES, "    if (a.durationMs !== null || a.posterDigest !== null || a.posterMime !== null)\n      refuse('photo with a video’s details');\n", '')]),
    ('Rules: a video’s poster hash isn’t checked', WEB, [
        (RULES, "  if (a.posterDigest === null || !DIGEST.test(a.posterDigest)) refuse('poster hash');\n", '')]),
    ('Rules: a file name keeps any length', WEB, [
        (RULES, '      .slice(0, MAX_NAME) || fallback', '      || fallback')]),
    ('Send: a retry seals the message again', WEB, [
        (SEND, '  if (done && !done.stale) return done.fields;\n', '')]),
    ('Send: the text goes out in the clear', WEB, [
        (SEND, '    sealedBody: toBase64(sealed.sealedBody),', '    sealedBody: toBase64(new TextEncoder().encode(text)),')]),
    ('Send: a message is remembered as sent whatever the server stored', WEB, [
        (SEND, '    stored.sealedBody !== own.fields.sealedBody ||\n    stored.signature !== own.fields.signature ||\n', '')]),
    # Rotation (CRYPTO.md §3, message encryption step 7): epochs.attacks.test.ts, send.test.ts,
    # trust.test.ts, and the server's messages and epochs attack tests.
    ('Rotation: don’t rotate on leave (an epoch sealed to more devices than now is kept)', WEB, [
        (EPOCHS, '  return x.size === y.size && [...x].every((n) => y.has(n));',
         '  return [...y].every((n) => x.has(n));')]),
    ('Rotation: keep the old recipient set (the last epoch’s people are sealed to again)', WEB, [
        (EPOCHS, '      const recipients = await recipientsFor(mine);',
         '      const recipients = await recipientsFor({\n        ...mine,\n        members: [...mine.members, ...(current?.recipients.map((r) => r.userId) ?? [])],\n      });')]),
    ('Rotation: an epoch is used past a week', WEB, [
        (EPOCHS, '    now - epoch.issuedAt < EPOCH_MAX_AGE_MS &&\n', '')]),
    ('Rotation: an epoch stamped far ahead is used (its clock keeps it alive)', WEB, [
        (EPOCHS, '    epoch.issuedAt - now < CLOCK_SLACK_MS &&\n', '')]),
    ('Rotation: an epoch is used past 1000 messages', WEB, [
        (EPOCHS, '    sent < EPOCH_MAX_MESSAGES &&\n', '')]),
    ('Rotation: an epoch the server refused as replaced is used again', WEB, [
        (EPOCHS, '    epoch.epoch > after\n', '    (void after, true)\n')]),
    ('Rotation: a pending, rejected, changed or removed device is sealed to', WEB, [
        (TRUST, '    if (usable(entry) && entry.kemPublicKey) out.set(deviceId, entry.kemPublicKey);',
         '    if (entry.kemPublicKey) out.set(deviceId, entry.kemPublicKey);')]),
    ('Rotation: a message refused under a replaced key is sealed under it again', WEB, [
        (SEND, '    after: done?.stale ? done.fields.epoch : 0,', '    after: (void done, 0),')]),
    ('Rotation: a retry sends kept bytes without bringing the key up to date', WEB, [
        (SEND, '  const done = kept.get(m.id);\n  const epoch = await sendingEpoch(',
         '  const done = kept.get(m.id);\n  if (done && !done.stale) return done.fields;\n  const epoch = await sendingEpoch(')]),
    ('Rotation: the server takes a message under an older key than the sender’s latest', SERVER, [
        (MESSAGES, '  if (newer)\n', '  if ((void newer, false))\n')]),
    ('Rotation: the server never counts the messages under a key', SERVER, [
        (SERVER_EPOCHS, '    sent: latest ? await prisma.message.count({ where: { epochId: latest.id } }) : 0,',
         '    sent: 0,')]),
    ('Rotation: the server gives a removed device its envelope', SERVER, [
        (SERVER_EPOCHS, "  const device = (await sessionDevice(userId, sessionId)) ?? '';",
         "  const device =\n    (await prisma.device.findFirst({ where: { userId, sessionId }, select: { id: true } }))?.id ??\n    (void sessionDevice, '');")]),
    # Reactions (CRYPTO.md §3, message encryption step 8): reactions.attacks.test.ts, openWorker.test.ts,
    # rules.test.ts (web) and the server's reactions.attacks.test.ts.
    ('Reactions: the key doesn’t name the reaction id (a replay under another id opens)', WEB, [
        (REACTION_SEAL, '      w.messageId,\n      w.reactionId,\n    ),', '      w.messageId,\n    ),')]),
    ('Reactions: the signature doesn’t cover the reaction id', WEB, [
        (REACTION_SEAL, '    w.messageId,\n    w.reactionId,\n    w.reactorId,', '    w.messageId,\n    w.reactorId,')]),
    ('Reactions: the signature doesn’t cover the message reacted to', WEB, [
        (REACTION_SEAL, '    w.conversationId,\n    w.messageId,\n    w.reactionId,', '    w.conversationId,\n    w.reactionId,')]),
    ('Reactions: the signature doesn’t cover the reacting device', WEB, [
        (REACTION_SEAL, '    w.reactorId,\n    w.deviceId,\n    uint32', '    w.reactorId,\n    uint32')]),
    ('Reactions: the signature doesn’t cover the sealed emoji', WEB, [
        (REACTION_SEAL, "    uint32(w.epoch, 'epoch'),\n    sealedEmoji,\n  );", "    uint32(w.epoch, 'epoch'),\n  );")]),
    ('Reactions: the AAD doesn’t name the reacting device', WEB, [
        (REACTION_SEAL, '  deviceId: w.deviceId,\n  epoch: w.epoch,\n});', "  deviceId: 'device',\n  epoch: w.epoch,\n});")]),
    ('Reactions: a reaction is sealed and opened as another field (body)', WEB, [
        (REACTION_SEAL, "aadPlace(where), 'reaction', 0, encodeReaction(emoji)", "aadPlace(where), 'body', 0, encodeReaction(emoji)"),
        (REACTION_SEAL, "aadPlace(where), 'reaction', 0, stored.sealedEmoji", "aadPlace(where), 'body', 0, stored.sealedEmoji")]),
    ('Reactions: the signature isn’t checked before a reaction is opened', WEB, [
        (OPEN, '    await opener.verifyReaction(where, stored, reactorKey);', '    void opener.verifyReaction;')]),
    ('Reactions: the worker doesn’t check a reaction’s signature', WEB, [
        (OPEN_JOBS, '      return void verifyReaction(job.where, job.stored, job.senderKey);',
         '      return void verifyReaction;')]),
    ('Reactions: a pending or untrusted device’s reaction is opened anyway', WEB, [
        (OPEN, "  if (typeof reactorKey === 'string') return refused(reactorKey);\n", '')]),
    ('Reactions: what opens isn’t checked to be one emoji', WEB, [
        (OPEN, '    return { ok: true, emoji: checkEmoji(emoji) };', '    return { ok: true, emoji };')]),
    ('Reactions: a kept answer is used for a row with other sealed bytes', WEB, [
        (OPEN, '  [messageId, r.user.id, r.deviceId, r.epoch, r.signature, r.sealedEmoji].join', '  [messageId, r.user.id, r.deviceId, r.epoch].join')]),
    ('Reactions: a reaction goes under a kept key, not the reactor’s current one', WEB, [
        (SEND_REACTION, '  const epoch = await sendingEpoch(conversationId, { after });',
         '  const g = globalThis as { keptEpoch?: ReturnType<typeof sendingEpoch> };\n  const epoch = await (g.keptEpoch ??= sendingEpoch(conversationId, { after }));')]),
    ('Reactions: a reaction refused under a replaced key is sealed under it again', WEB, [
        (SEND_REACTION, '        after = fields.epoch;\n', '        void fields;\n')]),
    ('Reactions: every change of reaction has the same id', WEB, [
        (SEND_REACTION, '  const id = newReactionId();', "  const id = (void newReactionId, 'r_AAAAAAAAAAAAAAAAAAAAAA');")]),
    ('Reactions: a reaction is remembered as sent whatever the server stored', WEB, [
        (SEND_REACTION, '    stored.sealedEmoji !== own.fields.sealedEmoji ||\n', '')]),
    ('Reactions: the server stores a sealed emoji of any length', SERVER, [
        (SERVER_REACTIONS, '      { exact: SEALED_EMOJI_BYTES },', '      { max: 1_000_000 },')]),
    ('Reactions: the server stores a signature of any length', SERVER, [
        (SERVER_REACTIONS, '      { exact: MESSAGE_SIGNATURE_BYTES },', '      { max: 1_000_000 },')]),
    ('Reactions: the server takes any reaction id', SERVER, [
        (SERVER_REACTIONS, "z.string().regex(/^r_[A-Za-z0-9_-]{21}[AQgw]$/, 'Invalid reaction id')", 'z.string()')]),
    ('Reactions: the reacting device is any device of the user, not the session’s', SERVER, [
        (SERVER_REACTIONS, '    const deviceId = await sessionDevice(userId, sessionId);',
         "    const deviceId = (await prisma.device.findFirst({ where: { userId, removedAt: null }, orderBy: { id: 'desc' } }))?.id ?? (void sessionDevice, null);")]),
    ('Reactions: the server takes any key of the chat, not the reactor’s latest ready one', SERVER, [
        (SERVER_REACTIONS, '    const key = await sendingKey(userId, conversationId, input.epoch, deviceId);',
         '    const key = await prisma.keyEpoch.findFirstOrThrow({\n      where: { conversationId, number: input.epoch },\n      select: { id: (void sendingKey, true) },\n    });')]),
    ('Reactions: the same reaction id may come with another sealed emoji', SERVER, [
        (SERVER_REACTIONS, '  sameBytes(row.sealedEmoji, sent.sealedEmoji) &&\n', '')]),
    ('Reactions: the same reaction id may come with another signature', SERVER, [
        (SERVER_REACTIONS, '  sameBytes(row.signature, sent.signature);', '  (void sameBytes, true);')]),
    ('Reactions: the same reaction id may come from another device', SERVER, [
        (SERVER_REACTIONS, '  row.deviceId === sent.deviceId &&\n', '')]),
    ('Reactions: the same reaction id may come under another key', SERVER, [
        (SERVER_REACTIONS, '  row.epochId === sent.epochId &&\n', '')]),
    ('Reactions: a reaction id another reaction has is taken anyway', SERVER, [
        (SERVER_REACTIONS, '        if (!now || !sameReaction(now, sent))\n', '        if ((void now, false))\n')]),
    ('Media: a request is answered with a file of another chat (already opened)', WEB, [
        (FILES, '  if (known) return known.conversationId === conversationId ? hashOf(known.file, part) : undefined;',
         '  if (known) return hashOf(known.file, part);')]),
    ('Media: a request is answered with a file of another chat (just fetched)', WEB, [
        (FILES, '  return opened?.conversationId === conversationId ? hashOf(opened.file, part) : undefined;',
         '  return opened && hashOf(opened.file, part);')]),
    ('Media: a poster request is answered with the file’s hash', WEB, [
        (FILES, "  part === 'POSTER' ? (file.posterDigest ?? undefined) : file.digest;",
         '  file.digest;')]),
    # Scale (ultrareview of step 6): device lists by id at each send, the group cap, epoch limits.
    ('Scale: a device list that changed on the server isn’t fetched (a removed device is sealed to)', WEB, [
        (TRUST, '      if (!known || held !== listed) {', '      if (!known) {')]),
    ('Scale: someone once synced is never fetched again', WEB, [
        (TRUST, '      if (synced.get(userId) === listed) return;', '      if (synced.has(userId)) return;')]),
    ('Scale: myKeyEpoch lists removed devices', SERVER, [
        (SERVER_EPOCHS, '      userId: { in: members },\n      removedAt: null,\n      kemPublicKey: { not: null },\n      session: liveSession(),\n    },\n    select: { id: true, userId: true },',
         '      userId: { in: members },\n      kemPublicKey: { not: null },\n      session: liveSession(),\n    },\n    select: { id: true, userId: true },')]),
    ('Scale: myKeyEpoch lists devices whose session ended', SERVER, [
        (SERVER_EPOCHS, '      kemPublicKey: { not: null },\n      session: liveSession(),\n    },\n    select: { id: true, userId: true },',
         '      kemPublicKey: { not: null },\n    },\n    select: { id: true, userId: true },')]),
    ('Scale: no epoch limit per chat', SERVER, [
        (SERVER_EPOCHS, '  if (!epochLimiter.allow(chatKey) || !envelopeLimiter.allow(userId, ids.length))',
         '  if (!envelopeLimiter.allow(userId, ids.length))')]),
    ('Scale: the envelope budget counts epochs, not envelopes', SERVER, [
        (SERVER_EPOCHS, '!envelopeLimiter.allow(userId, ids.length)', '!envelopeLimiter.allow(userId)')]),
    ('Scale: a group can be joined past 64 people', GROUPS, [
        (REQUESTS, '      if (members >= MAX_GROUP_MEMBERS) throw groupFull();\n', '      void members;\n')]),
    ('Scale: two joins at once can both take the last place', GROUPS, [
        (REQUESTS, '      await tx.$queryRaw`SELECT 1 FROM "Conversation" WHERE id = ${conversationId} FOR UPDATE`;\n', '')]),
    ('Scale: a new group can invite 64 others', GROUPS, [
        (CONVERSATIONS, '  if (1 + users.length > MAX_GROUP_MEMBERS) throw groupFull();\n', '')]),
    ('Scale: open invites don’t count toward the cap', GROUPS, [
        (CONVERSATIONS, '  if (existing.size + open + toInvite.length > MAX_GROUP_MEMBERS) throw groupFull();',
         '  if (existing.size + (void open, 0) + toInvite.length > MAX_GROUP_MEMBERS) throw groupFull();')]),
    # Code review of steps 6-8: a removed device's later signatures, checks caught by a trust change.
    ('Review: a removed device’s new epoch is believed', WEB, [
        (EPOCHS, '  if (gone !== undefined && announcement.issuedAt > gone + REMOVAL_SLACK_MS) {',
         '  if ((void REMOVAL_SLACK_MS, false) && gone !== undefined) {')]),
    ('Review: a removed device’s new message is believed', WEB, [
        (OPEN, '  return gone !== undefined && signedAt > gone + REMOVAL_SLACK_MS;',
         '  return (void signedAt, void REMOVAL_SLACK_MS, gone !== gone);')]),
    ('Review: the removal time moves on every refresh', WEB, [
        (TRUST, '  if (!entry.removed) entry.removedAt = now;', '  entry.removedAt = now;')]),
    ('Review: a check running across an approval keeps its old answer', WEB, [
        (OPEN, '  for (const key of [...running.keys()]) {\n    running.delete(key);\n    notify(key);\n  }\n', '')]),
    ('Review: a network failure is kept as "Couldn’t be verified"', WEB, [
        (OPEN, '        if (running.get(key) === p) retryLater(key);\n        return refused(\'UNVERIFIED\') as A;',
         '        const no = refused(\'UNVERIFIED\') as A;\n        if (running.get(key) === p) keep(no);\n        return no;')]),
    # Roulette (CRYPTO.md §5): the match's encryption.
    ('Roulette: the key ignores which match it is for', ROULETTE_WEB, [
        (R_SESSION, "    transcriptHash(encodeFields('jessdek/v1/roulette', matchId), hello, accept),",
         '    transcriptHash((void matchId, hello), accept),')]),
    ('Roulette: the key comes from the shared secret alone', ROULETTE_WEB, [
        (R_SESSION, "    transcriptHash(encodeFields('jessdek/v1/roulette', matchId), hello, accept),",
         '    (void [matchId, hello, accept], transcriptHash()),')]),
    ('Roulette: the key is derived in the media context', ROULETTE_WEB, [
        (R_SESSION, "    'roulette',\n    shared,", "    'media',\n    shared,")]),
    ('Roulette: the AAD leaves out the match', ROULETTE_WEB, [
        (R_SESSION, "encodeFields('jessdek/v1/roulette-frame', matchId, sender, counterBytes(counter))",
         "encodeFields('jessdek/v1/roulette-frame', (void matchId, ''), sender, counterBytes(counter))")]),
    ('Roulette: frames aren’t counted, so one can be replayed', ROULETTE_WEB, [
        (R_SESSION, 'const counter = sent++;', 'const counter = sent;'),
        (R_SESSION, 'const counter = received++;', 'const counter = received;')]),
    ('Roulette: both directions share their nonces and AAD, so a frame can be sent back', ROULETTE_WEB, [
        (R_SESSION, "const seatByte = (seat: Seat) => (seat === 'a' ? 1 : 2);",
         "const seatByte = (seat: Seat) => (seat === 'a' ? 1 : 1);"),
        (R_SESSION, "encodeFields('jessdek/v1/roulette-frame', matchId, sender, counterBytes(counter))",
         "encodeFields('jessdek/v1/roulette-frame', matchId, (void sender, 'a'), counterBytes(counter))")]),
    ('Roulette: the first sealed frame may be anything', ROULETTE_WEB, [
        (R_SESSION, "      if (kind !== 'ready' || body !== '') throw new MatchError('HANDSHAKE');\n", '')]),
    ('Roulette: another version’s handshake is taken', ROULETTE_WEB, [
        (R_SESSION, "  if (frame[1] !== ROULETTE_VERSION) throw new MatchError('VERSION', frame[1]);\n", '')]),
    ('Roulette: a chat goes on after a frame that didn’t open', ROULETTE_WEB, [
        (R_SESSION, '  function fail(err: unknown): void {\n    if (over) return;',
         '  function fail(err: unknown): void {\n    if (over || open) return;')]),
    ('Roulette: text of any length is shown', ROULETTE_WEB, [
        (R_SESSION, "    if (!KINDS.has(kind) || (kind === 'text' && !isText(body))) throw",
         '    if (!KINDS.has(kind)) throw')]),
    ('Roulette: a frame of an unknown kind is passed on', ROULETTE_WEB, [
        (R_SESSION, "    if (!KINDS.has(kind) || (kind === 'text' && !isText(body))) throw",
         "    if (kind === 'text' && !isText(body)) throw")]),
    ('Roulette: a report sends the messages though they said not to', ROULETTE_WEB, [
        (R_LIVE, 'const lines = withLines ? reportLines.map(({ mine, text }) => ({ mine, text })) : null;',
         'const lines = (void withLines, reportLines.map(({ mine, text }) => ({ mine, text })));')]),
    ('Roulette: the browser doesn’t hold back before the frame limit', ROULETTE_WEB, [
        (R_LIVE, '    return sentAt.length < MAX_FRAMES - spare;', '    return (void [MAX_FRAMES, spare], true);')]),
    # Roulette: the minigames' secret picks and moves.
    ('Roulette games: the commitment leaves out the seat, so it can be copied', ROULETTE_WEB, [
        (R_TABLE, "        uint32(round, 'round'),\n        seat,\n", "        uint32(round, 'round'),\n        (void seat, ''),\n")]),
    ('Roulette games: the commitment leaves out the round', ROULETTE_WEB, [
        (R_TABLE, "        uint32(round, 'round'),", "        uint32((void round, 0), 'round'),")]),
    ('Roulette games: the commitment leaves out the game', ROULETTE_WEB, [
        (R_TABLE, '        chatId,\n        gameId,\n        uint32', "        chatId,\n        (void gameId, ''),\n        uint32")]),
    ('Roulette games: the commitment leaves out the chat', ROULETTE_WEB, [
        (R_TABLE, '        chatId,\n        gameId,\n        uint32', "        (void chatId, ''),\n        gameId,\n        uint32")]),
    ('Roulette games: a pick is shown before the other side has committed', ROULETTE_WEB, [
        (R_TABLE, '    if (theirCommit) reveal();', '    reveal();')]),
    ('Roulette games: a commitment can be replaced by another', ROULETTE_WEB, [
        (R_TABLE, "    if (theirCommit || typeof hash !== 'string'", "    if (typeof hash !== 'string'")]),
    ('Roulette games: a pick isn’t checked against its commitment', ROULETTE_WEB, [
        (R_TABLE, '      commitment(chatId, playing.id, playing.rounds.length, other, theirs, theirSalt) !==\n        theirCommit\n',
         '      (void commitment, false)\n')]),
    ('Roulette games: a losing pick can be kept back for good', ROULETTE_WEB, [
        (R_TABLE, '    revealTimer = setTimeout(outOfStep, REVEAL_MS);', '    void REVEAL_MS;')]),
    ('Roulette games: a move that isn’t allowed is passed over in silence', ROULETTE_WEB, [
        (R_TABLE, "    if (state === 'illegal') return outOfStep();", "    if (state === 'illegal') return;")]),
    # Roulette: addresses and guest passes.
    ('Roulette: a client picks its own address in X-Forwarded-For', ROULETTE_SERVER, [
        (R_ADDRESS, '(proxyAddr(req, trusted) ?? own)', '(proxyAddr(req, () => (void trusted, true)) ?? own)')]),
    ('Roulette: the GraphQL socket sees the proxy’s address for everyone', ROULETTE_SERVER, [
        (R_APP, '          ip: clientAddress(ctx.extra.request),',
         "          ip: (void clientAddress, ctx.extra.request.socket.remoteAddress ?? ''),")]),
    ('Roulette: every IPv6 address counts on its own', ROULETTE_SERVER, [
        (R_ADDRESS, '  if (!isIPv6(address)) return address;', '  if (isIPv6(address)) return address;')]),
    ('Roulette: a guest pass needs no audience', ROULETTE_SERVER, [
        (R_GUESTS, '      audience: AUDIENCE,\n', '')]),
    ('Roulette: a guest pass never runs out', ROULETTE_SERVER, [
        (R_GUESTS, '      audience: AUDIENCE,\n', '      audience: AUDIENCE,\n      currentDate: new Date(0),\n')]),
    ('Roulette: guest passes without end', ROULETTE_SERVER, [
        (R_GUESTS, '  guestLimiter.hit(network);\n', '')]),
    ('Roulette: a resolver answers people who aren’t signed in', ROULETTE_SERVER, [
        (R_RESOLVERS, '      users.searchUsers(requireUser(ctx), query),', "      users.searchUsers(ctx.userId ?? '', query),")]),
    # Roulette: who meets whom.
    ('Roulette: someone who blocked or reported the other is paired with them', ROULETTE_SERVER, [
        (R_QUEUE, 'if (a.key === b.key || a.apart.has(b.key) || b.apart.has(a.key)) return false;',
         'if (a.key === b.key) return false;')]),
    ('Roulette: only one side’s list of people to avoid counts', ROULETTE_SERVER, [
        (R_QUEUE, 'a.apart.has(b.key) || b.apart.has(a.key)', 'a.apart.has(b.key)')]),
    ('Roulette: two people meet again at once', ROULETTE_SERVER, [
        (R_QUEUE, '    return (this.resting.get(pairKey(a.key, b.key)) ?? 0) <= this.now();', '    return true;')]),
    ('Roulette: a block doesn’t reach people already waiting', ROULETTE_SERVER, [
        (R_SAFETY, '  rouletteQueue.separate(`u:${userId}`, `u:${targetId}`);\n', '  void rouletteQueue;\n')]),
    ('Roulette: someone in two tabs meets themselves', ROULETTE_SERVER, [
        (R_SOCKET, "      key: session ? `u:${session.userId}` : `g:${guest!.guestId}`,",
         "      key: (session ? `u:${session.userId}` : `g:${guest!.guestId}`) + `#${randomUUID()}`,")]),
    ('Roulette: people who reported each other meet again', ROULETTE_SERVER, [
        (R_SOCKET, '    reportedPeople(person.key),\n', '    (void reportedPeople, [] as string[]),\n')]),
    # Roulette: the socket.
    ('Roulette: another site’s page can connect', ROULETTE_SERVER, [
        (R_SOCKET, '  if (!sameOrigin(req)) return deny(socket);', '  void sameOrigin;')]),
    ('Roulette: joining without saying you’re 18', ROULETTE_SERVER, [
        (R_SOCKET, '      if (message.adult !== true) return person.ws.close(ROULETTE_CLOSE.badMessage);\n', '')]),
    ('Roulette: next goes around the question about being 18', ROULETTE_SERVER, [
        (R_SOCKET, '      if (!person.adult) return person.ws.close(ROULETTE_CLOSE.badMessage);\n', '')]),
    ('Roulette: a pass that ran out starts another chat', ROULETTE_SERVER, [
        (R_SOCKET, '  if (!person.member && person.passUntil <= Date.now())', '  if (!person.member && person.passUntil <= 0)')]),
    ('Roulette: a handshake frame is passed on out of turn', ROULETTE_SERVER, [
        (R_SOCKET, "    if (from !== (match.step === 1 ? 'b' : 'a')) return;\n", '')]),
    ('Roulette: a frame of any size is passed on', ROULETTE_SERVER, [
        (R_SOCKET, '  if (frame.length > MAX_FRAME) return person.ws.close(ROULETTE_CLOSE.tooBig);\n', '  void MAX_FRAME;\n')]),
    ('Roulette: frames without end', ROULETTE_SERVER, [
        (R_SOCKET, '  frameLimiter.hit(person.key);\n', '')]),
    ('Roulette: Next without end', ROULETTE_SERVER, [
        (R_SOCKET, '  turnLimiter.hit(person.key);\n', '')]),
    ('Roulette: messages to the server without end', ROULETTE_SERVER, [
        (R_SOCKET, '  jsonLimiter.hit(person.key);\n', '')]),
    ('Roulette: the server keeps everything for someone who never reads', ROULETTE_SERVER, [
        (R_SOCKET, '  if (to.ws.bufferedAmount + frame.length > rouletteLimits.maxUnsent) {',
         '  if ((void rouletteLimits.maxUnsent, false)) {')]),
    ('Roulette: guests from one address can fill it', ROULETTE_SERVER, [
        (R_SOCKET, '    if (here.length >= rouletteLimits.socketsPerNetwork && !people.has(key)) {',
         '    if ((void [here, key], false)) {')]),
    ('Roulette: a guest’s avatar and colour aren’t checked', ROULETTE_SERVER, [
        (R_SOCKET, "  if (typeof color !== 'string' || !HEX_COLOR.test(color)) return null;",
         "  if (typeof color !== 'string') return (void HEX_COLOR, null);")]),
    ('Roulette: a member’s look is whatever their browser says', ROULETTE_SERVER, [
        (R_SOCKET, '    look = { avatar: user.avatar, color: user.avatarColor };', "    look ??= { avatar: null, color: '#000000' };")]),
    # Roulette: reports and bans.
    ('Roulette reports: anyone can report any chat', ROULETTE_SERVER, [
        (R_SOCKET, "  const seat = chat && (['a', 'b'] as const).find((s) => chat.people[s].key === person.key);",
         "  const seat = chat && ((['a', 'b'] as const).find((s) => chat.people[s].key === person.key) ?? 'a');")]),
    ('Roulette reports: a chat can be reported for ever', ROULETTE_SERVER, [
        (R_SOCKET, '    setTimeout(() => chats.delete(match.id), rouletteLimits.reportMs).unref();',
         '    void rouletteLimits.reportMs;')]),
    ('Roulette reports: one press more files another report', ROULETTE_SERVER, [
        (R_SOCKET, '    chat.reportedBy.add(seat);\n', '')]),
    ('Roulette reports: addresses are stored in the clear', ROULETTE_SERVER, [
        (R_REPORTS, "  createHmac('sha384', addressKey).update(network).digest('hex');",
         '  (void [createHmac, addressKey], network);')]),
    ('Roulette bans: one person with three passes at one address gets someone banned', ROULETTE_SERVER, [
        (R_REPORTS, '  if (independent(reports) < REPORTS_TO_BAN) return false;',
         '  if (new Set(reports.map((r) => r.reporterKey)).size < REPORTS_TO_BAN) return false;')]),
    ('Roulette bans: people and addresses are counted apart', ROULETTE_SERVER, [
        (R_REPORTS, '  if (independent(reports) < REPORTS_TO_BAN) return false;',
         '  if (Math.min(new Set(reports.map((r) => r.reporterKey)).size, new Set(reports.map((r) => r.reporterAddr)).size) < REPORTS_TO_BAN) return false;')]),
    ('Roulette bans: a guest gets around one with a new pass', ROULETTE_SERVER, [
        (R_REPORTS, "  key.startsWith('g:') ? [key, `a:${hashAddress(network)}`] : [key];", '  (void network, [key]);')]),
    ('Roulette bans: one on an address stops the accounts there too', ROULETTE_SERVER, [
        (R_REPORTS, "  key.startsWith('g:') ? [key, `a:${hashAddress(network)}`] : [key];",
         '  [key, `a:${hashAddress(network)}`];')]),
    ('Roulette bans: a late report turns a first ban into a second', ROULETTE_SERVER, [
        (R_REPORTS, '  if (before.some((b) => b.until.getTime() > now)) return false;\n', '')]),
    ('Roulette bans: the reports behind a lifted ban count again', ROULETTE_SERVER, [
        (R_REPORTS, '  const since = Math.max(now - WINDOW_MS, ...before.map((b) => b.createdAt.getTime()));',
         '  const since = now - WINDOW_MS;')]),
    ('Roulette reports: the command prints a stranger’s control characters', ROULETTE_SERVER, [
        (R_CLI, "    console.log(`  ${line.mine ? 'reporter' : 'reported'}: ${printable(line.text)}`);",
         "    console.log(`  ${line.mine ? 'reporter' : 'reported'}: ${line.text}`);")]),
    ('Messages: the message of any attachment is given to anyone', SERVER, [
        (MESSAGES, '  await requireMember(userId, attachment.message.conversationId);\n  return prisma.message.findUniqueOrThrow({',
         '  return prisma.message.findUniqueOrThrow({')]),
]


def run(target):
    cwd, files = target
    report = os.path.join(BACKUP, 'report.json')
    if os.path.exists(report):
        os.remove(report)  # never read the last run's report if this run dies before writing one
    env = dict(os.environ)
    subprocess.run(CAP + ['npx', 'vitest', 'run', *files, '--reporter=json', f'--outputFile={report}',
                          '--testTimeout=15000'], cwd=os.path.join(ROOT, cwd), env=env,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if not os.path.exists(report):
        raise SystemExit(f'no test report from {cwd} (killed by the time cap, or vitest did not start)')
    data = json.load(open(report))
    failed = [a['fullName'] for t in data['testResults'] for a in t['assertionResults']
              if a['status'] == 'failed']
    total = sum(len(t['assertionResults']) for t in data['testResults'])
    return failed, total, data.get('success', False)


ONLY = os.environ.get('CANARY_ONLY')
if ONLY:
    MUTATIONS = [m for m in MUTATIONS if ONLY in m[0]]
    print(f'CANARY_ONLY={ONLY!r}: {len(MUTATIONS)} breaks', flush=True)

os.makedirs(BACKUP, exist_ok=True)
results = []
missed = []
baseline = {name: run(t) for name, t in [('web', WEB), ('server', SERVER), ('groups', GROUPS),
                                         ('roulette web', ROULETTE_WEB),
                                         ('roulette server', ROULETTE_SERVER)]}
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
        unrestored = []
        for f in files:  # restore every file before giving up on any
            original = os.path.join(BACKUP, os.path.basename(f) + '.orig')
            shutil.copy2(original, f)
            if not filecmp.cmp(f, original, shallow=False):
                unrestored.append(f)
        if unrestored:
            raise SystemExit(f'RESTORE FAILED for {unrestored}')
    results.append({'mutation': name, 'failed': failed, 'total': total})
    print(f'{len(failed):2d} red  {name}', flush=True)
    if not failed:
        missed.append(name)

json.dump(results, open(OUT, 'w'), indent=1)
shutil.rmtree(BACKUP)
print('all files restored and verified; backups removed')
print(f'{len(MUTATIONS) - len(missed)} of {len(MUTATIONS)} breaks caught, '
      f'{time.monotonic() - STARTED:.0f} s ({(time.monotonic() - STARTED) / 60:.1f} min) in total')
if missed:
    raise SystemExit(f'NOT CAUGHT by any attack test: {missed}')
