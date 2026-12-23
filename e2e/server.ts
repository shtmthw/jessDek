import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));

/** Database used by the e2e run. Created beforehand (CI: the service database). */
export const e2eDatabaseUrl =
  process.env.DATABASE_URL_E2E ?? 'postgresql://postgres:postgres@localhost:55432/realtime_e2e';

/** The pepper the test server seals passwords under. Anything seeded before it starts must use it too. */
export const e2ePepper = 'e2e0'.repeat(16);

/** Builds the playwright `webServer` entry that runs the real production-mode server. */
export function webServer(port: number, databaseUrl: string) {
  return {
    // Same code path as the Docker image: the API serves the built web app.
    command:
      'npx prisma migrate deploy --schema apps/server/prisma/schema.prisma && npx tsx apps/server/src/index.ts',
    cwd: root,
    url: `http://localhost:${port}/healthz`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: databaseUrl,
      JWT_SECRET: 'e2e-secret-e2e-secret-e2e-secret',
      PASSWORD_PEPPER: e2ePepper,
      // Every test signs up its own people from 127.0.0.1, far past the default 20 an hour.
      SIGNUPS_PER_HOUR: '100000',
      ROULETTE_ENABLED: 'true',
      GUESTS_PER_HOUR: '100000',
      // No external STUN in CI: browsers on one machine connect over host candidates.
      ICE_SERVERS: '[]',
    },
  };
}

/** Empties every table so each run starts from a clean slate. */
export function resetDatabase(databaseUrl: string) {
  const env = { ...process.env, DATABASE_URL: databaseUrl };
  execSync('npx prisma migrate deploy --schema apps/server/prisma/schema.prisma', {
    cwd: root,
    env,
    stdio: 'pipe',
  });
  execSync(
    `npx prisma db execute --schema apps/server/prisma/schema.prisma --stdin <<< 'TRUNCATE "Attachment","Message","ConversationMember","Conversation","User","RouletteReport","RouletteBan" CASCADE;'`,
    { cwd: root, env, stdio: 'pipe', shell: '/bin/bash' },
  );
}

/** Runs one SQL statement on the e2e database, for a test that has to change what the server holds. */
export function runSql(databaseUrl: string, sql: string) {
  execSync('npx prisma db execute --schema apps/server/prisma/schema.prisma --stdin', {
    cwd: root,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    input: sql,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
