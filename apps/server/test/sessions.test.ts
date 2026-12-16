import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { SignJWT } from 'jose';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, signSession } from '../src/auth.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import {
  createSession,
  endSession,
  MAX_SESSIONS,
  RENEW_AFTER_MS,
  SESSION_ENDED_CLOSE,
  SESSION_IDLE_MS,
  sweepSessions,
} from '../src/services/sessions.js';
import {
  Client,
  REGISTER_DEVICE,
  SEND_SEALED,
  connect,
  ensureDevice,
  fakeDeviceKey,
  fakeSealed,
  fakeSignature,
  newApp,
  newMessageId,
  resetDb,
  settle,
  signIn,
  signUp,
  types,
  until,
} from './helpers.js';

/**
 * Server-side sessions (HARDENING.md §1). Each test that ends a session plays someone holding a
 * copy of the cookie (stolen, or left on a shared computer) and checks it stops working, over HTTP,
 * over the WebSocket and at the relay.
 */

let app: FastifyInstance;
let port: number;
const sockets: WsClient[] = [];

beforeAll(async () => {
  app = await newApp();
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);
afterEach(async () => {
  await Promise.all(sockets.splice(0).map((s) => s.dispose()));
  await new Promise((r) => setTimeout(r, 150));
});

const ME = `{ me { id } }`;
const EVENTS = `subscription { events { __typename ... on DeviceRemoved { userId deviceId } } }`;

/** A copy of someone's cookie, used from another machine. */
function copyOf(client: Client): Client {
  const copy = new Client(app);
  copy.cookie = client.cookie;
  return copy;
}

const sessionIdOf = (client: Client) => {
  const token = decodeURIComponent(client.cookie.split('=')[1]!);
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sid as string;
};

/** A browser tab on the WebSocket, with its close code and events. */
function tab(cookie: string, params?: Record<string, unknown>) {
  class CookieSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const events: any[] = [];
  const state: { ack?: unknown; closeCode?: number } = {};
  const client = createClient({
    url: `ws://127.0.0.1:${port}/graphql`,
    webSocketImpl: CookieSocket,
    retryAttempts: 0,
    connectionParams: params,
    on: {
      connected: (_s, payload) => (state.ack = payload),
      closed: (e) => (state.closeCode ??= (e as { code?: number }).code),
    },
  });
  sockets.push(client);
  client.subscribe(
    { query: EVENTS },
    { next: (r) => events.push(r.data!.events), error: () => undefined, complete: () => undefined },
  );
  return { events, state };
}

describe('a session', () => {
  it('control: signing up and in each start one, and the cookie names it', async () => {
    const a = new Client(app);
    const alice = await signUp(a, 'alice');
    expect((await a.gql(ME)).data!.me).toEqual({ id: alice.id });
    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionIdOf(a) } });
    expect(session).toMatchObject({ userId: alice.id, revokedAt: null });
    expect(session.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_IDLE_MS - 60_000);

    const laptop = new Client(app);
    await signIn(laptop, 'alice');
    expect(sessionIdOf(laptop)).not.toBe(sessionIdOf(a));
    expect(await prisma.session.count({ where: { userId: alice.id, revokedAt: null } })).toBe(2);
  });

  it('fails: a copy of the cookie, once its owner signed out', async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    const stolen = copyOf(a);
    expect((await stolen.gql(ME)).data!.me).not.toBeNull(); // control: the copy worked before
    await a.gql(`mutation { signOut }`);
    expect((await stolen.gql(ME)).data!.me).toBeNull();
    const res = await stolen.gql(`mutation { createGroup(name: "x", usernames: []) { id } }`);
    expect(res.errors?.[0]?.extensions?.code).toBe('UNAUTHENTICATED');
  });

  it('fails: a cookie from before sessions (a genuine token without a session id)', async () => {
    const a = new Client(app);
    const alice = await signUp(a, 'alice');
    const legacy = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(alice.id)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(config.jwtSecret));
    const old = new Client(app);
    old.cookie = `${SESSION_COOKIE}=${legacy}`;
    expect((await old.gql(ME)).data!.me).toBeNull();
  });

  it('fails: a genuine signature naming a session that never existed, or another account’s', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    const alice = await signUp(a, 'alice');
    await signUp(b, 'bob');
    for (const token of [
      await signSession(alice.id, randomUUID()), // made up (as if JWT_SECRET had leaked)
      await signSession(alice.id, sessionIdOf(b)), // Bob's live session, with Alice's id
    ]) {
      const forged = new Client(app);
      forged.cookie = `${SESSION_COOKIE}=${token}`;
      expect((await forged.gql(ME)).data!.me).toBeNull();
    }
  });

  it('a new sign-in in the same browser ends the session it had, device and all', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    const alice = await signUp(a, 'alice');
    await signUp(b, 'bob');
    await connect(a, b);
    const watcher = tab(b.cookie);
    await settle();
    // Her browser's device: made when it sent the request above.
    const dev = { id: await ensureDevice(a) };
    const before = copyOf(a);
    await signIn(a, 'bob'); // someone else signs in on Alice's browser
    expect((await before.gql(ME)).data!.me).toBeNull();
    await until(() => types(watcher, 'DeviceRemoved').length > 0);
    expect(types(watcher, 'DeviceRemoved')[0]).toEqual({
      __typename: 'DeviceRemoved',
      userId: alice.id,
      deviceId: dev.id,
    });
  });

  it('signing out ends its device and closes its sockets, and leaves other sessions alone', async () => {
    const a = new Client(app);
    const alice = await signUp(a, 'alice');
    await a.gql(REGISTER_DEVICE, { k: fakeDeviceKey() });
    const phone = new Client(app);
    await signIn(phone, 'alice');
    const here = tab(a.cookie);
    const there = tab(phone.cookie);
    await settle();
    await a.gql(`mutation { signOut }`);
    await until(() => here.state.closeCode !== undefined);
    expect(here.state.closeCode).toBe(SESSION_ENDED_CLOSE);
    expect(await prisma.device.count({ where: { userId: alice.id, removedAt: null } })).toBe(0);
    await settle();
    expect(there.state.closeCode).toBeUndefined();
    expect((await phone.gql(ME)).data!.me).toEqual({ id: alice.id });
  });
});

