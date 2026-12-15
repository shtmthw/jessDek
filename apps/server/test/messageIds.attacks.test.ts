import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  Client,
  connect,
  ensureDevice,
  fakeSealed,
  fakeSignature,
  groupWith,
  makeEpoch,
  newApp,
  newMessageId,
  photoFile,
  resetDb,
  sentOk,
  settle,
  signIn,
  signUp,
  type GqlResult,
  type SendOptions,
  types,
  until,
  videoFile,
} from './helpers.js';

/**
 * Message ids come from the browser, so the server can't trust them. Sending the same message again
 * under its id must store it once; every other use of a taken id, or an id of another shape, must be
 * refused, and the refusal must not tell whose message has it.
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

const START = `mutation($u: String!) { startDirect(username: $u) { id } }`;

/** A photo as the browser sends it: the same sealed bytes every time this one is sent again. */
const photo = photoFile({ sealed: fakeSealed() });
const video = videoFile({ sealed: fakeSealed() });

/**
 * Every part of a message a retry must repeat exactly: the id, the sealed bytes and the signature.
 * Sent again with the same `Options`, it's "the same message".
 */
const message = (o: SendOptions = {}): SendOptions => ({
  id: newMessageId(),
  sealedBody: fakeSealed(),
  signature: fakeSignature(),
  ...o,
});

const code = (r: GqlResult) => r.errors?.[0]?.extensions?.code;
const sentBy = (r: GqlResult) => {
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return sentOk(r);
};
const REFUSED = [{ message: 'This message id is already in use', code: 'CONFLICT' }];
const errorsOf = (r: GqlResult) =>
  r.errors?.map((e) => ({ message: e.message, code: e.extensions?.code }));

/** Alice and Bob chat; Carol and Dave chat; none of them shares a chat with the other pair. */
async function twoChats() {
  const [a, b, c, d] = [new Client(app), new Client(app), new Client(app), new Client(app)];
  await signUp(a, 'alice');
  await signUp(b, 'bob');
  await signUp(c, 'carol');
  await signUp(d, 'dave');
  return { a, b, c, d, ab: (await connect(a, b)).id, cd: (await connect(c, d)).id };
}

/** The same base64 with one byte changed. */
const flipped = (b64: string) => {
  const bytes = Buffer.from(b64, 'base64');
  bytes[bytes.length - 1]! ^= 1;
  return bytes.toString('base64');
};

/** Everything `client` hears over its live connection. */
async function listen(client: Client) {
  const events: any[] = [];
  let connected = false;
  const ws = createClient({
    url: `ws://127.0.0.1:${port}/graphql`,
    webSocketImpl: class extends WebSocket {
      constructor(url: string, protocols: string) {
        super(url, protocols, { headers: { cookie: client.cookie } });
      }
    },
    on: { connected: () => (connected = true) },
    lazy: false,
  });
  sockets.push(ws);
  ws.subscribe(
    { query: `subscription { events { __typename ... on MessageAdded { message { id } } } }` },
    {
      next: (m) => events.push((m.data as any).events),
      error: () => undefined,
      complete: () => undefined,
    },
  );
  await until(() => connected);
  await settle(200);
  return { events };
}

