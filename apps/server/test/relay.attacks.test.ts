import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../src/db.js';
import { relayTimeouts } from '../src/relay.js';
import { Client, connect, newApp, registerDevice, resetDb, settle, signUp } from './helpers.js';

/**
 * Fail checks for the media relay, run against the real server process: its /media-relay endpoint,
 * real sockets, and its own limits. Each test plays an attacker and the attack must FAIL; the
 * control shows the same relay does carry the two right devices' frames, so a refusal means the
 * guard worked. (What the relay can do to the bytes it carries, as a man-in-the-middle, is the web
 * side's attack suite: those frames are sealed end to end, apps/web/src/features/media.)
 */

let app: FastifyInstance;
let port: number;
const sockets: WsClient[] = [];
const raw: WebSocket[] = [];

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
  raw.splice(0).forEach((w) => w.terminate());
  await Promise.all(sockets.splice(0).map((s) => s.dispose()));
  await new Promise((r) => setTimeout(r, 150));
});

const REQUEST_MEDIA = `mutation($a: ID!) { requestMedia(attachmentId: $a, part: FILE) { requestId candidates } }`;
const OPEN_RELAY = `mutation($r: ID!, $h: ID!) { openRelay(requestId: $r, holderPeerId: $h) }`;
const SEND_PHOTO = `mutation($id: ID!, $c: ID!, $a: [AttachmentInput!]) { sendMessage(id: $id, conversationId: $c, body: "", attachments: $a) { attachments { id } } }`;

