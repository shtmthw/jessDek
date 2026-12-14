import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { KEM_KEY_BYTES, KEM_SIGNATURE_BYTES, MAX_DEVICES } from '../src/services/devices.js';
import { SESSION_ENDED_CLOSE } from '../src/services/sessions.js';
import {
  Client,
  REGISTER_DEVICE,
  connect,
  fakeDeviceKey,
  fakeKemKey,
  fakeKemSignature,
  newApp,
  resetDb,
  settle,
  signIn,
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
const SEND_PHOTO = `mutation($id: ID!, $c: ID!, $a: [AttachmentInput!]) { sendMessage(id: $id, conversationId: $c, body: "", attachments: $a) { attachments { id } } }`;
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
    // Removing it signed that browser out; signed in again, the old key is still taken.
    const again = new Client(app);
    await signIn(again, 'alice');
    expect(codeOf(await register(again, key))).toBe('CONFLICT');
  });

  it('needs a session, and caps how many devices an account has', async () => {
    expect(codeOf(await register(new Client(app)))).toBe('UNAUTHENTICATED');
    const { a, alice } = await people();
    const expiresAt = new Date(Date.now() + 60_000);
    for (let i = 0; i < MAX_DEVICES; i++) {
      const session = await prisma.session.create({ data: { userId: alice.id, expiresAt } });
      await prisma.device.create({
        data: { userId: alice.id, sessionId: session.id, publicKey: Buffer.alloc(2592, i) },
      });
    }
    expect(codeOf(await register(a))).toBe('FORBIDDEN');
  });

  it('counts only devices whose session is live', async () => {
    const { a, alice } = await people();
    for (let i = 0; i < MAX_DEVICES; i++) {
      const ended = await prisma.session.create({
        data: { userId: alice.id, expiresAt: new Date(Date.now() - 1000) },
      });
      await prisma.device.create({
        data: { userId: alice.id, sessionId: ended.id, publicKey: Buffer.alloc(2592, i) },
      });
    }
    expect(codeOf(await register(a))).toBeUndefined();
    expect((await a.gql(MY_DEVICES)).data!.myDevices).toHaveLength(1);
  });

  it('a session has one device: a new key retires the one it had', async () => {
    const { a, b } = await people();
    await connect(a, b);
    const first = (await register(a)).data!.registerDevice;
    const second = (await register(a)).data!.registerDevice;
    expect((await a.gql(MY_DEVICES)).data!.myDevices).toEqual([second]);
    expect((await b.gql(DEVICES, { u: first.userId })).data!.devices).toEqual([second]);
    expect(await prisma.device.findUnique({ where: { id: first.id } })).toMatchObject({
      removedAt: expect.any(Date),
    });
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

    // From another browser of the same person.
    const laptop = new Client(app);
    await signIn(laptop, 'alice');
    expect((await laptop.gql(REMOVE, { id: dev.id })).data!.removeDevice).toBe(true);
    expect((await laptop.gql(REMOVE, { id: dev.id })).data!.removeDevice).toBe(false);
    expect((await laptop.gql(MY_DEVICES)).data!.myDevices).toEqual([]);
    expect((await b.gql(DEVICES, { u: dev.userId })).data!.devices).toEqual([]);
    // The row stays, so the id and key are never reused.
    expect(await prisma.device.findUnique({ where: { id: dev.id } })).toMatchObject({
      removedAt: expect.any(Date),
    });
  });

  it('signs that browser out for good: it can’t register a new key', async () => {
    const { a } = await people();
    const dev = (await register(a)).data!.registerDevice;
    const laptop = new Client(app);
    await signIn(laptop, 'alice');
    await laptop.gql(REMOVE, { id: dev.id });
    expect((await a.gql(`{ me { id } }`)).data!.me).toBeNull();
    expect(codeOf(await register(a))).toBe('UNAUTHENTICATED');
    expect((await laptop.gql(MY_DEVICES)).data!.myDevices).toEqual([]);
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

  it('fails: claiming someone else’s device, another session’s, or a retired one', async () => {
    const { a, b, att } = await chatWithPhoto();
    const aDev = (await register(a)).data!.registerDevice.id;
    const refused = async (t: ReturnType<typeof tab>) => {
      await settle();
      expect(t.state.ack).toEqual({ device: 'unknown' });
      expect(codeOf(await t.request(REQUEST_MEDIA, { a: att.id }))).toBe('BAD_USER_INPUT');
    };
    await refused(tab(b.cookie, { peerId: randomUUID(), deviceId: aDev }));
    // Bob's phone registered a device; his laptop (same account, another session, both live)
    // names it. Checked before anything retires the phone's device.
    const phoneDev = (await register(b)).data!.registerDevice.id;
    const laptop = new Client(app);
    await signIn(laptop, 'bob');
    await refused(tab(laptop.cookie, { peerId: randomUUID(), deviceId: phoneDev }));
    // Control: the phone itself may name it.
    const own = tab(b.cookie, { peerId: randomUUID(), deviceId: phoneDev });
    await settle();
    expect(own.state.ack).toEqual({ device: 'ok' });
    // The phone lost its key and made a new one: the old one is retired.
    await register(b);
    await refused(tab(b.cookie, { peerId: randomUUID(), deviceId: phoneDev }));
  });

  it('removing a device closes every connection of its session, and only those', async () => {
    const { a } = await people();
    const dev = (await register(a)).data!.registerDevice.id;
    const live = tab(a.cookie, { peerId: randomUUID(), deviceId: dev });
    const sameBrowser = tab(a.cookie, { peerId: randomUUID() });
    const laptop = new Client(app);
    await signIn(laptop, 'alice');
    const elsewhere = tab(laptop.cookie, { peerId: randomUUID() });
    await settle();
    expect(live.state.ack).toEqual({ device: 'ok' });
    await laptop.gql(REMOVE, { id: dev });
    await until(
      () => live.state.closeCode !== undefined && sameBrowser.state.closeCode !== undefined,
    );
    expect(live.state.closeCode).toBe(SESSION_ENDED_CLOSE);
    expect(sameBrowser.state.closeCode).toBe(SESSION_ENDED_CLOSE);
    await settle();
    expect(elsewhere.state.closeCode).toBeUndefined();
    // And it can't come back.
    const retry = tab(a.cookie, { peerId: randomUUID(), deviceId: dev });
    await until(() => retry.state.closeCode !== undefined);
    expect(retry.state.closeCode).toBe(SESSION_ENDED_CLOSE);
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

    await a.gql(`mutation { signOut }`);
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

describe('KEM keys', () => {
  const FIELDS = 'id userId publicKey kemPublicKey kemSignature';
  const REGISTER_WITH_KEM = `mutation($k: String!, $kk: String, $ks: String) {
    registerDevice(publicKey: $k, kemPublicKey: $kk, kemSignature: $ks) { ${FIELDS} }
  }`;
  const PUBLISH = `mutation($id: ID!, $kk: String!, $ks: String!) {
    publishKemKey(id: $id, kemPublicKey: $kk, kemSignature: $ks) { ${FIELDS} }
  }`;
  const KEM_EVENTS = `subscription { events {
    __typename
    ... on DeviceAdded { device { ${FIELDS} } }
    ... on DeviceUpdated { device { ${FIELDS} } }
  } }`;
  type Dev = {
    id: string;
    userId: string;
    kemPublicKey: string | null;
    kemSignature: string | null;
  };

  const registerKem = (c: Client, kk: unknown = fakeKemKey(), ks: unknown = fakeKemSignature()) =>
    c.gql<{ registerDevice: Dev }>(REGISTER_WITH_KEM, { k: fakeDeviceKey(), kk, ks });
  const publish = (c: Client, id: string, kk = fakeKemKey(), ks = fakeKemSignature()) =>
    c.gql<{ publishKemKey: Dev }>(PUBLISH, { id, kk, ks });
  /** Events with the KEM fields, for `cookie`. */
  function watch(cookie: string) {
    const events: any[] = [];
    class CookieSocket extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols, { headers: { cookie } });
      }
    }
    const client = createClient({
      url: `ws://127.0.0.1:${port}/graphql`,
      webSocketImpl: CookieSocket,
      retryAttempts: 0,
    });
    sockets.push(client);
    client.subscribe(
      { query: KEM_EVENTS },
      {
        next: (r) => events.push(r.data!.events),
        error: () => undefined,
        complete: () => undefined,
      },
    );
    return events;
  }

  it('registers with the device and is listed to everyone who can see it', async () => {
    const { a, b, alice } = await people();
    await connect(a, b);
    const [kk, ks] = [fakeKemKey(), fakeKemSignature()];
    const res = await registerKem(a, kk, ks);
    expect(res.errors).toBeUndefined();
    const dev = res.data!.registerDevice;
    expect(dev).toMatchObject({ userId: alice.id, kemPublicKey: kk, kemSignature: ks });
    const mine = await a.gql(`{ myDevices { ${FIELDS} } }`);
    expect(mine.data!.myDevices).toEqual([dev]);
    const theirs = await b.gql(`query($u: ID!) { devices(userId: $u) { ${FIELDS} } }`, {
      u: alice.id,
    });
    expect(theirs.data!.devices).toEqual([dev]);
  });

  it('refuses a KEM key or signature of the wrong size or encoding, or one without the other', async () => {
    const { a } = await people();
    const kk = fakeKemKey();
    const ks = fakeKemSignature();
    for (const [badKey, badSig] of [
      [Buffer.alloc(KEM_KEY_BYTES - 1).toString('base64'), ks],
      [Buffer.alloc(KEM_KEY_BYTES + 1).toString('base64'), ks],
      [kk, Buffer.alloc(KEM_SIGNATURE_BYTES - 1).toString('base64')],
      [kk, Buffer.alloc(KEM_SIGNATURE_BYTES + 1).toString('base64')],
      [Buffer.from(kk, 'base64').toString('base64url'), ks],
      [` ${kk}x`, ks],
      [kk, null],
      [null, ks],
      ['', ''],
    ])
      expect(codeOf(await registerKem(a, badKey, badSig))).toBe('BAD_USER_INPUT');
    expect((await a.gql(MY_DEVICES)).data!.myDevices).toEqual([]);
  });

  it('a KEM key is registered only once, by anyone', async () => {
    const { a, b } = await people();
    const kk = fakeKemKey();
    expect(codeOf(await registerKem(a, kk))).toBeUndefined();
    expect(codeOf(await registerKem(b, kk))).toBe('CONFLICT');
    const old = (await register(b)).data!.registerDevice;
    expect(codeOf(await publish(b, old.id, kk))).toBe('CONFLICT');
    expect((await prisma.device.findUnique({ where: { id: old.id } }))!.kemPublicKey).toBeNull();
  });

  it('a device from before KEM keys publishes one, once; the same key again changes nothing', async () => {
    const { a, b } = await people();
    await connect(a, b);
    const partner = watch(b.cookie);
    await settle();
    const old = (await register(a)).data!.registerDevice;
    expect((await a.gql(`{ myDevices { ${FIELDS} } }`)).data!.myDevices[0]).toMatchObject({
      kemPublicKey: null,
      kemSignature: null,
    });
    const [kk, ks] = [fakeKemKey(), fakeKemSignature()];
    const first = await publish(a, old.id, kk, ks);
    expect(first.errors).toBeUndefined();
    expect(first.data!.publishKemKey).toMatchObject({
      id: old.id,
      kemPublicKey: kk,
      kemSignature: ks,
    });
    // Retried (a publish cut short): the same key is a no-op, even with a fresh signature.
    const again = await publish(a, old.id, kk);
    expect(again.data!.publishKemKey).toEqual(first.data!.publishKemKey);
    // Another key is refused, and the first stays.
    expect(codeOf(await publish(a, old.id))).toBe('CONFLICT');
    expect((await a.gql(`{ myDevices { ${FIELDS} } }`)).data!.myDevices).toEqual([
      first.data!.publishKemKey,
    ]);
    await until(() => types({ events: partner }, 'DeviceUpdated').length > 0);
    await settle();
    expect(types({ events: partner }, 'DeviceUpdated')).toEqual([
      { __typename: 'DeviceUpdated', device: first.data!.publishKemKey },
    ]);
  });

  it('fails: replacing the KEM key a device registered with', async () => {
    const { a } = await people();
    const dev = (await registerKem(a)).data!.registerDevice;
    expect(codeOf(await publish(a, dev.id))).toBe('CONFLICT');
    expect((await a.gql(`{ myDevices { ${FIELDS} } }`)).data!.myDevices).toEqual([dev]);
  });

  it('fails: publishing for someone else’s device, another session’s, or a retired one', async () => {
    const { a, b, eve } = await people();
    await connect(a, b);
    const old = (await register(a)).data!.registerDevice;
    // Another account.
    expect(codeOf(await publish(eve, old.id))).toBe('NOT_FOUND');
    // The same account, signed in on another browser.
    const other = new Client(app);
    await signIn(other, 'alice');
    expect(codeOf(await publish(other, old.id))).toBe('NOT_FOUND');
    // No session at all.
    expect(codeOf(await publish(new Client(app), old.id))).toBe('UNAUTHENTICATED');
    // The device this session had before its current one.
    await register(a);
    expect(codeOf(await publish(a, old.id))).toBe('NOT_FOUND');
    expect(codeOf(await publish(a, 'not-a-device'))).toBe('NOT_FOUND');
    expect((await prisma.device.findUnique({ where: { id: old.id } }))!.kemPublicKey).toBeNull();
  });

  it('two publishes at once with different keys: exactly one is kept, the other refused', async () => {
    const { a } = await people();
    const old = (await register(a)).data!.registerDevice;
    const results = await Promise.all(Array.from({ length: 6 }, () => publish(a, old.id)));
    const kept = results.filter((r) => r.errors === undefined);
    expect(kept).toHaveLength(1);
    expect(results.filter((r) => codeOf(r) === 'CONFLICT')).toHaveLength(5);
    const row = await prisma.device.findUnique({ where: { id: old.id } });
    expect(Buffer.from(row!.kemPublicKey!).toString('base64')).toBe(
      kept[0]!.data!.publishKemKey.kemPublicKey,
    );
  });

  it('registering one tells the people who can see it, with the KEM key', async () => {
    const { a, b } = await people();
    await connect(a, b);
    const partner = watch(b.cookie);
    await settle();
    const dev = (await registerKem(a)).data!.registerDevice;
    await until(() => types({ events: partner }, 'DeviceAdded').length > 0);
    expect(types({ events: partner }, 'DeviceAdded')[0]).toEqual({
      __typename: 'DeviceAdded',
      device: dev,
    });
  });
});
