import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { createClient, type Client as WsClient } from 'graphql-ws';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_OPERATIONS_PER_SOCKET,
  MAX_SOCKETS_PER_USER,
  TOO_MANY_SOCKETS_CLOSE,
} from '../src/app.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import { LIMITS } from '../src/limits.js';
import { Client, newApp, resetDb, settle, signUp, until } from './helpers.js';

/**
 * Abuse that costs the server rather than breaking crypto (HARDENING.md §2–3). Each test plays the
 * abuser, and the abuse must fail; a control shows the same path still works for honest use.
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

type Result = { data?: any; errors?: Array<{ message: string; extensions?: { code?: string } }> };

/** One HTTP request from `address`, optionally claiming another address in X-Forwarded-For. */
async function post(
  query: string,
  variables: Record<string, unknown>,
  opts: { address: string; forwardedFor?: string; cookie?: string },
): Promise<Result> {
  const res = await app.inject({
    method: 'POST',
    url: '/graphql',
    remoteAddress: opts.address,
    headers: {
      'content-type': 'application/json',
      ...(opts.forwardedFor ? { 'x-forwarded-for': opts.forwardedFor } : {}),
      ...(opts.cookie ? { cookie: opts.cookie } : {}),
    },
    payload: { query, variables },
  });
  return res.json() as Result;
}

const SIGN_IN = `mutation($i: SignInInput!) { signIn(input: $i) { id } }`;
const SIGN_UP = `mutation($i: SignUpInput!) { signUp(input: $i) { id } }`;
const code = (r: Result) => r.errors?.[0]?.extensions?.code;
const wrong = (identifier: string) => ({ i: { identifier, password: 'not-the-password' } });

/** A nested `replyTo` selection `levels` deep (each level is one more field of depth). */
const nested = (levels: number) =>
  `{ conversations { lastMessage { ${'replyTo { '.repeat(levels)}id${' }'.repeat(levels)} } } }`;

describe('attack: make one request do a huge amount of work', () => {
  let cookie = '';
  beforeEach(async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    cookie = a.cookie;
  });
  const ask = (query: string) => post(query, {}, { address: '10.9.0.1', cookie });

  it('control: an ordinary query, and one at the depth limit, run', async () => {
    expect((await ask(`{ me { id } conversations { id } }`)).errors).toBeUndefined();
    // conversations(1) lastMessage(2) + replyTo levels + id: at the limit exactly.
    expect((await ask(nested(LIMITS.depth - 3))).errors).toBeUndefined();
  });

  it('fails: nesting the replyTo loop too deep', async () => {
    const res = await ask(nested(LIMITS.depth - 2));
    expect(res.data).toBeUndefined();
    expect(res.errors![0]!.message).toMatch(/nested too deeply/);
  });

  it('fails: the same expensive field many times under aliases', async () => {
    const aliases = Array.from({ length: LIMITS.aliases + 1 }, (_, i) => `a${i}: me { id }`);
    const res = await ask(`{ ${aliases.join(' ')} }`);
    expect(res.data).toBeUndefined();
    expect(res.errors!.some((e) => /too many aliases/.test(e.message))).toBe(true);
  });

  it('fails: too many top-level fields, even without aliases (through fragments)', async () => {
    const fragments = Array.from(
      { length: LIMITS.rootFields + 1 },
      (_, i) => `fragment F${i} on Query { me { id } }`,
    );
    const spreads = fragments.map((_, i) => `...F${i}`).join(' ');
    // Fields that merge into one are still asked for once each by name; spreads add up.
    const res = await ask(`{ ${spreads} } ${fragments.join(' ')}`);
    expect(res.data).toBeUndefined();
    expect(res.errors!.some((e) => /too many things at once/.test(e.message))).toBe(true);
  });

  it('fails: a fragment bomb (each fragment spreads the next twice), rejected quickly', async () => {
    const levels = 30; // 2^30 fields if expanded
    const defs = Array.from({ length: levels }, (_, i) =>
      i === levels - 1
        ? `fragment F${i} on User { id username }`
        : `fragment F${i} on User { ...F${i + 1} ...F${i + 1} }`,
    );
    const started = Date.now();
    const res = await ask(`{ me { id } searchUsers(query: "zz") { ...F0 } } ${defs.join(' ')}`);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.data).toBeUndefined();
    expect(res.errors!.some((e) => /too many fields/.test(e.message))).toBe(true);
  });

  it('fails: a fragment bomb of introspection-only leaves (nothing counted as a field)', async () => {
    const levels = 30;
    const defs = Array.from({ length: levels }, (_, i) =>
      i === levels - 1
        ? `fragment F${i} on Query { __type(name: "User") { name } }`
        : `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`,
    );
    const started = Date.now();
    const res = await ask(`{ ...F0 } ${defs.join(' ')}`);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.data).toBeUndefined();
  });

  it('fails: a request with more tokens than the parser takes', async () => {
    const res = await ask(`{ me { ${'id '.repeat(LIMITS.tokens)} } }`);
    expect(res.data).toBeUndefined();
    expect(res.errors![0]!.message).toMatch(/token/i);
  });

  it('fails: the same tricks over the WebSocket', async () => {
    const ws = tab(cookie);
    const deep = await ws.request(nested(LIMITS.depth - 2));
    expect(deep.errors?.[0]?.message).toMatch(/nested too deeply/);
    const aliased = await ws.request(
      `{ ${Array.from({ length: LIMITS.aliases + 1 }, (_, i) => `a${i}: me { id }`).join(' ')} }`,
    );
    expect(aliased.errors?.some((e) => /too many aliases/.test(e.message))).toBe(true);
    // Control: an honest query over the same socket.
    expect((await ws.request(`{ me { id } }`)).data?.me).toBeTruthy();
  });
});

