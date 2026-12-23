import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import {
  getNamedType,
  isEnumType,
  isInputObjectType,
  isLeafType,
  isListType,
  isNonNullType,
  type GraphQLField,
  type GraphQLInputType,
} from 'graphql';
import { createClient } from 'graphql-ws';
import { decodeJwt, SignJWT } from 'jose';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readSession, signSession } from '../src/auth.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import { schema } from '../src/schema.js';
import { GUEST_LIFE_S, randomNames, readGuest, signGuest } from '../src/services/guests.js';
import { signInAddressLimiter } from '../src/services/users.js';
import { Client, newApp, resetDb, settle, signUp } from './helpers.js';

/**
 * Fail checks for Roulette's guest passes (CRYPTO.md §5): what a guest reaches, and whether a pass
 * and a session can stand in for each other. Each attack must FAIL; the controls show the same path
 * takes the genuine article.
 */

let app: FastifyInstance;
let port: number;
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

const secret = new TextEncoder().encode(config.jwtSecret);
const PASS = 'mutation { guestPass }';
const guestCookie = (c: Client) => /rt_guest=([^;]+)/.exec(c.cookie)?.[1];

async function guest(): Promise<Client> {
  const c = new Client(app);
  expect((await c.gql(PASS)).data).toEqual({ guestPass: true });
  expect(guestCookie(c)).toBeTruthy();
  return c;
}

describe('a guest pass', () => {
  it('is an http-only cookie for a day, and makes no account', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json' },
      payload: { query: PASS },
    });
    const header = String(res.headers['set-cookie']);
    expect(header).toMatch(/^rt_guest=/);
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/SameSite=Lax/i);
    expect(header).toMatch(new RegExp(`Max-Age=${GUEST_LIFE_S}`, 'i'));
    expect(await prisma.user.count()).toBe(0);
    expect(await prisma.session.count()).toBe(0);
  });

  it('is kept while it’s good, and replaced once it isn’t', async () => {
    const c = await guest();
    const first = guestCookie(c);
    await c.gql(PASS);
    expect(guestCookie(c)).toBe(first);
    c.cookie = `rt_guest=${await signGuest(randomUUID(), Date.now() - (GUEST_LIFE_S + 5) * 1000)}`;
    await c.gql(PASS);
    expect(await readGuest(guestCookie(c))).not.toBeNull();
  });

  it('goes when they sign up or in, and someone signed in needs none', async () => {
    const c = await guest();
    await signUp(c, 'alice');
    expect(guestCookie(c)).toBeUndefined();
    expect(c.cookie).toMatch(/^rt_session=/);
    expect((await c.gql(PASS)).data).toEqual({ guestPass: true });
    expect(guestCookie(c)).toBeUndefined();
  });

  it('is refused when Roulette is off', async () => {
    config.roulette.enabled = false;
    try {
      const c = new Client(app);
      expect((await c.gql(PASS)).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
      expect(c.cookie).toBe('');
      expect((await c.gql('{ roulette { enabled online } }')).data).toEqual({
        roulette: { enabled: false, online: 0 },
      });
    } finally {
      config.roulette.enabled = true;
    }
  });

  it('fails: collecting passes without end from one address (60 an hour)', async () => {
    const c = new Client(app);
    let refused = 0;
    for (let i = 0; i < 62; i++) {
      c.cookie = '';
      if ((await c.gql(PASS)).errors?.[0]?.extensions?.code === 'RATE_LIMITED') refused += 1;
    }
    expect(refused).toBe(2);
    // Someone at another address still gets one.
    await guest();
  });
});