describe('staying signed in', () => {
  it('a session in use is pushed back, with a fresh cookie, at most once an hour', async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    const id = sessionIdOf(a);
    const firstCookie = a.cookie;
    await a.gql(ME);
    expect(a.cookie).toBe(firstCookie); // used just now: nothing to write

    const twoHoursAgo = new Date(Date.now() - 2 * RENEW_AFTER_MS);
    await prisma.session.update({
      where: { id },
      data: { lastSeenAt: twoHoursAgo, expiresAt: new Date(Date.now() + 1000 * 60 * 60) },
    });
    await new Promise((r) => setTimeout(r, 1100)); // a new token has a later iat
    await a.gql(ME);
    expect(a.cookie).not.toBe(firstCookie);
    expect(sessionIdOf(a)).toBe(id); // the same session, renewed
    const renewed = await prisma.session.findUniqueOrThrow({ where: { id } });
    expect(renewed.lastSeenAt.getTime()).toBeGreaterThan(twoHoursAgo.getTime());
    expect(renewed.expiresAt.getTime() - Date.now()).toBeGreaterThan(SESSION_IDLE_MS - 60_000);
  });

  it('a sign-out in the same request as a renewal still clears the cookie', async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    await prisma.session.update({
      where: { id: sessionIdOf(a) },
      data: { lastSeenAt: new Date(Date.now() - 2 * RENEW_AFTER_MS) },
    });
    await a.gql(`mutation { signOut }`);
    expect(a.cookie).toBe('');
  });

  it('fails: a session unused for 30 days, even with a genuine cookie', async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    await prisma.session.update({
      where: { id: sessionIdOf(a) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await a.gql(ME)).data!.me).toBeNull();
    const t = tab(a.cookie);
    await until(() => t.state.closeCode !== undefined);
    expect(t.state.closeCode).toBe(SESSION_ENDED_CLOSE);
  });

  it('the sweep ends run-out sessions: their device goes, contacts hear, sockets close', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    const alice = await signUp(a, 'alice');
    await signUp(b, 'bob');
    await connect(a, b);
    const dev = (await a.gql(REGISTER_DEVICE, { k: fakeDeviceKey() })).data!.registerDevice;
    const open = tab(a.cookie);
    const watcher = tab(b.cookie);
    await settle();
    await prisma.session.update({
      where: { id: sessionIdOf(a) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // Already off every list before the sweep (lists check the session).
    const list = await b.gql(`query($u: ID!) { devices(userId: $u) { id } }`, { u: alice.id });
    expect(list.data!.devices).toEqual([]);

    expect(await sweepSessions()).toBe(1);
    await until(() => open.state.closeCode !== undefined);
    expect(open.state.closeCode).toBe(SESSION_ENDED_CLOSE);
    await until(() => types(watcher, 'DeviceRemoved').length > 0);
    expect(types(watcher, 'DeviceRemoved')[0]).toMatchObject({ deviceId: dev.id });
    expect(await sweepSessions()).toBe(0); // nothing twice
  });

  it('the sweep deletes the rows of sessions that ended long ago, and only those', async () => {
    const a = new Client(app);
    const alice = await signUp(a, 'alice');
    const day = 24 * 60 * 60 * 1000;
    const old = await prisma.session.create({
      data: { userId: alice.id, expiresAt: new Date(Date.now() - 40 * day) },
    });
    const recent = await prisma.session.create({
      data: { userId: alice.id, expiresAt: new Date(Date.now() - day), revokedAt: new Date() },
    });
    await sweepSessions();
    expect(await prisma.session.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.session.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect((await a.gql(ME)).data!.me).toEqual({ id: alice.id });
  });

  it(`keeps at most ${MAX_SESSIONS} live sessions per account, ending the least recently used`, async () => {
    const a = new Client(app);
    const alice = await signUp(a, 'alice');
    // `a` is the oldest; make it look unused for a while.
    await prisma.session.update({
      where: { id: sessionIdOf(a) },
      data: { lastSeenAt: new Date(Date.now() - 1000 * 60 * 30) },
    });
    for (let i = 0; i < MAX_SESSIONS; i++) await createSession(alice.id);
    expect(await prisma.session.count({ where: { userId: alice.id, revokedAt: null } })).toBe(
      MAX_SESSIONS,
    );
    expect((await a.gql(ME)).data!.me).toBeNull();
  });
});

describe('a session that ends while its socket is open', () => {
  it('runs nothing more, even for a client that ignores the close', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    const alice = await signUp(a, 'alice');
    await signUp(b, 'bob');
    const { id: chat } = await connect(a, b);

    // A raw client that never acts on the server's close frame and keeps sending.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/graphql`, 'graphql-transport-ws', {
      headers: { cookie: a.cookie },
    });
    const replies: any[] = [];
    ws.on('message', (m) => replies.push(JSON.parse(String(m))));
    await new Promise((r) => ws.once('open', r));
    ws.send(JSON.stringify({ type: 'connection_init' }));
    await until(() => replies.some((r) => r.type === 'connection_ack'));

    // Alice's browser has sent before (connecting), so it has a device and a ready key (epoch 1).
    const send = (opId: string, id: string) =>
      ws.send(
        JSON.stringify({
          id: opId,
          type: 'subscribe',
          payload: {
            query: SEND_SEALED,
            variables: { id, c: chat, e: 1, b: fakeSealed(), s: fakeSignature() },
          },
        }),
      );
    const before = newMessageId();
    send('1', before);
    await until(() => replies.some((r) => r.id === '1' && r.type === 'complete'));
    // Ignore the close frame too: paused, this client never reads it, answers it, or lets the
    // server's close handshake finish before the session’s 1s terminate grace.
    ws.pause();

    await endSession(sessionIdOf(a));
    // Marking a chat read needs only the context's user, so it would run if the socket still
    // spoke for the ended session (sending a message is also stopped by the session's device).
    const stamp = new Date(0);
    await prisma.conversationMember.update({
      where: { conversationId_userId: { conversationId: chat, userId: alice.id } },
      data: { lastReadAt: stamp },
    });
    try {
      ws.send(
        JSON.stringify({
          id: 'read',
          type: 'subscribe',
          payload: {
            query: `mutation($c: ID!) { markRead(conversationId: $c) { id } }`,
            variables: { c: chat },
          },
        }),
      );
    } catch {
      /* the socket may be gone already */
    }
    const after = Array.from({ length: 5 }, () => newMessageId());
    for (const [i, id] of after.entries()) {
      try {
        send(`after-${i}`, id);
      } catch {
        /* the socket may be gone already */
      }
    }
    await settle(600);
    ws.terminate();
    const member = await prisma.conversationMember.findUniqueOrThrow({
      where: { conversationId_userId: { conversationId: chat, userId: alice.id } },
      select: { lastReadAt: true },
    });
    expect(member.lastReadAt).toEqual(stamp);
    const stored = (await prisma.message.findMany({ select: { id: true } })).map((m) => m.id);
    expect(stored).toContain(before); // control
    expect(stored.filter((id) => after.includes(id))).toEqual([]);
  });
});
