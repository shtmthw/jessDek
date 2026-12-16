import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  ENVELOPES_PER_CALL,
  ENVELOPES_PER_USER,
  envelopeLimiter,
  EPOCHS_PER_CHAT,
  MAX_ANNOUNCEMENT_BYTES,
} from '../src/services/epochs.js';
import {
  Client,
  ensureDevice,
  fakeDeviceKey,
  fakeKemKey,
  fakeKemSignature,
  groupWith,
  newApp,
  resetDb,
  signIn,
  signUp,
  type GqlResult,
} from './helpers.js';

/**
 * Epoch keys (CRYPTO.md §3, message encryption step 3), attacked through the real server. The
 * server can't read an epoch or check its signature (the browsers do, epochKeys.attacks.test.ts in
 * the web app), so what it must hold is the routing: who may make an epoch for whom, with which
 * number, sealed to which devices, and who may read it.
 */

let app: FastifyInstance;
beforeAll(async () => {
  app = await newApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});
beforeEach(resetDb);

const b64 = (n: number) => randomBytes(n).toString('base64');
const envelope = () => b64(1725);
const signature = () => b64(4627);
const announcement = () => b64(300);

const REGISTER = `mutation($k: String!, $kk: String, $ks: String) {
  registerDevice(publicKey: $k, kemPublicKey: $kk, kemSignature: $ks) { id }
}`;
const CREATE = `mutation($c: ID!, $n: Int!, $a: String!, $s: String!, $r: [ID!]!) {
  createKeyEpoch(conversationId: $c, number: $n, announcement: $a, signature: $s, recipientDeviceIds: $r) {
    id userId number creatorDeviceId ready envelope
  }
}`;
const ADD = `mutation($e: ID!, $l: [KeyEnvelopeInput!]!) {
  addKeyEnvelopes(epochId: $e, envelopes: $l) { id ready envelope }
}`;
const GET = `query($c: ID!, $u: ID!, $n: Int!) {
  keyEpoch(conversationId: $c, userId: $u, number: $n) {
    id userId number creatorDeviceId announcement signature envelope ready
  }
}`;
const MINE = `query($c: ID!) { myKeyEpoch(conversationId: $c) { next latest { id number ready envelope } } }`;

/**
 * A device with a KEM key for the signed-in client: its session's own (a session has one, and
 * `connect` sends under it). Without a KEM key, a device of its own.
 */
async function device(c: Client, kem = true): Promise<string> {
  if (kem) return ensureDevice(c);
  const res = await c.gql(REGISTER, {
    k: fakeDeviceKey(),
    ...(kem ? { kk: fakeKemKey(), ks: fakeKemSignature() } : {}),
  });
  if (res.errors) throw new Error(res.errors[0]!.message);
  return res.data!.registerDevice.id as string;
}

const code = (res: GqlResult) => res.errors?.[0]?.extensions?.code;

interface Person {
  client: Client;
  id: string;
  deviceId: string;
}
async function person(name: string): Promise<Person> {
  const client = new Client(app);
  const { id } = await signUp(client, name);
  return { client, id, deviceId: await device(client) };
}
/** Another browser of the same person. */
async function secondBrowser(p: Person, name: string): Promise<Person> {
  const client = new Client(app);
  await signIn(client, name);
  return { client, id: p.id, deviceId: await device(client) };
}

/**
 * A chat nobody has sent anything in, so nobody has a key for it yet (`connect` sends the request,
 * which makes the sender's first key).
 */
const quiet = (alice: Person, bob: Person) => groupWith(alice.client, 'Quiet', [bob.client]);

async function made(p: Person, c: string, n: number, recipients: string[]) {
  const res = await p.client.gql(CREATE, {
    c,
    n,
    a: announcement(),
    s: signature(),
    r: recipients,
  });
  if (res.errors) throw new Error(res.errors[0]!.message);
  return res.data!.createKeyEpoch as { id: string; creatorDeviceId: string; ready: boolean };
}

