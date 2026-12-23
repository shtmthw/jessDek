import { readFileSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { Client, connect, newApp, resetDb, signUp } from './helpers.js';

let app: FastifyInstance;
beforeAll(async () => {
  app = await newApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

it('takes the old guest accounts that never sent a message out of Discover, and nobody else', async () => {
  const people = {
    silent_otter0001: 'silent_otter0001@guest.invalid',
    chatty_yak0002: 'chatty_yak0002@guest.invalid',
    alice: 'alice@test.dev',
    mallory: 'guest.invalid@test.dev',
  };
  const clients: Record<string, Client> = {};
  for (const [username, email] of Object.entries(people)) {
    clients[username] = new Client(app);
    await signUp(clients[username], username, { email });
  }
  await prisma.user.updateMany({ data: { interestKeys: ['id:hiking'] } });
  await connect(clients.chatty_yak0002!, clients.alice!); // sends a message

  const sql = readFileSync(
    new URL(
      '../prisma/migrations/20261223150000_old_guests_leave_discover/migration.sql',
      import.meta.url,
    ),
    'utf8',
  );
  await prisma.$executeRawUnsafe(sql);

  const out = await prisma.user.findMany({
    where: { interestKeys: { isEmpty: true } },
    select: { username: true },
  });
  expect(out).toEqual([{ username: 'silent_otter0001' }]);
  expect(await prisma.user.count()).toBe(4);
});
