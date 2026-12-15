import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  Client,
  connect,
  groupWith,
  newApp,
  newMessageId,
  resetDb,
  settle,
  signUp,
  type GqlResult,
  types,
  until,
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

const SEND = `mutation($id: ID!, $c: ID!, $b: String!, $a: [AttachmentInput!], $r: ID) {
  sendMessage(id: $id, conversationId: $c, body: $b, attachments: $a, replyToId: $r) { id body createdAt attachments { id digest } replyTo { id } }
}`;
const START = `mutation($u: String!) { startDirect(username: $u) { id } }`;

const photo = {
  kind: 'IMAGE',
  mimeType: 'image/jpeg',
  name: 'a.jpg',
  size: 1000,
  width: 10,
  height: 10,
  digest: 'a'.repeat(96),
};

const code = (r: GqlResult) => r.errors?.[0]?.extensions?.code;
const sentBy = (r: GqlResult) => {
  expect(r.errors, JSON.stringify(r.errors)).toBeUndefined();
  return r.data!.sendMessage as { id: string; body: string; createdAt: string };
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
    expect(sentBy(await a.gql(SEND, { id, c: ab, b: 'hello' })).id).toBe(id);
    expect(await prisma.message.findUnique({ where: { id } })).toMatchObject({ body: 'hello' });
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
      const res = await a.gql(SEND, { id, c: ab, b: 'hello' });
      expect(code(res), JSON.stringify(id)).toBe('BAD_USER_INPUT');
      expect(res.errors![0]!.extensions!.field).toBe('id');
    }
    const none = `mutation($c: ID!) { sendMessage(conversationId: $c, body: "hi") { id } }`;
    expect((await a.gql(none, { c: ab })).errors).toBeDefined();
    expect(await prisma.message.count()).toBe(before);
    expect(sentBy(await a.gql(SEND, { id: good, c: ab, b: 'hello' })).id).toBe(good); // control
  });
});

describe('sending the same message again', () => {
  it('returns the stored message, and stores, counts and announces nothing more', async () => {
    const { a, b, ab } = await twoChats();
    const bob = await listen(b);
    const original = sentBy(await b.gql(SEND, { id: newMessageId(), c: ab, b: 'one?' }));
    const vars = { id: newMessageId(), c: ab, b: 'two', a: [photo], r: original.id };
    const first = sentBy(await a.gql(SEND, vars));
    await until(() => types(bob, 'MessageAdded').length === 2);
    const chat = await prisma.conversation.findUnique({ where: { id: ab } });

    // Spaces round the text are trimmed before it's stored, so they don't make it another message.
    for (const body of ['two', '  two ']) {
      expect(sentBy(await a.gql(SEND, { ...vars, b: body }))).toEqual(first);
    }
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
      const vars = { id: newMessageId(), c: ab, b: `round ${round}`, a: [photo] };
      const sends = await Promise.all(Array.from({ length: 4 }, () => a.gql(SEND, vars)));
      const [first, ...others] = sends.map(sentBy);
      for (const other of others) expect(other).toEqual(first);
      expect(await prisma.message.count({ where: { body: vars.b } })).toBe(1);
    }
    await settle();
    expect(types(bob, 'MessageAdded')).toHaveLength(5);
  });

  it('works for a message request, which allows only one message', async () => {
    const [a, b] = [new Client(app), new Client(app)];
    await signUp(a, 'alice');
    await signUp(b, 'bob');
    const c = (await a.gql(START, { u: 'bob' })).data!.startDirect.id as string;
    const vars = { id: newMessageId(), c, b: 'hi, it’s Alice' };
    const sends = await Promise.all(Array.from({ length: 4 }, () => a.gql(SEND, vars)));
    sends.push(await a.gql(SEND, vars)); // and a late retry
    for (const r of sends) expect(sentBy(r).id).toBe(vars.id);
    expect(await prisma.message.count({ where: { conversationId: c } })).toBe(1);
    // Still one message: a new id doesn't get a second one in.
    expect(code(await a.gql(SEND, { ...vars, id: newMessageId() }))).toBe('FORBIDDEN');
  });
});

describe('attack: reuse a message id', () => {
  it('fails: for a message with anything different in it', async () => {
    const { a, b, ab } = await twoChats();
    const original = sentBy(await b.gql(SEND, { id: newMessageId(), c: ab, b: 'one?' }));
    const vars = { id: newMessageId(), c: ab, b: 'two', a: [photo], r: original.id };
    const first = sentBy(await a.gql(SEND, vars));
    const changes = {
      text: { b: 'two!' },
      'no reply': { r: null },
      'no photo': { a: [] },
      'another photo': { a: [{ ...photo, digest: 'b'.repeat(96) }] },
      'another photo name': { a: [{ ...photo, name: 'b.jpg' }] },
      'one photo more': { a: [photo, photo] },
    };
    for (const [what, change] of Object.entries(changes))
      expect(errorsOf(await a.gql(SEND, { ...vars, ...change })), what).toEqual(REFUSED);
    expect(sentBy(await a.gql(SEND, vars))).toEqual(first); // control: and it wasn't changed
  });

  it('fails: for a different message at the same moment', async () => {
    const { a, ab } = await twoChats();
    for (let round = 0; round < 5; round++) {
      const id = newMessageId();
      const sends = await Promise.all(['x', 'y'].map((b) => a.gql(SEND, { id, c: ab, b })));
      expect(sends.filter((r) => !r.errors)).toHaveLength(1);
      expect(errorsOf(sends.find((r) => r.errors)!)).toEqual(REFUSED);
    }
  });

  it('fails: an id from another chat, and the answer doesn’t say where it is or whose', async () => {
    const { a, b, c, ab, cd } = await twoChats();
    const vars = { id: newMessageId(), c: cd, b: 'our secret' };
    sentBy(await c.gql(SEND, vars));
    // Someone who can't see that chat, even guessing the very same words.
    for (const body of ['our secret', 'other'])
      expect(errorsOf(await a.gql(SEND, { ...vars, c: ab, b: body }))).toEqual(REFUSED);
    // In a chat they're both in: the other person's id, with the same words.
    const mine = { id: newMessageId(), c: ab, b: 'same words' };
    sentBy(await a.gql(SEND, mine));
    expect(errorsOf(await b.gql(SEND, mine))).toEqual(REFUSED);
    // The sender's own id, in another of their chats.
    const group = await groupWith(a, 'Trip', [b]);
    expect(errorsOf(await a.gql(SEND, { ...mine, c: group.id }))).toEqual(REFUSED);
    expect(await prisma.message.count({ where: { conversationId: group.id } })).toBe(0);
  });

  it('fails: reading a message back by its id after leaving the chat, or without being in it', async () => {
    const { a, b, c, cd } = await twoChats();
    const group = await groupWith(a, 'Trip', [b]);
    const vars = { id: newMessageId(), c: group.id, b: 'bye' };
    sentBy(await b.gql(SEND, vars));
    await b.gql(`mutation($c: ID!) { leaveGroup(conversationId: $c) }`, { c: group.id });
    expect(code(await b.gql(SEND, vars))).toBe('NOT_FOUND');
    const theirs = { id: newMessageId(), c: cd, b: 'hi Dave' };
    sentBy(await c.gql(SEND, theirs));
    expect(code(await a.gql(SEND, theirs))).toBe('NOT_FOUND');
  });
});