describe('attack: a malformed message id', () => {
  it('control: an id the browser makes is stored as it is', async () => {
    const { a, ab } = await twoChats();
    const id = newMessageId();
    expect(id).toHaveLength(24);
    expect(sentBy(await a.send(ab, { id })).id).toBe(id);
    expect(await prisma.message.findUnique({ where: { id } })).toMatchObject({
      conversationId: ab,
    });
  });

  it('fails: anything but m_ and 16 bytes in base64url', async () => {
    const { a, ab } = await twoChats();
    const before = await prisma.message.count();
    const good = 'm_AAAAAAAAAAAAAAAAAAAAAA';
    const bad = [
      '',
      'm_',
      good.slice(0, -1), // too short
      `${good}A`, // too long
      good.slice(2), // no prefix
      `M${good.slice(1)}`,
      'cmxnpuxfg0009qhopq1c1d9ae', // the server's own kind of id
      'm_AAAAAAAAAAAAAAAAAAAA+A', // base64, not base64url
      'm_AAAAAAAAAAAAAAAAAAAA/A',
      'm_AAAAAAAAAAAAAAAAAAAA==',
      'm_AAAAAAAAAAAAAAAAAAAAAB', // a second spelling of the same 16 bytes
      ` ${good}`,
      `${good}\n`,
      'm_AAAAAAAAAAAAAAAAAAAAéA',
    ];
    for (const id of bad) {
      const res = await a.send(ab, { id });
      expect(code(res), JSON.stringify(id)).toBe('BAD_USER_INPUT');
      expect(res.errors![0]!.extensions!.field).toBe('id');
    }
    const none = `mutation($c: ID!, $b: String!, $s: String!) { sendMessage(conversationId: $c, epoch: 1, sealedBody: $b, signature: $s) { id } }`;
    expect(
      (await a.gql(none, { c: ab, b: fakeSealed(), s: fakeSignature() })).errors,
    ).toBeDefined();
    expect(await prisma.message.count()).toBe(before);
    expect(sentBy(await a.send(ab, { id: good })).id).toBe(good); // control
  });
});

describe('sending the same message again', () => {
  it('returns the stored message, and stores, counts and announces nothing more', async () => {
    const { a, b, ab } = await twoChats();
    const bob = await listen(b);
    const original = sentBy(await b.send(ab));
    const vars = message({ attachments: [photo], replyToId: original.id });
    const first = sentBy(await a.send(ab, vars));
    await until(() => types(bob, 'MessageAdded').length === 2);
    const chat = await prisma.conversation.findUnique({ where: { id: ab } });

    // As often as it's asked: the same stored message, byte for byte.
    for (let i = 0; i < 3; i++) expect(sentBy(await a.send(ab, vars))).toEqual(first);
    await settle();
    expect(types(bob, 'MessageAdded')).toHaveLength(2);
    expect(await prisma.message.count({ where: { id: vars.id } })).toBe(1);
    expect(await prisma.attachment.count({ where: { messageId: vars.id } })).toBe(1);
    expect(await prisma.conversation.findUnique({ where: { id: ab } })).toEqual(chat);
  });

  it('a double send at the same moment stores one message', async () => {
    const { a, b, ab } = await twoChats();
    const bob = await listen(b);
    for (let round = 0; round < 5; round++) {
      const vars = message({ attachments: [photo] });
      const sends = await Promise.all(Array.from({ length: 4 }, () => a.send(ab, vars)));
      const [first, ...others] = sends.map(sentBy);
      for (const other of others) expect(other).toEqual(first);
      expect(await prisma.message.count({ where: { id: vars.id } })).toBe(1);
    }
    await settle();
    expect(types(bob, 'MessageAdded')).toHaveLength(5);
  });

  it('works for a message request, which allows only one message', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    await signUp(a, 'alice');
    await signUp(b, 'bob');
    const c = (await a.gql(START, { u: 'bob' })).data!.startDirect.id as string;
    const vars = message();
    const sends = await Promise.all(Array.from({ length: 4 }, () => a.send(c, vars)));
    sends.push(await a.send(c, vars)); // and a late retry
    for (const r of sends) expect(sentBy(r).id).toBe(vars.id);
    expect(await prisma.message.count({ where: { conversationId: c } })).toBe(1);
    // Still one message: a new id doesn't get a second one in.
    expect(code(await a.send(c))).toBe('FORBIDDEN');
  });
});

