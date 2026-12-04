import { buildApp } from './app.js';
import { sealLegacyPasswordHashes } from './auth.js';
import { config } from './config.js';
import { prisma } from './db.js';

// Passwords from before the pepper get their second layer now; a wrong pepper stops the start.
try {
  const sealed = await sealLegacyPasswordHashes();
  if (sealed > 0) console.log(`[auth] sealed ${sealed} password hash(es) with the pepper`);
} catch (err) {
  console.error(`[auth] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const app = await buildApp();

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
