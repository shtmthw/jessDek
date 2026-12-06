import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const PEPPER = 'ab'.repeat(32);

// config.ts validates the environment as it loads and exits on a bad value, so load it in a child.
const serverDir = fileURLToPath(new URL('..', import.meta.url));
function loadConfig(env: Record<string, string>) {
  return spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/config.ts')"], {
    cwd: serverDir,
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://x/y',
      PASSWORD_PEPPER: PEPPER,
      ...env,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

describe('JWT_SECRET', () => {
  it('must carry enough randomness to stay safe against a quantum computer', () => {
    const short = loadConfig({ JWT_SECRET: 'a'.repeat(31) });
    expect(short.status).toBe(1);
    expect(short.stderr).toContain('JWT_SECRET must be at least 32 characters');
    expect(loadConfig({ JWT_SECRET: 'a'.repeat(32) }).status).toBe(0);
    expect(loadConfig({}).status).toBe(0); // unset: a random 256-bit secret per start
  });

  it('refuses the placeholder that .env.example used to ship', () => {
    const res = loadConfig({ JWT_SECRET: 'change-me-to-a-long-random-string' });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('still the example value from .env.example');
    expect(res.stderr).toContain('openssl rand -hex 32');
  });

  describe('from a file (JWT_SECRET_FILE; the Docker image keeps one in its own volume)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jwt-secret-'));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const fileWith = (name: string, content: string) => {
      const file = join(dir, name);
      writeFileSync(file, content);
      return file;
    };

    it('starts with a good value, whitespace around it ignored', () => {
      const file = fileWith('good', `${'cd'.repeat(32)}\n`);
      expect(loadConfig({ JWT_SECRET: '', JWT_SECRET_FILE: file }).status).toBe(0);
      // 31 characters plus the newline is still 31: the length is checked after trimming.
      const short = loadConfig({
        JWT_SECRET_FILE: fileWith('padded', `${'a'.repeat(31)}\n`),
      });
      expect(short.status).toBe(1);
    });

    it('is held to the same 32-character floor and the same placeholder refusal', () => {
      const short = loadConfig({ JWT_SECRET_FILE: fileWith('short', 'a'.repeat(31)) });
      expect(short.status).toBe(1);
      expect(short.stderr).toContain(
        'JWT_SECRET must be at least 32 characters (make one with: openssl rand -hex 32)',
      );
      const empty = loadConfig({ JWT_SECRET_FILE: fileWith('empty', '\n') });
      expect(empty.status).toBe(1); // a file that exists is never quietly replaced by a random secret
      expect(empty.stderr).toContain('JWT_SECRET must be at least 32 characters');
      const placeholder = loadConfig({
        JWT_SECRET_FILE: fileWith('placeholder', 'change-me-to-a-long-random-string\n'),
      });
      expect(placeholder.status).toBe(1);
      expect(placeholder.stderr).toContain('still the example value');
      expect(loadConfig({ JWT_SECRET_FILE: fileWith('exact', 'a'.repeat(32)) }).status).toBe(0);
    });

    it('is refused when it cannot be read', () => {
      const res = loadConfig({ JWT_SECRET: '', JWT_SECRET_FILE: join(dir, 'nope') });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("JWT_SECRET_FILE: can't read");
    });

    it('gives way to JWT_SECRET when both are set (like the pepper)', () => {
      const bad = fileWith('ignored', 'too short');
      expect(loadConfig({ JWT_SECRET: 'a'.repeat(32), JWT_SECRET_FILE: bad }).status).toBe(0);
      expect(
        loadConfig({ JWT_SECRET: 'a'.repeat(32), JWT_SECRET_FILE: join(dir, 'nope') }).status,
      ).toBe(0);
      // And the other way round: a bad JWT_SECRET is not rescued by a good file.
      const good = fileWith('good2', 'cd'.repeat(32));
      expect(loadConfig({ JWT_SECRET: 'a'.repeat(31), JWT_SECRET_FILE: good }).status).toBe(1);
    });
  });
});

