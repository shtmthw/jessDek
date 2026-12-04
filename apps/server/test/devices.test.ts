import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { DEVICE_REMOVED_CLOSE, MAX_DEVICES } from '../src/services/devices.js';
import {
  Client,
  REGISTER_DEVICE,
  connect,
  fakeDeviceKey,
  newApp,
  resetDb,
  settle,
  signUp,
  types,
  until,
} from './helpers.js';

/** Device keys on the server (CNSA_PLAN.md phase C1): registration, removal, who sees whose, binding. */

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

const EVENTS = `subscription { events {
  __typename
  ... on DeviceAdded { device { id userId publicKey } }
  ... on DeviceRemoved { userId deviceId }
  ... on MediaRequested { requestId fromUserId fromPeerId fromDeviceId }
} }`;
const MY_DEVICES = `{ myDevices { id userId publicKey } }`;
const DEVICES = `query($u: ID!) { devices(userId: $u) { id userId publicKey } }`;
const REMOVE = `mutation($id: ID!) { removeDevice(id: $id) }`;
const SEND_PHOTO = `mutation($c: ID!, $a: [AttachmentInput!]) { sendMessage(conversationId: $c, body: "", attachments: $a) { attachments { id } } }`;
const REQUEST_MEDIA = `mutation($a: ID!) { requestMedia(attachmentId: $a, part: FILE) { requestId candidates } }`;
const photo = {
  kind: 'IMAGE',
  mimeType: 'image/webp',
  name: 'p.webp',
  size: 1000,
  width: 100,
  height: 100,
  digest: 'd'.repeat(96),
};

/** A browser tab: optional peer and device ids, the server's ack, events and closes. */
function tab(cookie: string, params?: { peerId?: string; deviceId?: string }) {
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
      connected: (_socket, payload) => (state.ack = payload),
      closed: (e) => (state.closeCode ??= (e as { code?: number }).code),
    },
  });
  sockets.push(client);
  client.subscribe(
    { query: EVENTS },
    { next: (r) => events.push(r.data!.events), error: () => undefined, complete: () => undefined },
  );
  const request = (query: string, variables: Record<string, unknown> = {}) =>
    new Promise<{ data?: any; errors?: Array<{ extensions?: { code?: string } }> }>((resolve) => {
      let result: any = {};
      client.subscribe(
        { query, variables },
        {
          next: (r) => (result = r),
          error: (e) => resolve({ errors: Array.isArray(e) ? e : [{}] }),
          complete: () => resolve(result),
        },
      );
    });
  return { events, state, request };
}

async function register(c: Client, key = fakeDeviceKey()) {
  return c.gql<{ registerDevice: { id: string; userId: string; publicKey: string } }>(
    REGISTER_DEVICE,
    { k: key },
  );
}
const codeOf = (r: { errors?: Array<{ extensions?: { code?: string } }> }) =>
  r.errors?.[0]?.extensions?.code;

async function people() {
  const [a, b, eve] = [new Client(app), new Client(app), new Client(app)];
  const alice = await signUp(a, 'alice');
  const bob = await signUp(b, 'bob');
  const evil = await signUp(eve, 'eve');
  return { a, b, eve, alice, bob, evil };
}