/** A browser tab on the WebSocket. */
function tab(cookie: string) {
  class CookieSocket extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols, { headers: { cookie } });
    }
  }
  const state: { closeCode?: number; acked?: boolean } = {};
  const client = createClient({
    url: `ws://127.0.0.1:${port}/graphql`,
    webSocketImpl: CookieSocket,
    retryAttempts: 0,
    lazy: false,
    onNonLazyError: () => undefined, // a refused socket is what some tests expect
    on: {
      connected: () => (state.acked = true),
      closed: (e) => (state.closeCode ??= (e as { code?: number }).code),
    },
  });
  sockets.push(client);
  const request = (query: string) =>
    new Promise<Result>((resolve) => {
      let result: Result = {};
      client.subscribe(
        { query },
        {
          next: (r) => (result = r as Result),
          error: (e) => resolve({ errors: Array.isArray(e) ? e : [{ message: String(e) }] }),
          complete: () => resolve(result),
        },
      );
    });
  return { client, state, request };
}

describe('attack: exhaust the server with WebSockets', () => {
  it(`fails: more than ${MAX_SOCKETS_PER_USER} sockets for one account`, async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    const tabs = Array.from({ length: MAX_SOCKETS_PER_USER }, () => tab(a.cookie));
    await until(() => tabs.every((t) => t.state.acked), 10_000);
    const extra = tab(a.cookie);
    await until(() => extra.state.closeCode !== undefined);
    expect(extra.state.closeCode).toBe(TOO_MANY_SOCKETS_CLOSE);
    // Control: closing one makes room again.
    await tabs[0]!.client.dispose();
    await settle(300);
    const again = tab(a.cookie);
    await until(() => again.state.acked === true);
  });

  it(`fails: more than ${MAX_OPERATIONS_PER_SOCKET} operations at once on one socket`, async () => {
    const a = new Client(app);
    await signUp(a, 'alice');
    const t = tab(a.cookie);
    await until(() => t.state.acked === true);
    const errors: string[] = [];
    for (let i = 0; i < MAX_OPERATIONS_PER_SOCKET + 5; i++)
      t.client.subscribe(
        { query: `subscription { events { __typename } }` },
        {
          next: () => undefined,
          error: (e) => errors.push((Array.isArray(e) ? e[0]?.message : String(e)) ?? ''),
          complete: () => undefined,
        },
      );
    await until(() => errors.length >= 5);
    expect(errors.every((m) => /Too many operations/.test(m))).toBe(true);
  });
});

