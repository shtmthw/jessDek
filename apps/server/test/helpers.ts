import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/db.js';
import {
  avatarLimiter,
  signInAccountLimiter,
  signInAddressLimiter,
  signInLimiter,
  signUpLimiter,
} from '../src/services/users.js';
import { clearRelays } from '../src/relay.js';
import { resetRoulette } from '../src/roulette.js';
import { clearBlockCache } from '../src/services/blocks.js';
import { cardLimiter } from '../src/services/cards.js';
import { deckLimiter } from '../src/services/deck.js';
import { requestLimiter } from '../src/services/conversations.js';
import { guestLimiter } from '../src/services/guests.js';
import { resetMediaState } from '../src/services/media.js';
import { sendLimiter, typingLimiter } from '../src/services/messages.js';
import { reactLimiter } from '../src/services/reactions.js';
import { themeLimiter } from '../src/services/themes.js';
import { clearPeers } from '../src/services/peers.js';
import { resetDeviceState } from '../src/services/devices.js';
import { resetEpochState } from '../src/services/epochs.js';
import { resetHistoryState } from '../src/services/history.js';
import { resetVouchState } from '../src/services/vouch.js';
import { clearSessionSockets } from '../src/services/sessions.js';

/** A signed-in cookie → the device it registered, so one session never registers two. */
const devicesByCookie = new Map<string, Promise<string>>();
/** Cookie and chat → the ready epoch that browser sends under (it makes one and keeps using it). */
const epochsByChat = new Map<string, Promise<number | GqlResult>>();

export async function resetDb() {
  devicesByCookie.clear();
  epochsByChat.clear();
  await prisma.block.deleteMany();
  await prisma.attachment.deleteMany();
  await prisma.message.deleteMany();
  await prisma.conversationMember.deleteMany();
  await prisma.groupInvite.deleteMany();
  await prisma.conversation.deleteMany();
  await prisma.user.deleteMany();
  await prisma.rouletteReport.deleteMany();
  await prisma.rouletteBan.deleteMany();
  clearBlockCache();
  clearPeers();
  resetMediaState();
  clearRelays();
  signInLimiter.clear();
  signInAddressLimiter.clear();
  signInAccountLimiter.clear();
  signUpLimiter.clear();
  clearSessionSockets();
  avatarLimiter.clear();
  sendLimiter.clear();
  typingLimiter.clear();
  reactLimiter.clear();
  cardLimiter.clear();
  deckLimiter.clear();
  themeLimiter.clear();
  requestLimiter.clear();
  resetDeviceState();
  resetEpochState();
  resetHistoryState();
  resetVouchState();
  resetRoulette();
  guestLimiter.clear();
}

export interface GqlResult<T = Record<string, any>> {
  data?: T;
  errors?: Array<{
    message: string;
    extensions?: { code?: string; field?: string; reason?: string };
  }>;
}

let clients = 0;
function nextAddress(): string {
  clients += 1;
  return `10.${(clients >> 16) & 255}.${(clients >> 8) & 255}.${clients & 255}`;
}

/** A message id the way the browser makes one (apps/web/src/lib/messageId.ts). */
export const newMessageId = () => `m_${randomBytes(16).toString('base64url')}`;

/**
 * Like the browser, names each message a test sends: a `sendMessage(id: $id, …)` whose test gives no
 * `id` gets a new one. Tests about the ids themselves pass their own.
 */
export const withMessageId = (query: string, variables: Record<string, unknown>) =>
  query.includes('sendMessage(id: $id') && !('id' in variables)
    ? { ...variables, id: newMessageId() }
    : variables;

/**
 * A tiny GraphQL client that keeps its own cookie jar, like a browser tab. Each one also has its
 * own network address, like a separate device: the server's per-IP limit (600 a minute) is meant
 * for one device, and a whole test file sharing one address would trip it.
 */
export class Client {
  cookie = '';
  readonly address = nextAddress();
  constructor(private app: FastifyInstance) {}

  /** Sends a message the way a browser does (`send` below). */
  send(conversationId: string, o: SendOptions = {}): Promise<GqlResult> {
    return send(this, conversationId, o);
  }

  /** Reacts the way a browser does (`react` below); `null` removes this client's reaction. */
  react(
    conversationId: string,
    messageId: string,
    o: ReactOptions | null = {},
  ): Promise<GqlResult> {
    return react(this, conversationId, messageId, o);
  }