describe('registering a device', () => {
  it('stores the key and lists it as yours', async () => {
    const { a, alice } = await people();
    const key = fakeDeviceKey();
    const res = await register(a, key);
    expect(res.errors).toBeUndefined();
    expect(res.data!.registerDevice).toMatchObject({ userId: alice.id, publicKey: key });
    const mine = await a.gql(MY_DEVICES);
    expect(mine.data!.myDevices).toEqual([res.data!.registerDevice]);
  });

  it('refuses keys of the wrong size or encoding', async () => {
    const { a } = await people();
    const good = fakeDeviceKey();
    for (const bad of [
      '',
      Buffer.alloc(2591).toString('base64'),
      Buffer.alloc(2593).toString('base64'),
      good.replace(/=*$/, '') + '!',
      ` ${good}x`,
      Buffer.from(good, 'base64').toString('base64url'),
    ]) {
      expect(codeOf(await register(a, bad))).toBe('BAD_USER_INPUT');
    }
    expect((await a.gql(MY_DEVICES)).data!.myDevices).toEqual([]);
  });

  it('registers a key only once, by anyone, even after it was removed', async () => {
    const { a, b } = await people();
    const key = fakeDeviceKey();
    const first = await register(a, key);
    expect(codeOf(await register(b, key))).toBe('CONFLICT');
    await a.gql(REMOVE, { id: first.data!.registerDevice.id });
    expect(codeOf(await register(a, key))).toBe('CONFLICT');
  });

  it('needs a session, and caps how many devices an account has', async () => {
    expect(codeOf(await register(new Client(app)))).toBe('UNAUTHENTICATED');
    const { a, alice } = await people();
    for (let i = 0; i < MAX_DEVICES; i++)
      await prisma.device.create({ data: { userId: alice.id, publicKey: Buffer.alloc(2592, i) } });
    expect(codeOf(await register(a))).toBe('FORBIDDEN');
  });

  it('limits how fast new devices can be registered', async () => {
    const { a } = await people();
    const results = [];
    for (let i = 0; i < 11; i++) results.push(codeOf(await register(a)));
    expect(results.slice(0, 10).every((c) => c === undefined)).toBe(true);
    expect(results[10]).toBe('RATE_LIMITED');
  });
});

describe('removing a device', () => {
  it('works on your own devices only, and the key is gone from every list', async () => {
    const { a, b } = await people();
    await connect(a, b);
    const dev = (await register(a)).data!.registerDevice;
    expect((await b.gql(REMOVE, { id: dev.id })).data!.removeDevice).toBe(false);
    expect((await b.gql(DEVICES, { u: dev.userId })).data!.devices).toHaveLength(1);

    expect((await a.gql(REMOVE, { id: dev.id })).data!.removeDevice).toBe(true);
    expect((await a.gql(REMOVE, { id: dev.id })).data!.removeDevice).toBe(false);
    expect((await a.gql(MY_DEVICES)).data!.myDevices).toEqual([]);
    expect((await b.gql(DEVICES, { u: dev.userId })).data!.devices).toEqual([]);
    // The row stays, so the id and key are never reused.
    expect(await prisma.device.findUnique({ where: { id: dev.id } })).toMatchObject({
      removedAt: expect.any(Date),
    });
  });
});

describe('who can list whose devices', () => {
  it('chat partners and people with a message request between them, not strangers', async () => {
    const { a, b, eve, alice, evil } = await people();
    await connect(a, b);
    const dev = (await register(a)).data!.registerDevice;
    expect((await b.gql(DEVICES, { u: alice.id })).data!.devices).toEqual([dev]);
    expect((await eve.gql(DEVICES, { u: alice.id })).data!.devices).toEqual([]);

    // A request Eve sent but Alice hasn't answered: both sides can see the other's devices.
    await eve.gql(`mutation($u: String!) { startDirect(username: $u) { id } }`, { u: 'alice' });
    expect((await eve.gql(DEVICES, { u: alice.id })).data!.devices).toEqual([dev]);
    const eveDev = (await register(eve)).data!.registerDevice;
    expect((await a.gql(DEVICES, { u: evil.id })).data!.devices).toEqual([eveDev]);
  });

  it('a pending group invite, both ways', async () => {
    const { a, b, alice, bob } = await people();
    const group = await a.gql(`mutation { createGroup(name: "G", usernames: ["bob"]) { id } }`);
    expect(group.errors).toBeUndefined();
    const aDev = (await register(a)).data!.registerDevice;
    const bDev = (await register(b)).data!.registerDevice;
    expect((await b.gql(DEVICES, { u: alice.id })).data!.devices).toEqual([aDev]);
    expect((await a.gql(DEVICES, { u: bob.id })).data!.devices).toEqual([bDev]);
  });
});

