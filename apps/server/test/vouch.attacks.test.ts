import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import {
  Client,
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
 * Vouching for a removed device (CRYPTO.md §3, "Removed devices on a new device"), attacked through
 * the real server. The server holds no trust: one of the asking user's own other online devices
 * signs the removed device's key; the server only fans the question out to the asker's own tabs
 * and passes the signed answer back. What it must hold to: only a device of the asker's own
 * account that has been removed may be asked about, only the asker's own other devices may answer,
 * only the request they were asked, and only exact shapes.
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

const VOUCH = `subscription { events {
  __typename
  ... on DeviceVouchRequested { requestId deviceId fromUserId fromPeerId fromDeviceId }
  ... on DeviceVouchOffered { requestId deviceId publicKey removedAt signature fromUserId fromPeerId fromDeviceId }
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
    { query: VOUCH },
    {
      next: (r) => peer.events.push(r.data!.events),
      error: () => undefined,
      complete: () => undefined,
    },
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
  const [alice, bob1, bob2, bobOld] = [
    new Client(app),
    new Client(app),
    new Client(app),
    new Client(app),
  ];
  await signUp(alice, 'alice');
  await signUp(bob1, 'bob');
  await signIn(bob2, 'bob'); // Bob's new browser
  await signIn(bobOld, 'bob'); // a browser Bob signs out of
  const oldDevice = await registerDevice(app, bobOld.cookie);
  const removed = await bob1.gql(`mutation($id: ID!) { removeDevice(id: $id) }`, { id: oldDevice });
  expect(removed.errors).toBeUndefined();
  return { alice, bob1, bob2, bobOld, oldDevice };
}

const ask = `mutation($d: ID!) { requestDeviceVouch(deviceId: $d) }`;
const give = `mutation($i: DeviceVouchInput!) { sendDeviceVouch(input: $i) }`;
const key = () => randomBytes(2592).toString('base64');
const signature = () => randomBytes(4627).toString('base64');
const answer = (requestId: string, toPeerId: string, over: Record<string, unknown> = {}) => ({
  i: {
    requestId,
    toPeerId,
    publicKey: key(),
    removedAt: '1766160000000',
    signature: signature(),
    ...over,
  },
});
const code = (res: any) => res.errors?.[0]?.extensions?.code;

describe('vouch: who may ask, about what, and who may answer', () => {
  it('delivers a request only to the asking user’s own other devices, and the answer only to the asker', async () => {
    const { alice, bob1, bob2, oldDevice } = await setup();
    const peerA = listen(alice.cookie);
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();

    const asked = await peerB2.request(ask, { d: oldDevice });
    const requestId = asked.data.requestDeviceVouch as string;
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    await until(() => types(peerB1, 'DeviceVouchRequested').length === 1);
    expect(types(peerB2, 'DeviceVouchRequested')).toEqual([]);
    expect(types(peerA, 'DeviceVouchRequested')).toEqual([]);
    expect(types(peerB1, 'DeviceVouchRequested')[0]).toMatchObject({
      requestId,
      deviceId: oldDevice,
      fromPeerId: peerB2.peerId,
      fromDeviceId: peerB2.deviceId,
    });

    const sent = await peerB1.request(give, answer(requestId, peerB2.peerId));
    expect(sent.data.sendDeviceVouch).toBe(true);
    await until(() => types(peerB2, 'DeviceVouchOffered').length === 1);
    expect(types(peerB1, 'DeviceVouchOffered')).toEqual([]);
    expect(types(peerA, 'DeviceVouchOffered')).toEqual([]);
    expect(types(peerB2, 'DeviceVouchOffered')[0]).toMatchObject({
      requestId,
      deviceId: oldDevice, // the server's record of the request, never the answer's
      removedAt: '1766160000000',
      fromPeerId: peerB1.peerId,
      fromDeviceId: peerB1.deviceId, // stamped by the server
    });
  });

  it('fails: only a removed device of your own account can be asked about', async () => {
    const { alice, bob2, oldDevice } = await setup();
    const peerA = listen(alice.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();
    // Someone else's removed device: the same answer as one that doesn't exist.
    expect(code(await peerA.request(ask, { d: oldDevice }))).toBe('BAD_USER_INPUT');
    expect(code(await peerB2.request(ask, { d: 'no-such-device' }))).toBe('BAD_USER_INPUT');
    // A listed device is learned from the list, not vouched for.
    expect(code(await peerB2.request(ask, { d: peerA.deviceId }))).toBe('BAD_USER_INPUT');
    expect(code(await peerB2.request(ask, { d: peerB2.deviceId }))).toBe('BAD_USER_INPUT');
  });

  it('fails: a different user can’t answer, and a made-up request can’t be answered', async () => {
    const { alice, bob1, bob2, oldDevice } = await setup();
    const peerA = listen(alice.cookie);
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();
    const requestId = (await peerB2.request(ask, { d: oldDevice })).data.requestDeviceVouch;
    expect(code(await peerA.request(give, answer(requestId, peerB2.peerId)))).toBe('FORBIDDEN');
    expect(code(await peerB1.request(give, answer(randomUUID(), peerB2.peerId)))).toBe('FORBIDDEN');
    // Sent somewhere other than the asker.
    expect(code(await peerB1.request(give, answer(requestId, peerA.peerId)))).toBe('FORBIDDEN');
    // The asker can't answer itself.
    expect(code(await peerB2.request(give, answer(requestId, peerB2.peerId)))).toBe('FORBIDDEN');
    await settle();
    expect(types(peerB2, 'DeviceVouchOffered')).toEqual([]);
  });

  it('fails: an answer of the wrong shape is refused', async () => {
    const { bob1, bob2, oldDevice } = await setup();
    const peerB1 = listen(bob1.cookie);
    const peerB2 = listen(bob2.cookie);
    await settle();
    const requestId = (await peerB2.request(ask, { d: oldDevice })).data.requestDeviceVouch;
    for (const [label, over] of [
      ['a short key', { publicKey: randomBytes(2591).toString('base64') }],
      ['a long key', { publicKey: randomBytes(2593).toString('base64') }],
      ['a short signature', { signature: randomBytes(4626).toString('base64') }],
      ['a key that isn’t base64', { publicKey: 'not base64!!' }],
      ['a time that isn’t digits', { removedAt: '-1' }],
      ['a time with a leading zero', { removedAt: '01' }],
    ] as const) {
      const res = await peerB1.request(give, answer(requestId, peerB2.peerId, over));
      expect(code(res), label).toBe('BAD_USER_INPUT');
    }
    expect(types(peerB2, 'DeviceVouchOffered')).toEqual([]);
  });
});
