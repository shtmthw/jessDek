import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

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