describe('attack: dodge the sign-in limits', () => {
  beforeEach(async () => {
    await signUp(new Client(app), 'alice');
  });

  it('fails: claiming a new address in X-Forwarded-For on every attempt', async () => {
    const attempts: Array<string | undefined> = [];
    for (let i = 0; i < 12; i++) {
      const r = await post(SIGN_IN, wrong('alice'), {
        address: '203.0.113.7', // a client on the internet, not a proxy we trust
        forwardedFor: `198.51.100.${i}`,
      });
      attempts.push(code(r));
    }
    expect(attempts.slice(0, 10).every((c) => c === 'UNAUTHENTICATED')).toBe(true);
    expect(attempts.slice(10)).toEqual(['RATE_LIMITED', 'RATE_LIMITED']);
  });

  it('control: behind a trusted proxy, X-Forwarded-For does tell clients apart', async () => {
    expect(config.trustProxy).toEqual(['loopback', 'linklocal', 'uniquelocal']);
    for (let i = 0; i < 12; i++) {
      const r = await post(SIGN_IN, wrong('alice'), {
        address: '127.0.0.1', // the reverse proxy
        forwardedFor: `198.51.100.${i}`,
      });
      expect(code(r)).toBe('UNAUTHENTICATED');
    }
  });

  it('fails: trying one password on many accounts from one address', async () => {
    const results: Array<string | undefined> = [];
    for (let i = 0; i < 31; i++)
      results.push(code(await post(SIGN_IN, wrong(`user${i}`), { address: '203.0.113.8' })));
    expect(results.slice(0, 30).every((c) => c === 'UNAUTHENTICATED')).toBe(true);
    expect(results[30]).toBe('RATE_LIMITED');
  });

  it(
    'fails: guessing one account’s password from many addresses',
    { timeout: 60_000 },
    async () => {
      const results: Array<string | undefined> = [];
      for (let i = 0; i < 101; i++)
        results.push(
          code(await post(SIGN_IN, wrong('alice'), { address: `203.0.${i >> 8}.${i & 255}` })),
        );
      expect(results.slice(0, 100).every((c) => c === 'UNAUTHENTICATED')).toBe(true);
      expect(results[100]).toBe('RATE_LIMITED');
      // Even the right password waits it out: the limit doesn't tell guessers when they hit.
      const right = await post(
        SIGN_IN,
        { i: { identifier: 'alice', password: 'test-password-1' } },
        { address: '203.0.200.1' },
      );
      expect(code(right)).toBe('RATE_LIMITED');
    },
  );
});

describe('attack: mass sign-ups', () => {
  it(`fails: more than ${config.signupsPerHour} new accounts an hour from one address`, async () => {
    const results: Array<string | undefined> = [];
    for (let i = 0; i <= config.signupsPerHour; i++) {
      const r = await post(
        SIGN_UP,
        { i: { username: `bot_${i}`, email: `bot_${i}@test.dev`, password: 'test-password-1' } },
        { address: '203.0.113.9' },
      );
      results.push(code(r));
    }
    expect(results.slice(0, -1).every((c) => c === undefined)).toBe(true);
    expect(results.at(-1)).toBe('RATE_LIMITED');
    // Control: someone else, elsewhere, can still sign up.
    const other = await post(
      SIGN_UP,
      { i: { username: 'human', email: 'human@test.dev', password: 'test-password-1' } },
      { address: '203.0.113.10' },
    );
    expect(code(other)).toBeUndefined();
  });

  it('a rejected sign-up (bad input) doesn’t count toward the limit', async () => {
    for (let i = 0; i < config.signupsPerHour + 5; i++) {
      const r = await post(
        SIGN_UP,
        { i: { username: 'x', email: 'nope', password: 'short' } },
        { address: '203.0.113.11' },
      );
      expect(code(r)).toBe('BAD_USER_INPUT');
    }
  });
});