describe('making an epoch', () => {
  it('works for a member: stamped with the session’s device, ready once every envelope is in', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    expect(epoch.creatorDeviceId).toBe(alice.deviceId);
    expect(epoch.ready).toBe(false);

    const first = await alice.client.gql(ADD, {
      e: epoch.id,
      l: [{ deviceId: alice.deviceId, envelope: envelope() }],
    });
    expect(first.data!.addKeyEnvelopes.ready).toBe(false);
    const bobs = envelope();
    const second = await alice.client.gql(ADD, {
      e: epoch.id,
      l: [{ deviceId: bob.deviceId, envelope: bobs }],
    });
    expect(second.data!.addKeyEnvelopes.ready).toBe(true);

    // Each device gets only its own envelope.
    const read = await bob.client.gql(GET, { c: chat.id, u: alice.id, n: 1 });
    expect(read.data!.keyEpoch.envelope).toBe(bobs);
    expect(read.data!.keyEpoch.creatorDeviceId).toBe(alice.deviceId);
  });

  it('refuses a session without a device', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const bare = new Client(app);
    await signIn(bare, 'alice');
    const res = await bare.gql(CREATE, {
      c: chat.id,
      n: 1,
      a: announcement(),
      s: signature(),
      r: [alice.deviceId],
    });
    expect(code(res)).toBe('FORBIDDEN');
  });

  it('refuses someone who isn’t in the chat, without saying it exists', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const mallory = await person('mallory');
    const chat = await quiet(alice, bob);
    const res = await mallory.client.gql(CREATE, {
      c: chat.id,
      n: 1,
      a: announcement(),
      s: signature(),
      r: [mallory.deviceId],
    });
    expect(code(res)).toBe('NOT_FOUND');
  });

  it('refuses any number but the next, and of two at once, only one wins', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const skip = await alice.client.gql(CREATE, {
      c: chat.id,
      n: 2,
      a: announcement(),
      s: signature(),
      r: [alice.deviceId],
    });
    expect(code(skip)).toBe('CONFLICT');

    // Two of Alice's browsers make epoch 1 at the same moment.
    const laptop = await secondBrowser(alice, 'alice');
    const both = await Promise.all(
      [alice, laptop].map((p) =>
        p.client.gql(CREATE, {
          c: chat.id,
          n: 1,
          a: announcement(),
          s: signature(),
          r: [alice.deviceId, laptop.deviceId, bob.deviceId],
        }),
      ),
    );
    expect(both.filter((r) => !r.errors)).toHaveLength(1);
    const loser = both.find((r) => r.errors)!;
    expect(code(loser)).toBe('CONFLICT');
    expect(loser.errors![0]!.extensions).toMatchObject({ next: 2 });
    expect(await prisma.keyEpoch.count()).toBe(1);
  });

  it('numbers each member’s key on its own', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    await made(bob, chat.id, 1, [alice.deviceId, bob.deviceId]);
    await made(alice, chat.id, 2, [alice.deviceId, bob.deviceId]);
  });

  it('refuses recipients that aren’t active devices, with KEM keys, of people in the chat', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const mallory = await person('mallory');
    const chat = await quiet(alice, bob);
    const oldBrowser = new Client(app);
    await signIn(oldBrowser, 'bob');
    const oldId = await device(oldBrowser, false);
    const gone = await secondBrowser(bob, 'bob');
    await gone.client.gql(`mutation($id: ID!) { removeDevice(id: $id) }`, { id: gone.deviceId });
    // Removed directly in the database: its session is still live, so only `removedAt` excludes it.
    const removedLive = await secondBrowser(bob, 'bob');
    await prisma.device.update({
      where: { id: removedLive.deviceId },
      data: { removedAt: new Date() },
    });

    for (const r of [
      [alice.deviceId, mallory.deviceId], // not in the chat
      [alice.deviceId, oldId], // no KEM key
      [alice.deviceId, gone.deviceId], // removed
      [alice.deviceId, removedLive.deviceId], // removed, session still live
      [alice.deviceId, 'made-up'],
      [alice.deviceId, alice.deviceId], // twice
      [],
    ]) {
      const res = await alice.client.gql(CREATE, {
        c: chat.id,
        n: 1,
        a: announcement(),
        s: signature(),
        r,
      });
      expect(code(res), JSON.stringify(r)).toBe('BAD_USER_INPUT');
    }
    expect(await prisma.keyEpoch.count()).toBe(0);
  });

  it('refuses a signature, announcement or envelope of the wrong size or spelling', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const base = { c: chat.id, n: 1, r: [alice.deviceId, bob.deviceId] };
    for (const bad of [
      { a: announcement(), s: b64(4626) },
      { a: announcement(), s: b64(4628) },
      { a: announcement(), s: signature().replace(/=*$/, '') + '\n' },
      { a: b64(MAX_ANNOUNCEMENT_BYTES + 1), s: signature() },
      { a: '', s: signature() },
    ]) {
      const res = await alice.client.gql(CREATE, { ...base, ...bad });
      expect(code(res)).toBe('BAD_USER_INPUT');
    }
    const epoch = await made(alice, chat.id, 1, base.r);
    for (const e of [b64(1724), b64(1726), 'not base64!']) {
      const res = await alice.client.gql(ADD, {
        e: epoch.id,
        l: [{ deviceId: bob.deviceId, envelope: e }],
      });
      expect(code(res)).toBe('BAD_USER_INPUT');
    }
  });
});

