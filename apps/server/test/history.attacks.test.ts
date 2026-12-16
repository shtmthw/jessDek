import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  Client,
  connect,
  newApp,
  registerDevice,
  resetDb,
  settle,
  signIn,
  signUp,
  types,
  until,
} from './helpers.js';

/**
 * History on a new device (CRYPTO.md §3, message encryption step 11), attacked through the real
 * server. The server never holds a key: one of the asking user's own other online devices re-wraps
 * an epoch key and signs it; the server only fans the question out to the asker's own tabs and
 * passes the signed answer back. What it must hold to: only a member may ask, only the asker's own
 * other devices may answer, only for the request they were asked, and only exact shapes.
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

const HISTORY = `subscription { events {
  __typename
  ... on HistoryRequested { requestId conversationId ownerId epoch fromUserId fromPeerId fromDeviceId }
  ... on HistoryOffered { requestId conversationId ownerId epoch envelope signature fromUserId fromPeerId fromDeviceId }
} }`;

interface Peer {
  events: any[];
  request: (query: string, variables?: Record<string, unknown>) => Promise<any>;
  peerId: string;
  deviceId: string;
}

/** A live tab of `cookie`: subscribes to events (with its own device) and can send one mutation. */
function listen(cookie: string, peerId: string = randomUUID()): Peer {
  let deviceId: string | undefined;
  class CookieSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const peer: Peer = { events: [], request: () => Promise.reject(), peerId, deviceId: '' };
  const client = createClient({
    url: `ws://127.0.0.1:${port}/graphql`,
    webSocketImpl: CookieSocket,
    retryAttempts: 0,
    connectionParams: async () => {
      deviceId ??= await registerDevice(app, cookie);
      return { peerId, deviceId };
    },
  });
  sockets.push(client);
  client.subscribe(
    { query: HISTORY },
    { next: (r) => peer.events.push(r.data!.events), error: () => undefined, complete: () => undefined },
  );
  peer.request = (query, variables = {}) =>
    new Promise((resolve, reject) => {
      let result: any = {};
      client.subscribe(
        { query, variables },
        {
          next: (r) => (result = r),
          error: (e) => (Array.isArray(e) ? resolve({ errors: e }) : reject(e)),
          complete: () => resolve(result),
        },
      );
    });
  Object.defineProperty(peer, 'deviceId', { get: () => deviceId ?? '' });
  return peer;
}

async function setup() {
  const [alice, bob1, bob2] = [new Client(app), new Client(app), new Client(app)];
  await signUp(alice, 'alice');
  await signUp(bob1, 'bob');
  await signIn(bob2, 'bob'); // Bob's second browser: another session, so another device
  const dm = await connect(alice, bob1);
  return { alice, bob1, bob2, chat: dm.id };
}

const askHistory = `mutation($c: ID!, $o: ID!, $e: Int!) {
  requestHistory(conversationId: $c, ownerId: $o, epoch: $e)
}`;
const giveHistory = `mutation($i: HistoryAnswerInput!) { sendHistory(input: $i) }`;
const envelope = () => randomBytes(1725).toString('base64');
const signature = () => randomBytes(4627).toString('base64');
const code = (res: any) => res.errors?.[0]?.extensions?.code;

