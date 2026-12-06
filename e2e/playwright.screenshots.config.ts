import { execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';
import { e2ePepper, resetDatabase, root, webServer } from './server';

const PORT = 4312;
const DATABASE_URL =
  process.env.DATABASE_URL_SHOTS ?? 'postgresql://postgres:postgres@localhost:55432/realtime_shots';

// The seeded users' password, made fresh for each run (the repo is public, so it never holds one).
// Workers inherit it from the main process, which sets it first.
process.env.SEED_PASSWORD ??= randomBytes(12).toString('base64url');

// Reset + seed demo data before the server starts, so screenshots are reproducible. The crowd
// fills the Discover deck (its people are the same on every run).
resetDatabase(DATABASE_URL);
execSync('npx tsx apps/server/prisma/seed.ts', {
  cwd: root,
  env: {
    ...process.env,
    DATABASE_URL,
    JWT_SECRET: 'screenshots-secret-screenshots-secret',
    PASSWORD_PEPPER: e2ePepper,
    SEED_CROWD: '80',
  },
  stdio: 'pipe',
});

export default defineConfig({
  testDir: './screenshots',
  workers: 1,
  timeout: 180_000,
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    ...devices['Desktop Chrome'],
    launchOptions: { args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] },
  },
  webServer: webServer(PORT, DATABASE_URL),
});