describe('envelopes', () => {
  it('only the device that made the epoch adds them, and only for devices it listed', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const laptop = await secondBrowser(alice, 'alice');
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);

    // Alice's other browser, and Bob, can't add to it.
    for (const other of [laptop, bob]) {
      const res = await other.client.gql(ADD, {
        e: epoch.id,
        l: [{ deviceId: bob.deviceId, envelope: envelope() }],
      });
      expect(code(res)).toBe('NOT_FOUND');
    }
    // A device that isn't listed (Alice's laptop) gets none.
    const unlisted = await alice.client.gql(ADD, {
      e: epoch.id,
      l: [{ deviceId: laptop.deviceId, envelope: envelope() }],
    });
    expect(code(unlisted)).toBe('BAD_USER_INPUT');
    const twice = await alice.client.gql(ADD, {
      e: epoch.id,
      l: [
        { deviceId: bob.deviceId, envelope: envelope() },
        { deviceId: bob.deviceId, envelope: envelope() },
      ],
    });
    expect(code(twice)).toBe('BAD_USER_INPUT');
    expect(await prisma.keyEnvelope.count()).toBe(0);
  });

  it('a device’s envelope is set once: the same one again is fine, another is refused', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    const bobs = envelope();
    const add = (env: string) =>
      alice.client.gql(ADD, { e: epoch.id, l: [{ deviceId: bob.deviceId, envelope: env }] });
    expect((await add(bobs)).errors).toBeUndefined();
    expect((await add(bobs)).errors).toBeUndefined();
    expect(code(await add(envelope()))).toBe('CONFLICT');
    // Two different ones at once: one is stored, the other refused.
    const fresh = await made(alice, chat.id, 2, [alice.deviceId, bob.deviceId]);
    const sent = [envelope(), envelope()];
    const race = await Promise.all(
      sent.map((env) =>
        alice.client.gql(ADD, { e: fresh.id, l: [{ deviceId: bob.deviceId, envelope: env }] }),
      ),
    );
    expect(race.filter((r) => code(r) === 'CONFLICT')).toHaveLength(1);
    const stored = await prisma.keyEnvelope.findUniqueOrThrow({
      where: { epochId_deviceId: { epochId: fresh.id, deviceId: bob.deviceId } },
    });
    expect(Buffer.from(stored.envelope).toString('base64')).toBe(
      sent[race.findIndex((r) => !r.errors)],
    );
  });

  it('takes at most a batch per call', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    const res = await alice.client.gql(ADD, {
      e: epoch.id,
      l: Array.from({ length: ENVELOPES_PER_CALL + 1 }, () => ({
        deviceId: bob.deviceId,
        envelope: envelope(),
      })),
    });
    expect(code(res)).toBe('BAD_USER_INPUT');
  });
});