describe('attack: a pass as a session, and a session as a pass', () => {
  const ID = randomUUID();

  it('control: each is accepted as what it is', async () => {
    expect((await readGuest(await signGuest(ID)))?.guestId).toBe(ID);
    expect(await readSession(await signSession('someone', ID))).toEqual({
      userId: 'someone',
      sessionId: ID,
    });
  });

  it('fails: a guest pass as the session cookie', async () => {
    const pass = await signGuest(ID);
    expect(await readSession(pass)).toBeNull();
    const c = new Client(app);
    c.cookie = `rt_session=${pass}`;
    expect((await c.gql('{ me { id } }')).data).toEqual({ me: null });
    expect(decodeJwt(pass)).not.toHaveProperty('sub');
    expect(decodeJwt(pass)).not.toHaveProperty('sid');
  });

  it('fails: a session token as the guest pass', async () => {
    expect(await readGuest(await signSession('someone', ID))).toBeNull();
    // Even one that carried a guest id would lack the audience.
    const bent = await new SignJWT({ gid: ID, sid: ID })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('someone')
      .setExpirationTime('1h')
      .sign(secret);
    expect(await readGuest(bent)).toBeNull();
  });

  it('fails: an expired, altered, unsigned, endless or otherwise-signed pass', async () => {
    const good = await signGuest(ID);
    const [header, body, signature] = good.split('.');
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const claims = decodeJwt(good);
    const make = (key: Uint8Array, alg = 'HS256', gid: string = ID) =>
      new SignJWT({ gid })
        .setProtectedHeader({ alg })
        .setAudience('jessdek-guest')
        .setExpirationTime('1h')
        .sign(key);
    const bad = [
      await signGuest(ID, Date.now() - (GUEST_LIFE_S + 5) * 1000),
      `${header}.${b64({ ...claims, gid: randomUUID() })}.${signature}`,
      `${b64({ alg: 'none' })}.${body}.`,
      await make(new TextEncoder().encode('another secret, another secret, another')),
      await make(secret, 'HS384'),
      await make(secret, 'HS256', 'not-a-guest-id'),
      await new SignJWT({ gid: ID })
        .setProtectedHeader({ alg: 'HS256' })
        .setAudience('jessdek-guest')
        .sign(secret),
      good.slice(0, -2),
      '',
    ];
    for (const token of bad) expect(await readGuest(token)).toBeNull();
    // Control: the same shape, made right, is accepted.
    expect(await readGuest(await make(secret))).not.toBeNull();
  });
});

// ---- everything in the schema, as a guest ----

/** A valid value for an argument, so an operation is refused for who asks and not for its shape. */
function valueFor(type: GraphQLInputType): unknown {
  if (isNonNullType(type)) return valueFor(type.ofType);
  if (isListType(type)) return [valueFor(type.ofType)];
  if (isEnumType(type)) return type.getValues()[0]!.name;
  if (isInputObjectType(type))
    return Object.fromEntries(
      Object.values(type.getFields())
        .filter((f) => isNonNullType(f.type))
        .map((f) => [f.name, valueFor(f.type)]),
    );
  return { Int: 1, Float: 1, Boolean: true }[type.name] ?? 'x';
}

/** One field called with a value for every argument it must have. */
function operation(kind: string, field: GraphQLField<unknown, unknown>) {
  const needed = field.args.filter((a) => isNonNullType(a.type));
  const declared = needed.map((a) => `$${a.name}: ${a.type}`).join(', ');
  const passed = needed.map((a) => `${a.name}: $${a.name}`).join(', ');
  const picks = isLeafType(getNamedType(field.type)) ? '' : ' { __typename }';
  return {
    query: `${kind}${declared && `(${declared})`} { ${field.name}${passed && `(${passed})`}${picks} }`,
    variables: Object.fromEntries(needed.map((a) => [a.name, valueFor(a.type)])),
  };
}

const OPERATIONS = [
  ...Object.values(schema.getQueryType()!.getFields()).map((f) => ['query', f] as const),
  ...Object.values(schema.getMutationType()!.getFields()).map((f) => ['mutation', f] as const),
  ...Object.values(schema.getSubscriptionType()!.getFields()).map(
    (f) => ['subscription', f] as const,
  ),
];