describe('history: who may ask, and who may answer', () => {
  it('delivers a request only to the asking user’s own other devices, and the answer only to the asker', async () => {
    const { alice, bob1, bob2, chat } = await setup();
    const peerA = listen(alice.cookie);
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();

    const asked = await peerB2.request(askHistory, { c: chat, o: (await meId(alice)), e: 1 });
    const requestId = asked.data.requestHistory as string;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);

    await until(() => types(peerB1, 'HistoryRequested').length === 1);
    expect(types(peerB2, 'HistoryRequested')).toEqual([]); // never the asker itself
    expect(types(peerA, 'HistoryRequested')).toEqual([]); // nor anyone else
    expect(types(peerB1, 'HistoryRequested')[0]).toMatchObject({
      requestId,
      conversationId: chat,
      ownerId: await meId(alice),
      epoch: 1,
      fromUserId: await meId(bob2),
      fromPeerId: peerB2.peerId,
      fromDeviceId: peerB2.deviceId,
    });

    // Bob's other device answers: the answer reaches only the asker, stamped with the answerer.
    const sent = await peerB1.request(giveHistory, {
      i: { requestId, toPeerId: peerB2.peerId, envelope: envelope(), signature: signature() },
    });
    expect(sent.data.sendHistory).toBe(true);
    await until(() => types(peerB2, 'HistoryOffered').length === 1);
    expect(types(peerB1, 'HistoryOffered')).toEqual([]);
    expect(types(peerB2, 'HistoryOffered')[0]).toMatchObject({
      requestId,
      conversationId: chat,
      ownerId: await meId(alice),
      epoch: 1,
      fromUserId: await meId(bob1),
      fromPeerId: peerB1.peerId,
      fromDeviceId: peerB1.deviceId,
    });
  });

  it('fails: a different user can’t answer, and a made-up request can’t be answered', async () => {
    const { alice, bob1, bob2, chat } = await setup();
    const peerA = listen(alice.cookie);
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();
    const asked = await peerB2.request(askHistory, { c: chat, o: await meId(alice), e: 1 });
    const requestId = asked.data.requestHistory as string;

    // Alice is a member, but not one of Bob's own devices: refused, and Bob's device is not told.
    const byAlice = await peerA.request(giveHistory, {
      i: { requestId, toPeerId: peerB2.peerId, envelope: envelope(), signature: signature() },
    });
    expect(code(byAlice)).toBe('FORBIDDEN');
    // An answer to a request that doesn't exist.
    const madeUp = await peerB1.request(giveHistory, {
      i: { requestId: randomUUID(), toPeerId: peerB2.peerId, envelope: envelope(), signature: signature() },
    });
    expect(code(madeUp)).toBe('FORBIDDEN');
    await settle();
    expect(types(peerB2, 'HistoryOffered')).toEqual([]);
  });

  it('fails: a non-member can’t ask, and the owner must be in the chat', async () => {
    const { alice, bob2, chat } = await setup();
    const peerB2 = listen(bob2.cookie);
    const peerA = listen(alice.cookie);
    await settle();
    // Bob is in the chat; a stranger isn't.
    const eve = new Client(app);
    await signUp(eve, 'eve');
    const evePeer = listen(eve.cookie);
    await settle();
    const outsider = await evePeer.request(askHistory, { c: chat, o: await meId(alice), e: 1 });
    expect(code(outsider)).toBe('NOT_FOUND');
    // The owner asked for must be a member of the chat.
    const notMember = await peerB2.request(askHistory, {
      c: chat,
      o: (await meId(eve)),
      e: 1,
    });
    expect(code(notMember)).toBe('BAD_USER_INPUT');
    // The honest ask goes through.
    const ok = await peerB2.request(askHistory, { c: chat, o: await meId(alice), e: 1 });
    expect(typeof ok.data.requestHistory).toBe('string');
    expect(types(peerA, 'HistoryRequested')).toEqual([]);
  });

  it('fails: an answer of the wrong shape is refused', async () => {
    const { alice, bob1, bob2, chat } = await setup();
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();
    const asked = await peerB2.request(askHistory, { c: chat, o: await meId(alice), e: 1 });
    const requestId = asked.data.requestHistory as string;
    for (const [label, i] of [
      ['a short envelope', { envelope: randomBytes(1724).toString('base64'), signature: signature() }],
      ['a long envelope', { envelope: randomBytes(1726).toString('base64'), signature: signature() }],
      ['a short signature', { envelope: envelope(), signature: randomBytes(4626).toString('base64') }],
      ['an envelope that isn’t base64', { envelope: 'not base64!!', signature: signature() }],
    ] as const) {
      const res = await peerB1.request(giveHistory, {
        i: { requestId, toPeerId: peerB2.peerId, ...i },
      });
      expect(code(res), label).toBe('BAD_USER_INPUT');
    }
    expect(types(peerB2, 'HistoryOffered')).toEqual([]);
  });
});

/** A client's user id (the same for every session of one account). */
async function meId(client: Client): Promise<string> {
  const res = await client.gql(`{ me { id } }`);
  return res.data!.me.id;
}