/** A browser tab: a live connection with a peer id and a registered device, as the app makes. */
function tab(cookie: string, peerId = randomUUID()) {
  let deviceId: string | undefined;
  class CookieSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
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
    { query: 'subscription { events { __typename } }' },
    {
      next: () => undefined,
      error: () => undefined,
      complete: () => undefined,
    },
  );
  const request = (query: string, variables: Record<string, unknown> = {}) =>
    new Promise<{
      data?: any;
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    }>((resolve, reject) => {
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
  return { peerId, request };
}

/** Alice's tab holds a photo of `size` bytes; Bob's tab asked for it. Eve is a stranger to both. */
async function live(size = 200_000) {
  const [a, b, eve] = [new Client(app), new Client(app), new Client(app)];
  await signUp(a, 'alice');
  await signUp(b, 'bob');
  await signUp(eve, 'eve');
  const dm = await connect(a, b);
  const holder = tab(a.cookie);
  const requester = tab(b.cookie);
  await settle();
  const photo = {
    kind: 'IMAGE',
    mimeType: 'image/webp',
    name: 'p.webp',
    size,
    width: 10,
    height: 10,
    digest: 'e'.repeat(96),
  };
  const att = (await a.gql(SEND_PHOTO, { c: dm.id, a: [photo] })).data!.sendMessage.attachments[0];
  const { requestId } = (await requester.request(REQUEST_MEDIA, { a: att.id })).data!.requestMedia;
  const open = async () => {
    const res = await requester.request(OPEN_RELAY, { r: requestId, h: holder.peerId });
    if (res.errors) throw new Error(res.errors[0]!.extensions?.code ?? res.errors[0]!.message);
    return res.data!.openRelay as string;
  };
  return { a, b, eve, holder, requester, requestId, open };
}

interface Joined {
  ws?: WebSocket;
  status?: number;
  got: Buffer[];
  closed: Promise<number>;
}

function joinRelay(
  cookie: string,
  relayId: string,
  peer: string,
  headers: Record<string, string> = {},
) {
  return new Promise<Joined>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/media-relay?relay=${relayId}&peer=${peer}`, {
      headers: { cookie, ...headers },
    });
    raw.push(ws);
    const got: Buffer[] = [];
    const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)));
    ws.on('message', (data) => got.push(data as Buffer));
    ws.on('open', () => resolve({ ws, got, closed }));
    ws.on('unexpected-response', (_req, res) => resolve({ status: res.statusCode, got, closed }));
    ws.on('error', () => undefined);
  });
}

/** Both devices joined to a fresh relay: h is the holder's end, r the requester's. */
async function joined(size?: number) {
  const s = await live(size);
  const relayId = await s.open();
  const h = await joinRelay(s.a.cookie, relayId, s.holder.peerId);
  const r = await joinRelay(s.b.cookie, relayId, s.requester.peerId);
  return { ...s, relayId, h, r };
}

describe('attacks on the media relay (the real server)', () => {
  it('control: the two devices it was opened for reach each other through it', async () => {
    const { h, r } = await joined();
    r.ws!.send('{"t":"get"}');
    h.ws!.send(Buffer.alloc(1000, 7));
    await expect.poll(() => h.got.length + r.got.length).toBe(2);
    expect(h.got[0]!.toString()).toBe('{"t":"get"}');
    expect(r.got[0]).toEqual(Buffer.alloc(1000, 7));
  });

  it('fails: getting in as anyone but those two devices', async () => {
    const { a, b, eve, holder, open } = await live();
    const relayId = await open();
    const bobsOtherTab = tab(b.cookie);
    await settle();
    const refused = [
      await joinRelay(eve.cookie, relayId, holder.peerId), // a stranger, with the holder's peer id
      await joinRelay(b.cookie, relayId, holder.peerId), // the requester, as the holder
      await joinRelay(b.cookie, relayId, bobsOtherTab.peerId), // the requester's other tab
      await joinRelay('', relayId, holder.peerId), // nobody signed in
      await joinRelay(a.cookie, randomUUID(), holder.peerId), // a made-up relay id
    ];
    expect(refused.map((j) => j.status)).toEqual([403, 403, 403, 403, 403]);
    // The holder's own device gets in once; a second connection can't take its place.
    expect((await joinRelay(a.cookie, relayId, holder.peerId)).ws).toBeDefined();
    expect((await joinRelay(a.cookie, relayId, holder.peerId)).status).toBe(403);
  });

  it('fails: a page on another site using the visitor’s cookie (cross-origin)', async () => {
    const { a, holder, open } = await live();
    const relayId = await open();
    const evil = await joinRelay(a.cookie, relayId, holder.peerId, {
      origin: 'https://evil.example',
    });
    expect(evil.status).toBe(403);
    // Control: the same join from the app's own origin works.
    const own = await joinRelay(a.cookie, relayId, holder.peerId, {
      origin: `http://127.0.0.1:${port}`,
    });
    expect(own.ws).toBeDefined();
  });

  it('fails: the requester pushing more than control messages through it (64 KiB)', async () => {
    const { h, r } = await joined();
    for (let i = 0; i < 3; i++) r.ws!.send(Buffer.alloc(30_000));
    expect(await r.closed).toBe(4413);
    expect(await h.closed).toBe(4413);
  });

  it('fails: the holder sending more than the file it was asked for', async () => {
    const { h, r } = await joined(1000);
    h.ws!.send(Buffer.alloc(40_000));
    h.ws!.send(Buffer.alloc(40_000));
    expect(await h.closed).toBe(4413);
    expect(await r.closed).toBe(4413);
  });

  it('fails: one frame bigger than the relay takes (256 KiB), even within the file’s size', async () => {
    const { h, r } = await joined(2_000_000);
    h.ws!.send(Buffer.alloc(300 * 1024));
    expect(await h.closed).toBe(1009); // message too big
    expect(await r.closed).toBe(1000); // and the relay is over for both
  });

  it('fails: keeping a relay open by saying nothing', async () => {
    relayTimeouts.idleMs = 300;
    const { h, r } = await joined();
    expect(await h.closed).toBe(4408);
    expect(await r.closed).toBe(4408);
  });

  it('fails: getting back in with the relay id once it has ended', async () => {
    const { a, holder, relayId, h, r } = await joined();
    r.ws!.close(1000);
    expect(await h.closed).toBe(1000);
    expect((await joinRelay(a.cookie, relayId, holder.peerId)).status).toBe(403);
  });

  it('fails: carrying on after signing out (the session ends, and its relays with it)', async () => {
    const { b, requester, relayId, h, r } = await joined();
    const cookie = b.cookie;
    await b.gql('mutation { signOut }');
    expect(await r.closed).toBe(1000);
    expect(await h.closed).toBe(1000);
    // The copy of the cookie the attacker kept opens nothing.
    expect((await joinRelay(cookie, relayId, requester.peerId)).status).toBe(403);
  });

  it('fails: tying up the server with more than 4 relays at once', async () => {
    const { open } = await live();
    for (let i = 0; i < 4; i++) await open();
    await expect(open()).rejects.toThrow('RATE_LIMITED');
  });
});