describe('a live connection and its device', () => {
  async function chatWithPhoto() {
    const p = await people();
    const dm = await connect(p.a, p.b);
    const att = (await p.a.gql(SEND_PHOTO, { c: dm.id, a: [photo] })).data!.sendMessage
      .attachments[0] as { id: string };
    return { ...p, dm, att };
  }

  it('binds an active device of the same user, and stamps it on media requests', async () => {
    const { a, b, att, bob } = await chatWithPhoto();
    const aDev = (await register(a)).data!.registerDevice.id;
    const bDev = (await register(b)).data!.registerDevice.id;
    const holder = tab(a.cookie, { peerId: randomUUID(), deviceId: aDev });
    const bobPeer = randomUUID();
    const requester = tab(b.cookie, { peerId: bobPeer, deviceId: bDev });
    await settle();
    expect(holder.state.ack).toEqual({ device: 'ok' });
    const res = await requester.request(REQUEST_MEDIA, { a: att.id });
    expect(res.errors).toBeUndefined();
    expect(res.data!.requestMedia.candidates).toBe(1);
    await until(() => types(holder, 'MediaRequested').length > 0);
    expect(types(holder, 'MediaRequested')[0]).toMatchObject({
      fromUserId: bob.id,
      fromPeerId: bobPeer,
      fromDeviceId: bDev,
    });
  });

  it('fails: a tab without a device asks for media, or is asked', async () => {
    const { a, b, att } = await chatWithPhoto();
    const bDev = (await register(b)).data!.registerDevice.id;
    tab(a.cookie, { peerId: randomUUID() }); // a holder without a device: never a candidate
    const noDevice = tab(b.cookie, { peerId: randomUUID() });
    const requester = tab(b.cookie, { peerId: randomUUID(), deviceId: bDev });
    await settle();
    expect(noDevice.state.ack).toEqual({ device: 'none' });
    expect(codeOf(await noDevice.request(REQUEST_MEDIA, { a: att.id }))).toBe('BAD_USER_INPUT');
    expect(
      (await requester.request(REQUEST_MEDIA, { a: att.id })).data!.requestMedia.candidates,
    ).toBe(0);
  });

  it('fails: claiming someone else’s device, or a removed one', async () => {
    const { a, b, att } = await chatWithPhoto();
    const aDev = (await register(a)).data!.registerDevice.id;
    const stolen = tab(b.cookie, { peerId: randomUUID(), deviceId: aDev });
    const removed = (await register(b)).data!.registerDevice.id;
    await b.gql(REMOVE, { id: removed });
    const stale = tab(b.cookie, { peerId: randomUUID(), deviceId: removed });
    await settle();
    for (const t of [stolen, stale]) {
      expect(t.state.ack).toEqual({ device: 'unknown' });
      expect(codeOf(await t.request(REQUEST_MEDIA, { a: att.id }))).toBe('BAD_USER_INPUT');
    }
  });

  it('removing a device closes its live connections', async () => {
    const { a } = await people();
    const dev = (await register(a)).data!.registerDevice.id;
    const live = tab(a.cookie, { peerId: randomUUID(), deviceId: dev });
    const other = tab(a.cookie, { peerId: randomUUID() });
    await settle();
    expect(live.state.ack).toEqual({ device: 'ok' });
    await a.gql(REMOVE, { id: dev });
    await until(() => live.state.closeCode !== undefined);
    expect(live.state.closeCode).toBe(DEVICE_REMOVED_CLOSE);
    expect(other.state.closeCode).toBeUndefined();
  });
});

describe('device events', () => {
  it('tell you and the people who can see your devices, and nobody else', async () => {
    const { a, b, eve, alice } = await people();
    await connect(a, b);
    const self = tab(a.cookie);
    const partner = tab(b.cookie);
    const stranger = tab(eve.cookie);
    await settle();

    const dev = (await register(a)).data!.registerDevice;
    await until(
      () => types(partner, 'DeviceAdded').length > 0 && types(self, 'DeviceAdded').length > 0,
    );
    expect(types(partner, 'DeviceAdded')[0]).toEqual({ __typename: 'DeviceAdded', device: dev });

    await a.gql(REMOVE, { id: dev.id });
    await until(() => types(partner, 'DeviceRemoved').length > 0);
    expect(types(partner, 'DeviceRemoved')[0]).toEqual({
      __typename: 'DeviceRemoved',
      userId: alice.id,
      deviceId: dev.id,
    });
    await settle();
    expect(stranger.events).toEqual([]);
  });
});