  async gql<T = Record<string, any>>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<GqlResult<T>> {
    const res = await this.app.inject({
      method: 'POST',
      url: '/graphql',
      remoteAddress: this.address,
      headers: {
        'content-type': 'application/json',
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      payload: { query, variables: withMessageId(query, variables) },
    });
    const setCookie = res.headers['set-cookie'];
    for (const header of [setCookie].flat()) {
      if (!header) continue;
      const pair = header.split(';')[0]!;
      const name = pair.slice(0, pair.indexOf('=') + 1);
      const others = this.cookie.split('; ').filter((c) => c && !c.startsWith(name));
      // An expired/cleared cookie has an empty value.
      const gone = pair === name || /expires=Thu, 01 Jan 1970/i.test(header);
      this.cookie = (gone ? others : [...others, pair]).join('; ');
    }
    return res.json() as GqlResult<T>;
  }
}

export interface SendOptions {
  /** The message's id; a new one by default. */
  id?: string;
  /** Files: kind and sizes in the clear, and sealed details (made up by default). */
  attachments?: SealedFile[] | null;
  replyToId?: string | null;
  /** Sent as they are, instead of this client's own device's ready epoch and made-up bytes. */
  epoch?: number;
  sealedBody?: string;
  signature?: string;
}
export interface SealedFile {
  kind: 'IMAGE' | 'VIDEO';
  size: number;
  posterSize?: number | null;
  sealed?: string;
}

export const SEND_SEALED = `mutation($id: ID!, $c: ID!, $e: Int!, $b: String!, $s: String!, $a: [AttachmentInput!], $r: ID) {
  sendMessage(id: $id, conversationId: $c, epoch: $e, sealedBody: $b, signature: $s, attachments: $a, replyToId: $r) {
    id conversationId epoch senderDeviceId sealedBody signature createdAt
    sender { username }
    attachments { id kind size posterSize sealed }
    replyTo { id }
  }
}`;

/** Random bytes the shape of a sealed part (nonce, ciphertext, tag), `steps` 256-byte steps long. */
export const fakeSealed = (steps = 1) => randomBase64(28 + 256 * steps);
/** A random stand-in for a message's ML-DSA-87 signature (4627 bytes). */
export const fakeSignature = () => randomBase64(4627);
/** A photo or video as the server sees it: kind and sizes, and sealed details it can't read. */
export const photoFile = (extra: Partial<SealedFile> = {}): SealedFile => ({
  kind: 'IMAGE',
  size: 1000,
  ...extra,
});
export const videoFile = (extra: Partial<SealedFile> = {}): SealedFile => ({
  kind: 'VIDEO',
  size: 5000,
  posterSize: 400,
  ...extra,
});

/**
 * This client's device, registered once per session with a KEM key (so it can be a recipient), the
 * way a browser has one before it sends anything.
 */
export function ensureDevice(client: Client): Promise<string> {
  // The promise is kept, so sends at the same moment share one device.
  const cookie = client.cookie;
  const known = devicesByCookie.get(cookie);
  if (known) return known;
  const made = registerOwnDevice(client);
  devicesByCookie.set(cookie, made);
  made.catch(() => devicesByCookie.delete(cookie));
  return made;
}

async function registerOwnDevice(client: Client): Promise<string> {
  const res = await client.gql(
    `mutation($k: String!, $kk: String, $ks: String) { registerDevice(publicKey: $k, kemPublicKey: $kk, kemSignature: $ks) { id } }`,
    { k: fakeDeviceKey(), kk: fakeKemKey(), ks: fakeKemSignature() },
  );
  return must(res, 'registering a device', (d) => d.registerDevice.id as string);
}

/**
 * This client's own key for a chat, made the way a browser makes one: an epoch its device creates,
 * sealed to that device only (stand-in bytes: the server only checks shapes), with the envelope in so
 * it's ready. Returns its number, or the failure (a non-member can't make one).
 */
export function readyEpoch(client: Client, conversationId: string): Promise<number | GqlResult> {
  const key = `${client.cookie}|${conversationId}`;
  const known = epochsByChat.get(key);
  if (known) return known;
  const made = makeReadyEpoch(client, conversationId).then((r) => {
    if (typeof r !== 'number') epochsByChat.delete(key);
    return r;
  });
  epochsByChat.set(key, made);
  return made;
}

async function makeReadyEpoch(client: Client, conversationId: string): Promise<number | GqlResult> {
  return makeEpoch(client, conversationId, 1);
}

/**
 * Makes epoch `number` of this client's key for a chat, ready, sealed to its own device and to the
 * devices of `also` (another browser of the same person, say).
 */
export async function makeEpoch(
  client: Client,
  conversationId: string,
  number: number,
  also: string[] = [],
): Promise<number | GqlResult> {
  const deviceId = await ensureDevice(client);
  const devices = [deviceId, ...also];
  const made = await client.gql(
    `mutation($c: ID!, $n: Int!, $a: String!, $s: String!, $r: [ID!]!) {
      createKeyEpoch(conversationId: $c, number: $n, announcement: $a, signature: $s, recipientDeviceIds: $r) { id number }
    }`,
    { c: conversationId, n: number, a: randomBase64(300), s: fakeSignature(), r: devices },
  );
  if (made.errors) return made;
  const filled = await client.gql(
    `mutation($e: ID!, $l: [KeyEnvelopeInput!]!) { addKeyEnvelopes(epochId: $e, envelopes: $l) { ready } }`,
    {
      e: made.data!.createKeyEpoch.id,
      l: devices.map((d) => ({ deviceId: d, envelope: randomBase64(1725) })),
    },
  );
  if (filled.errors) return filled;
  return number;
}

/** Sends a message the way a browser does: with this client's own ready epoch for the chat. */
export async function send(
  client: Client,
  conversationId: string,
  o: SendOptions = {},
): Promise<GqlResult> {
  let epoch = o.epoch;
  if (epoch === undefined) {
    const made = await readyEpoch(client, conversationId);
    if (typeof made !== 'number') return made;
    epoch = made;
  }
  return client.gql(SEND_SEALED, {
    id: o.id ?? newMessageId(),
    c: conversationId,
    e: epoch,
    b: o.sealedBody ?? fakeSealed(),
    s: o.signature ?? fakeSignature(),
    a:
      o.attachments === null
        ? undefined
        : o.attachments?.map((f) => ({ ...f, sealed: f.sealed ?? fakeSealed() })),
    r: o.replyToId ?? undefined,
  });
}

/** A reaction id the way the browser makes one: `r_` and 16 random bytes in base64url. */
export const newReactionId = () => `r_${randomBytes(16).toString('base64url')}`;

export interface ReactOptions {
  /** The reaction id; a new one by default (the browser makes one for every change). */
  id?: string;
  /** Sent as they are, instead of this client's own ready epoch and made-up bytes. */
  epoch?: number;
  sealedEmoji?: string;
  signature?: string;
}

export const REACT_SEALED = `mutation($m: ID!, $r: SealedReactionInput) {
  react(messageId: $m, reaction: $r) {
    id
    reactions { id deviceId epoch sealedEmoji signature reactedAt user { username } }
  }
}`;

/** A random stand-in for a sealed reaction: 12 nonce bytes, one 256-byte step, a 16-byte tag. */
export const fakeSealedEmoji = () => randomBase64(284);

/**
 * Reacts the way a browser does: a new reaction id, stand-in sealed bytes and signature, under this
 * client's own ready epoch for the chat. `null` removes the reaction.
 */
export async function react(
  client: Client,
  conversationId: string,
  messageId: string,
  o: ReactOptions | null = {},
): Promise<GqlResult> {
  if (o === null) return client.gql(REACT_SEALED, { m: messageId, r: null });
  let epoch = o.epoch;
  if (epoch === undefined) {
    const made = await readyEpoch(client, conversationId);
    if (typeof made !== 'number') return made;
    epoch = made;
  }
  return client.gql(REACT_SEALED, {
    m: messageId,
    r: {
      id: o.id ?? newReactionId(),
      epoch,
      sealedEmoji: o.sealedEmoji ?? fakeSealedEmoji(),
      signature: o.signature ?? fakeSignature(),
    },
  });
}

/** What a send that must have worked stored; a failure says why. */
export function sentOk(res: GqlResult): {
  id: string;
  conversationId: string;
  epoch: number;
  senderDeviceId: string;
  sealedBody: string;
  signature: string;
  createdAt: string;
  sender: { username: string };
  attachments: {
    id: string;
    kind: string;
    size: number;
    posterSize: number | null;
    sealed: string;
  }[];
  replyTo: { id: string } | null;
} {
  return must(res, 'sending a message', (d) => d.sendMessage);
}

export async function signUp(client: Client, username: string, extra: Record<string, string> = {}) {
  const res = await client.gql(
    `mutation($input: SignUpInput!) { signUp(input: $input) { id username displayName } }`,
    { input: { username, email: `${username}@test.dev`, password: 'test-password-1', ...extra } },
  );
  if (res.errors) throw new Error(res.errors[0]!.message);
  return res.data!.signUp as { id: string; username: string; displayName: string };
}

/** Signs `client` in as an existing account (a second browser of the same person, say). */
export async function signIn(client: Client, username: string) {
  const res = await client.gql(`mutation($i: SignInInput!) { signIn(input: $i) { id username } }`, {
    i: { identifier: username, password: 'test-password-1' },
  });
  if (res.errors) throw new Error(res.errors[0]!.message);
  return res.data!.signIn as { id: string; username: string };
}

export async function newApp() {
  const app = await buildApp();
  await app.ready();
  return app;
}

/** For tests that listen on a socket: the events of one type, in the order they arrived. */
export const types = (peer: { events: any[] }, typename: string) =>
  peer.events.filter((e) => e.__typename === typename);

/** Waits (up to `ms`) for something that arrives over a socket. */
export async function until(cond: () => boolean, ms = 3000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A pause long enough for the server to deliver (or not deliver) what's expected. */
export const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

export const RESPOND_TO_REQUEST = `mutation($c: ID!, $accept: Boolean!) { respondToRequest(conversationId: $c, accept: $accept) { id request { state } } }`;
export const RESPOND_TO_INVITE = `mutation($c: ID!, $accept: Boolean!) { respondToInvite(conversationId: $c, accept: $accept) { id } }`;

/** The data of a result that must have worked; a failure says which step broke. */
function must<T>(res: GqlResult, step: string, pick: (data: Record<string, any>) => T): T {
  if (res.errors) throw new Error(`${step} failed: ${res.errors[0]!.message}`);
  return pick(res.data!);
}

async function usernameOf(client: Client): Promise<string> {
  const res = await client.gql(`{ me { username } }`);
  return must(res, 'me', (d) => d.me.username as string);
}

/**
 * Makes `a` and `b` ordinary chat partners, the way people really do it: `a` starts the chat and
 * sends the one message a request allows, and `b` accepts it. Returns the chat.
 * That first message is part of the chat's history, and counts as one of `a`'s sends.
 */
export async function connect(a: Client, b: Client): Promise<{ id: string }> {
  const username = await usernameOf(b);
  const id = must(
    await a.gql(`mutation($u: String!) { startDirect(username: $u) { id } }`, { u: username }),
    'startDirect',
    (d) => d.startDirect.id as string,
  );
  must(await send(a, id), 'sending the request', () => null);
  must(
    await b.gql(RESPOND_TO_REQUEST, { c: id, accept: true }),
    'accepting the request',
    () => null,
  );
  return { id };
}

/**
 * A group where everyone has joined: `owner` creates it, then each of `others` accepts their
 * invite, one after the other (so members join in the order given). Returns the group.
 */
export async function groupWith(
  owner: Client,
  name: string,
  others: Client[],
): Promise<{ id: string }> {
  const usernames = await Promise.all(others.map(usernameOf));
  const id = must(
    await owner.gql(
      `mutation($n: String!, $u: [String!]!) { createGroup(name: $n, usernames: $u) { id } }`,
      { n: name, u: usernames },
    ),
    'createGroup',
    (d) => d.createGroup.id as string,
  );
  for (const other of others)
    must(
      await other.gql(RESPOND_TO_INVITE, { c: id, accept: true }),
      'joining the group',
      () => null,
    );
  return { id };
}

const randomBase64 = (length: number) =>
  Buffer.from(Array.from({ length }, () => Math.floor(Math.random() * 256))).toString('base64');
/** A random stand-in for an ML-DSA-87 public key (the server only checks its length). */
export const fakeDeviceKey = () => randomBase64(2592);
/** Random stand-ins for a KEM key (MLKEM1024-P384) and its ML-DSA-87 signature (lengths only). */
export const fakeKemKey = () => randomBase64(1665);
export const fakeKemSignature = () => randomBase64(4627);

export const REGISTER_DEVICE = `mutation($k: String!) { registerDevice(publicKey: $k) { id userId publicKey } }`;

/**
 * Registers a device (with a KEM key, so it can send) for the signed-in `cookie` and returns its id;
 * a session that has one already gets that one.
 */
export function registerDevice(app: FastifyInstance, cookie: string): Promise<string> {
  const known = devicesByCookie.get(cookie);
  if (known) return known;
  const made = registerCookieDevice(app, cookie);
  devicesByCookie.set(cookie, made);
  made.catch(() => devicesByCookie.delete(cookie));
  return made;
}

async function registerCookieDevice(app: FastifyInstance, cookie: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/graphql',
    remoteAddress: nextAddress(),
    headers: { 'content-type': 'application/json', cookie },
    payload: {
      query: `mutation($k: String!, $kk: String, $ks: String) { registerDevice(publicKey: $k, kemPublicKey: $kk, kemSignature: $ks) { id } }`,
      variables: { k: fakeDeviceKey(), kk: fakeKemKey(), ks: fakeKemSignature() },
    },
  });
  const body = res.json() as GqlResult<{ registerDevice: { id: string } }>;
  if (body.errors) throw new Error(body.errors[0]!.message);
  return body.data!.registerDevice.id;
}
