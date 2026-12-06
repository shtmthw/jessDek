import { buildApp } from './app.js';
import { preparePasswordCheck, resealPasswordHashes } from './auth.js';
import { config } from './config.js';
import { prisma } from './db.js';
import { startSessionSweeps } from './services/sessions.js';

// Passwords from before the pepper get their second layer now, and ones under a pepper being
// rotated out move to the current one; a wrong pepper stops the start.
try {
  const { sealed, resealed } = await resealPasswordHashes();
  if (sealed > 0) console.log(`[auth] sealed ${sealed} password hash(es) with the pepper`);
  if (resealed > 0)
    console.log(
      `[auth] re-sealed ${resealed} password hash(es) with the new pepper. PASSWORD_PEPPER_PREVIOUS can go now.`,
    );
} catch (err) {
  console.error(`[auth] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
// Before taking requests, so no sign-in pays for it (auth.ts).
await preparePasswordCheck();

const app = await buildApp();
// Sessions unused for 30 days end, and their devices with them (services/sessions.ts).
startSessionSweeps((err) => app.log.error(err, 'session sweep failed'));

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  app.log.info(`${signal} received, shutting down`);
  const force = setTimeout(() => process.exit(1), 10_000);
  force.unref();
  try {
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

try {
  await app.listen({ port: config.port, host: config.host });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