describe('reading epochs', () => {
  it('members only: someone who left, was removed, or was never in, gets nothing', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const carol = await person('carol');
    const dave = await person('dave');
    const mallory = await person('mallory');
    const group = await groupWith(alice.client, 'g', [bob.client, carol.client, dave.client]);
    const them = [alice, bob, carol, dave];
    const epoch = await made(
      alice,
      group.id,
      1,
      them.map((p) => p.deviceId),
    );
    await alice.client.gql(ADD, {
      e: epoch.id,
      l: them.map((p) => ({ deviceId: p.deviceId, envelope: envelope() })),
    });
    await carol.client.gql(`mutation($c: ID!) { leaveGroup(conversationId: $c) }`, {
      c: group.id,
    });
    const removed = await alice.client.gql(
      `mutation($c: ID!, $u: ID!) { removeMember(conversationId: $c, userId: $u) { id } }`,
      { c: group.id, u: dave.id },
    );
    expect(removed.errors).toBeUndefined();
    for (const p of [carol, dave, mallory]) {
      const res = await p.client.gql(GET, { c: group.id, u: alice.id, n: 1 });
      expect(code(res)).toBe('NOT_FOUND');
      expect(code(await p.client.gql(MINE, { c: group.id }))).toBe('NOT_FOUND');
    }
    const bobs = await bob.client.gql(GET, { c: group.id, u: alice.id, n: 1 });
    expect(bobs.data!.keyEpoch.ready).toBe(true);
  });

  it('a device that isn’t a recipient sees the announcement but no envelope', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    await alice.client.gql(ADD, {
      e: epoch.id,
      l: [alice, bob].map((p) => ({ deviceId: p.deviceId, envelope: envelope() })),
    });
    const later = await secondBrowser(bob, 'bob');
    const res = await later.client.gql(GET, { c: chat.id, u: alice.id, n: 1 });
    expect(res.data!.keyEpoch.envelope).toBeNull();
  });

  it('a removed device, or one whose session ended, gets no envelope, even for an epoch sealed to it', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    const epoch = await made(alice, chat.id, 1, [alice.deviceId, bob.deviceId]);
    await alice.client.gql(ADD, {
      e: epoch.id,
      l: [alice, bob].map((p) => ({ deviceId: p.deviceId, envelope: envelope() })),
    });
    const mine = () => bob.client.gql(GET, { c: chat.id, u: alice.id, n: 1 });
    expect((await mine()).data!.keyEpoch.envelope).not.toBeNull(); // control
    await prisma.device.update({ where: { id: bob.deviceId }, data: { removedAt: new Date() } });
    expect((await mine()).data!.keyEpoch.envelope).toBeNull();
    await prisma.device.update({ where: { id: bob.deviceId }, data: { removedAt: null } });
    expect((await mine()).data!.keyEpoch.envelope).not.toBeNull();
    const session = await prisma.device.findUniqueOrThrow({ where: { id: bob.deviceId } });
    await prisma.session.update({
      where: { id: session.sessionId! },
      data: { revokedAt: new Date() },
    });
    const ended = await mine();
    expect(ended.data?.keyEpoch?.envelope ?? null).toBeNull();
  });

  it('myKeyEpoch gives who is in the chat now, and how many messages went under the latest key', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const carol = await person('carol');
    const group = await groupWith(alice.client, 'g', [bob.client, carol.client]);
    const one = await made(alice, group.id, 1, [alice.deviceId]);
    await alice.client.gql(ADD, {
      e: one.id,
      l: [{ deviceId: alice.deviceId, envelope: envelope() }],
    });
    const MORE = `query($c: ID!) { myKeyEpoch(conversationId: $c) { sent members latest { number } } }`;
    const look = async () => (await alice.client.gql(MORE, { c: group.id })).data!.myKeyEpoch;
    expect((await look()).members.sort()).toEqual([alice.id, bob.id, carol.id].sort());
    expect((await look()).sent).toBe(0);
    for (let i = 0; i < 3; i++)
      expect(code(await alice.client.send(group.id, { epoch: 1 }))).toBeUndefined();
    expect((await look()).sent).toBe(3);
    await carol.client.gql(`mutation($c: ID!) { leaveGroup(conversationId: $c) }`, { c: group.id });
    expect((await look()).members.sort()).toEqual([alice.id, bob.id].sort());
    // A new key starts its own count.
    const two = await made(alice, group.id, 2, [alice.deviceId]);
    await alice.client.gql(ADD, {
      e: two.id,
      l: [{ deviceId: alice.deviceId, envelope: envelope() }],
    });
    expect(await look()).toMatchObject({ sent: 0, latest: { number: 2 } });
  });

  it('myKeyEpoch lists each member’s devices that could be recipients now, ids only', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const bobLaptop = await secondBrowser(bob, 'bob');
    const chat = await quiet(alice, bob);
    const bobOld = new Client(app); // a third browser, from before KEM keys: never a recipient
    await signIn(bobOld, 'bob');
    await device(bobOld, false);
    const DEVICES = `query($c: ID!) { myKeyEpoch(conversationId: $c) { devices { userId deviceIds } } }`;
    const look = async () => {
      const { devices } = (await alice.client.gql(DEVICES, { c: chat.id })).data!.myKeyEpoch;
      return Object.fromEntries(
        (devices as { userId: string; deviceIds: string[] }[]).map((d) => [
          d.userId,
          [...d.deviceIds].sort(),
        ]),
      );
    };
    expect(await look()).toEqual({
      [alice.id]: [alice.deviceId],
      [bob.id]: [bob.deviceId, bobLaptop.deviceId].sort(),
    });
    await prisma.device.update({
      where: { id: bobLaptop.deviceId },
      data: { removedAt: new Date() },
    });
    expect(await look()).toEqual({ [alice.id]: [alice.deviceId], [bob.id]: [bob.deviceId] });
    const session = await prisma.device.findUniqueOrThrow({ where: { id: bob.deviceId } });
    await prisma.session.update({
      where: { id: session.sessionId! },
      data: { revokedAt: new Date() },
    });
    expect(await look()).toEqual({ [alice.id]: [alice.deviceId], [bob.id]: [] });
  });

  it('myKeyEpoch gives the latest ready epoch, and the next number', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    expect((await alice.client.gql(MINE, { c: chat.id })).data!.myKeyEpoch).toEqual({
      next: 1,
      latest: null,
    });
    const one = await made(alice, chat.id, 1, [alice.deviceId]);
    await alice.client.gql(ADD, {
      e: one.id,
      l: [{ deviceId: alice.deviceId, envelope: envelope() }],
    });
    await made(alice, chat.id, 2, [alice.deviceId, bob.deviceId]); // not ready
    const mine = (await alice.client.gql(MINE, { c: chat.id })).data!.myKeyEpoch;
    expect(mine.next).toBe(3);
    expect(mine.latest).toMatchObject({ number: 1, ready: true });
    expect(mine.latest.envelope).not.toBeNull();
  });
});