/** Which operations this client gets past the sign-in check with. */
async function reaches(makeClient: () => Promise<Client>): Promise<string[]> {
  const reached: string[] = [];
  for (const [kind, field] of OPERATIONS) {
    const { query, variables } = operation(kind, field);
    const res = await app.inject({
      method: 'POST',
      url: '/graphql',
      remoteAddress: (await makeClient()).address,
      headers: {
        'content-type': 'application/json',
        accept: kind === 'subscription' ? 'text/event-stream' : 'application/json',
        cookie: (await makeClient()).cookie,
      },
      payload: { query, variables },
    });
    const text = res.body;
    // The operation itself is well formed: a refusal is about who asks.
    expect(text, `${kind} ${field.name}`).not.toMatch(
      /GRAPHQL_VALIDATION_FAILED|BAD_REQUEST|Unknown/,
    );
    if (!text.includes('"UNAUTHENTICATED"')) reached.push(`${kind} ${field.name}`);
  }
  return reached;
}

/** All a signed-out visitor can do. A new public field has to be added here on purpose. */
const PUBLIC = [
  'query me',
  'query roulette',
  'query card',
  'mutation signUp',
  'mutation signOut',
  'mutation guestPass',
];

describe('attack: use anything but Roulette with only a guest pass', () => {
  it('fails: every query, mutation and subscription in the schema', async () => {
    const c = await guest();
    const cookie = c.cookie;
    const asGuest = await reaches(async () => {
      c.cookie = cookie;
      return c;
    });
    expect(asGuest.sort()).toEqual([...PUBLIC].sort());
    expect(OPERATIONS.length).toBeGreaterThan(50);
    // Of those, a guest has no account and sees nobody's card that isn't shared.
    expect((await c.gql('{ me { id } card(username: "x") { __typename } }')).data).toEqual({
      me: null,
      card: null,
    });
  });

  it('fails: a live GraphQL connection', async () => {
    const c = await guest();
    const connect = (cookie: string) =>
      new Promise<number | 'connected'>((resolve) => {
        const client = createClient({
          url: `ws://127.0.0.1:${port}/graphql`,
          webSocketImpl: class extends WebSocket {
            constructor(url: string | URL, protocols?: string | string[]) {
              super(url, protocols, { headers: { cookie } });
            }
          },
          retryAttempts: 0,
          lazy: false,
          onNonLazyError: () => undefined,
          on: {
            connected: () => (resolve('connected'), void client.dispose()),
            closed: (e) => resolve((e as { code: number }).code),
          },
        });
      });
    expect(await connect(c.cookie)).toBe(4403);
    const member = new Client(app);
    await signUp(member, 'alice');
    expect(await connect(member.cookie)).toBe('connected'); // control
  });
});

describe('attack: guess passwords from behind a made-up address, over the socket', () => {
  it('fails: the attempt counts against the address the proxy saw', async () => {
    const c = new Client(app);
    await signUp(c, 'mallory');
    const client = createClient({
      url: `ws://127.0.0.1:${port}/graphql`,
      webSocketImpl: class extends WebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          // The test's own address (127.0.0.1) is the proxy's; the client wrote 1.2.3.4 itself.
          super(url, protocols, {
            headers: { cookie: c.cookie, 'x-forwarded-for': '1.2.3.4, 203.0.113.9' },
          });
        }
      },
      retryAttempts: 0,
    });
    await new Promise<void>((done) =>
      client.subscribe(
        {
          query:
            'mutation { signIn(input: { identifier: "alice", password: "wrong-guess" }) { id } }',
        },
        { next: () => undefined, error: () => done(), complete: () => done() },
      ),
    );
    await client.dispose();
    await settle(50);
    const untouched = (address: string) => signInAddressLimiter.allow(address, 30);
    expect(untouched('203.0.113.9')).toBe(false);
    expect(untouched('1.2.3.4')).toBe(true);
    expect(untouched('127.0.0.1')).toBe(true); // everyone else behind the same proxy
  });
});

describe('random names', () => {
  it('are two words, and the two people in a match never share an animal', () => {
    for (let i = 0; i < 300; i++) {
      const [a, b] = randomNames();
      expect(a).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
      expect(b).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
      expect(a.split(' ')[1]).not.toBe(b.split(' ')[1]);
    }
  });
});