describe('attack: reuse a message id', () => {
  it('fails: for a message with anything different in it', async () => {
    const { a, b, ab } = await twoChats();
    const original = sentBy(await b.send(ab));
    // Alice's key 2 for this chat is sealed to a second browser of hers too (key 1 only to this one).
    const phone = new Client(app);
    await signIn(phone, 'alice');
    expect(await makeEpoch(a, ab, 2, [await ensureDevice(phone)])).toBe(2);
    const vars = message({ attachments: [photo, video], replyToId: original.id, epoch: 2 });
    const first = sentBy(await a.send(ab, vars));
    expect(first.epoch).toBe(2);

    const changes: Record<string, [Client, SendOptions]> = {
      'sealed body': [a, { sealedBody: fakeSealed() }],
      'a body one byte different': [a, { sealedBody: flipped(vars.sealedBody!) }],
      signature: [a, { signature: fakeSignature() }],
      'a signature one byte different': [a, { signature: flipped(vars.signature!) }],
      epoch: [a, { epoch: 1 }],
      'device (another browser of the same person)': [phone, {}],
      'no reply': [a, { replyToId: null }],
      'another reply': [a, { replyToId: first.id }],
      'no files': [a, { attachments: [] }],
      'one file less': [a, { attachments: [photo] }],
      'another photo': [a, { attachments: [photoFile({ sealed: fakeSealed() }), video] }],
      'the photo’s sealed bytes': [
        a,
        { attachments: [{ ...photo, sealed: flipped(photo.sealed!) }, video] },
      ],
      'the photo’s size': [a, { attachments: [{ ...photo, size: 1001 }, video] }],
      'the photo as a video': [
        a,
        { attachments: [{ ...photo, kind: 'VIDEO', posterSize: 400 }, video] },
      ],
      'the video’s poster size': [a, { attachments: [photo, { ...video, posterSize: 401 }] }],
      'the files in another order': [a, { attachments: [video, photo] }],
      'one file more': [a, { attachments: [photo, video, photo] }],
    };
    for (const [what, [who, change]] of Object.entries(changes))
      expect(errorsOf(await who.send(ab, { ...vars, ...change })), what).toEqual(REFUSED);
    expect(sentBy(await a.send(ab, vars))).toEqual(first); // control: and it wasn't changed
  });

  it('fails: for a different message at the same moment', async () => {
    const { a, ab } = await twoChats();
    for (let round = 0; round < 5; round++) {
      const id = newMessageId();
      const sends = await Promise.all(
        [fakeSealed(), fakeSealed()].map((sealedBody) => a.send(ab, { id, sealedBody })),
      );
      expect(sends.filter((r) => !r.errors)).toHaveLength(1);
      expect(errorsOf(sends.find((r) => r.errors)!)).toEqual(REFUSED);
    }
  });

  it('fails: an id from another chat, and the answer doesn’t say where it is or whose', async () => {
    const { a, b, c, ab, cd } = await twoChats();
    const vars = message();
    sentBy(await c.send(cd, vars));
    // Someone who can't see that chat, even guessing the very same bytes.
    for (const sealedBody of [vars.sealedBody, fakeSealed()])
      expect(errorsOf(await a.send(ab, { ...vars, sealedBody }))).toEqual(REFUSED);
    // In a chat they're both in: the other person's id, with the same bytes.
    const mine = message();
    sentBy(await a.send(ab, mine));
    expect(errorsOf(await b.send(ab, mine))).toEqual(REFUSED);
    // The sender's own id, in another of their chats.
    const group = await groupWith(a, 'Trip', [b]);
    expect(errorsOf(await a.send(group.id, mine))).toEqual(REFUSED);
    expect(await prisma.message.count({ where: { conversationId: group.id } })).toBe(0);
  });

  it('fails: reading a message back by its id after leaving the chat, or without being in it', async () => {
    const { a, b, c, cd } = await twoChats();
    const group = await groupWith(a, 'Trip', [b]);
    const vars = message();
    sentBy(await b.send(group.id, vars));
    await b.gql(`mutation($c: ID!) { leaveGroup(conversationId: $c) }`, { c: group.id });
    expect(code(await b.send(group.id, vars))).toBe('NOT_FOUND');
    const theirs = message();
    sentBy(await c.send(cd, theirs));
    expect(code(await a.send(cd, theirs))).toBe('NOT_FOUND');
  });
});