describe('how fast epochs may be made (honest rotation never hits it)', () => {
  it('two of Alice’s devices trading epochs in one chat: 60 in 10 minutes, then a pause there only', async () => {
    const alice = await person('alice');
    const laptop = await secondBrowser(alice, 'alice');
    const bob = await person('bob');
    const chat = await quiet(alice, bob);
    for (let n = 1; n <= EPOCHS_PER_CHAT; n++)
      await made(n % 2 ? alice : laptop, chat.id, n, [alice.deviceId, laptop.deviceId]);
    const next = await alice.client.gql(CREATE, {
      c: chat.id,
      n: EPOCHS_PER_CHAT + 1,
      a: announcement(),
      s: signature(),
      r: [alice.deviceId],
    });
    expect(code(next)).toBe('RATE_LIMITED');
    // Another chat isn't held up by this one.
    const other = await quiet(alice, await person('carol'));
    await made(alice, other.id, 1, [alice.deviceId]);
  });

  it('across chats, the budget is envelopes: small chats rotate freely, big epochs use it up', async () => {
    const alice = await person('alice');
    const bob = await person('bob');
    const bobLaptop = await secondBrowser(bob, 'bob');
    const chat = await quiet(alice, bob);
    const create = (n: number, r: string[]) =>
      alice.client.gql(CREATE, { c: chat.id, n, a: announcement(), s: signature(), r });
    envelopeLimiter.hit(alice.id, ENVELOPES_PER_USER - 2); // two envelopes' worth left
    const three = await create(1, [alice.deviceId, bob.deviceId, bobLaptop.deviceId]);
    expect(code(three)).toBe('RATE_LIMITED');
    expect(code(await create(1, [alice.deviceId, bob.deviceId]))).toBeUndefined();
    expect(code(await create(2, [alice.deviceId]))).toBe('RATE_LIMITED');
  });
});