describe('PASSWORD_PEPPER', () => {
  it('is required, and must be exactly 32 bytes of hex', () => {
    const missing = loadConfig({ PASSWORD_PEPPER: '' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('PASSWORD_PEPPER: is required');
    for (const bad of [
      'ab'.repeat(31),
      'ab'.repeat(33),
      'zz'.repeat(32),
      'a-long-password-is-not-a-key',
    ]) {
      const res = loadConfig({ PASSWORD_PEPPER: bad });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('must be 64 hex characters');
    }
    expect(loadConfig({ PASSWORD_PEPPER: PEPPER }).status).toBe(0);
  });

  it('can come from a file (the Docker image keeps it in its own volume)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pepper-'));
    const file = join(dir, 'password-pepper');
    writeFileSync(file, `${'cd'.repeat(32)}\n`);
    expect(loadConfig({ PASSWORD_PEPPER: '', PASSWORD_PEPPER_FILE: file }).status).toBe(0);
    const unreadable = loadConfig({ PASSWORD_PEPPER: '', PASSWORD_PEPPER_FILE: join(dir, 'nope') });
    expect(unreadable.status).toBe(1);
    expect(unreadable.stderr).toContain("PASSWORD_PEPPER_FILE: can't read");
  });
});

describe('PASSWORD_PEPPER_PREVIOUS', () => {
  it('takes peppers being rotated out, each 32 bytes of hex', () => {
    expect(loadConfig({ PASSWORD_PEPPER_PREVIOUS: 'cd'.repeat(32) }).status).toBe(0);
    expect(
      loadConfig({ PASSWORD_PEPPER_PREVIOUS: `${'cd'.repeat(32)}, ${'ef'.repeat(32)}` }).status,
    ).toBe(0);
    for (const bad of ['cd'.repeat(31), `${'cd'.repeat(32)},nope`, 'a-password']) {
      const res = loadConfig({ PASSWORD_PEPPER_PREVIOUS: bad });
      expect(res.status).toBe(1);
      expect(res.stderr).toContain('PASSWORD_PEPPER_PREVIOUS');
    }
  });
});

describe('TRUST_PROXY and SIGNUPS_PER_HOUR', () => {
  const show = (env: Record<string, string>) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        "const { config } = await import('./src/config.ts'); const t = config.trustProxy; console.log(JSON.stringify(typeof t === 'function' ? ['fn', t('1.2.3.4', 0), t('1.2.3.4', 2)] : t), config.signupsPerHour)",
      ],
      {
        cwd: serverDir,
        env: {
          PATH: process.env.PATH,
          NODE_ENV: 'test',
          DATABASE_URL: 'postgresql://x/y',
          PASSWORD_PEPPER: PEPPER,
          ...env,
        },
        encoding: 'utf8',
        timeout: 15_000,
      },
    ).stdout.trim();

  it('trusts only private and loopback hops by default', () => {
    expect(show({})).toBe('["loopback","linklocal","uniquelocal"] 20');
  });

  it('reads true, false, a hop count and address lists', () => {
    expect(show({ TRUST_PROXY: 'false' })).toBe('false 20');
    expect(show({ TRUST_PROXY: 'true' })).toBe('true 20');
    expect(show({ TRUST_PROXY: '2' })).toBe('["fn",true,false] 20');
    expect(show({ TRUST_PROXY: '10.0.0.0/8, 192.168.1.4' })).toBe(
      '["10.0.0.0/8","192.168.1.4"] 20',
    );
    expect(show({ SIGNUPS_PER_HOUR: '5' })).toBe('["loopback","linklocal","uniquelocal"] 5');
  });

  it('refuses a sign-up limit that isn’t a positive number', () => {
    for (const bad of ['0', '-1', 'lots'])
      expect(loadConfig({ SIGNUPS_PER_HOUR: bad }).status).toBe(1);
  });
});
