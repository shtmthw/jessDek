import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// config.ts validates the environment as it loads and exits on a bad value, so load it in a child.
const serverDir = fileURLToPath(new URL('..', import.meta.url));
function loadConfig(env: Record<string, string>) {
  return spawnSync(process.execPath, ['--import', 'tsx', '-e', "await import('./src/config.ts')"], {
    cwd: serverDir,
    env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: 'postgresql://x/y', ...env },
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
