import { randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import { frameLimiter, rouletteLimits, rouletteOnline } from '../src/roulette.js';
import { GUEST_LIFE_S, signGuest } from '../src/services/guests.js';
import { isOnline } from '../src/services/presence.js';
import { rouletteQueue } from '../src/services/rouletteQueue.js';
import { Client, newApp, resetDb, settle, signIn, signUp } from './helpers.js';
import { ACCEPT, guestCookie, HELLO, players, READY, type Player } from './roulettePlayers.js';

/**
 * Fail checks for the Roulette socket, run against the real server process with real sockets. Each
 * test plays an attacker and the attack must FAIL; a control shows the honest version works. What
 * the server could do to the frames it carries is the web side's attack suite
 * (apps/web/src/features/roulette): they are sealed end to end.
 */

let app: FastifyInstance;
let port: number;
const { open, connect, join, matched, chatting, handshake } = players(() => port);
const defaults = { ...rouletteLimits };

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
  vi.restoreAllMocks();
  open.splice(0).forEach((w) => w.terminate());
  await settle(50);
  Object.assign(rouletteLimits, defaults);
});

async function member(name: string) {
  const c = new Client(app);
  const user = await signUp(c, name);
  return { c, id: user.id };
}

describe('Roulette, honestly', () => {
  it('matches a member and a guest, passes their frames unchanged and tells who left', async () => {
    const alice = await member('alice');
    await alice.c.gql(
      'mutation { updateAvatar(input: { avatar: "{\\"hair\\":\\"curls\\"}", avatarColor: "#abcdef" }) { id } }',
    );
    const { a, b, ma, mb } = await matched(alice.c.cookie);
    expect(ma.seat).toBe('a');
    expect(mb.seat).toBe('b');
    expect(ma.matchId).toBe(mb.matchId);
    expect(ma.you).toEqual(mb.them);
    expect(ma.them).toEqual(mb.you);
    // The member's own look, not what their browser sent; the guest's is theirs.
    expect(mb.them).toMatchObject({ avatar: '{"hair":"curls"}', color: '#abcdef' });
    expect(ma.them).toMatchObject({ avatar: '{"hair":"bob"}', color: '#112233' });

    await handshake(a, b);
    const text = randomBytes(528);
    b.ws.send(text);
    await expect.poll(() => a.frames.length).toBe(2);
    expect(a.frames).toEqual([ACCEPT, text]);
    expect(b.frames).toEqual([HELLO, READY]);

    a.say({ type: 'next' });
    expect((await b.hears('ended')).why).toBe('left');
    await a.hears('waiting');
    expect(a.got.filter((m) => m.type === 'ended')).toEqual([]);
  });

  it('never says who the other person is', async () => {
    const alice = await member('alice_in_chains');
    const { mb } = await matched(alice.c.cookie);
    const said = JSON.stringify(mb);
    for (const secret of [alice.id, 'alice', 'Alice']) expect(said).not.toContain(secret);
    expect(Object.keys(mb.them as object).sort()).toEqual(['avatar', 'color', 'name']);
    expect(Object.keys(mb).sort()).toEqual(['matchId', 'seat', 'them', 'type', 'you']);
  });

  it('counts the people really here, and leaves a member’s online status alone', async () => {
    rouletteLimits.onlineMs = 20;
    const alice = await member('alice');
    const a = await join(alice.c.cookie);
    expect((await a.hears('waiting')).online).toBe(1);
    expect(isOnline(alice.id)).toBe(false);
    const looking = await connect(await guestCookie()); // on the start screen: not in it yet
    expect('status' in looking).toBe(false);
    expect((await new Client(app).gql('{ roulette { online } }')).data).toEqual({
      roulette: { online: 1 },
    });
    a.say({ type: 'leave' });
    await expect.poll(rouletteOnline).toBe(0);
  });

  it('puts someone whose match never answered back at the front, and drops the silent one', async () => {
    rouletteLimits.handshakeMs = 150;
    // b never answers a's HELLO.
    const { a, b } = await matched();
    a.ws.send(HELLO);
    expect((await b.hears('ended')).why).toBe('dropped');
    await a.hears('waiting');
    expect(rouletteOnline()).toBe(1);
    // The next to arrive meets a, who still has their place.
    const c = await join(await guestCookie());
    expect((await a.hears('matched')).seat).toBe('a');
    // Now a stays silent.
    expect((await a.hears('ended')).why).toBe('dropped');
    await c.hears('waiting');
    // b can press Next: they were in Roulette on this connection.
    b.say({ type: 'next' });
    await b.hears('matched');
  });

  it('counts the third frame too: a HELLO and an ACCEPT alone aren’t a chat', async () => {
    rouletteLimits.handshakeMs = 200;
    const { a, b } = await matched();
    a.ws.send(HELLO);
    await expect.poll(() => b.frames.length).toBe(1);
    b.ws.send(ACCEPT);
    expect((await a.hears('ended')).why).toBe('dropped');
    await b.hears('waiting');
    expect(b.got.some((m) => m.type === 'ended')).toBe(false);
  });

  it('sends someone whose match leaves during the handshake back to waiting', async () => {
    const { a, b } = await matched();
    b.ws.close();
    await a.hears('waiting');
    expect(a.got.some((m) => m.type === 'ended')).toBe(false);
  });

  it('ends a chat nobody says anything in', async () => {
    rouletteLimits.idleMs = 150;
    const { a, b } = await chatting();
    expect((await a.hears('ended')).why).toBe('idle');
    expect((await b.hears('ended')).why).toBe('idle');
  });

  it('pairs two people again once their rest runs out, though nobody else came', async () => {
    rouletteLimits.retryMs = 30;
    const clock = vi.spyOn(Date, 'now');
    const { a, b } = await chatting();
    a.say({ type: 'next' });
    await b.hears('ended');
    b.say({ type: 'next' });
    await a.hears('waiting');
    await b.hears('waiting');
    await settle(100);
    expect(a.got.filter((m) => m.type === 'matched')).toHaveLength(1);
    const later = performance.timeOrigin + performance.now() + 5 * 60 * 1000;
    clock.mockImplementation(() => later);
    await a.hears('matched');
    await b.hears('matched');
  });
});

describe('attack: get in without the right to', () => {
  it('fails: no cookie, a forged or expired pass, or another site’s page', async () => {
    const id = randomUUID();
    const expired = await signGuest(id, Date.now() - (GUEST_LIFE_S + 5) * 1000);
    for (const cookie of ['', 'rt_guest=nonsense', `rt_guest=${expired}`, 'rt_session=x'])
      expect(await connect(cookie)).toEqual({ status: 403 });
    const good = await guestCookie();
    expect(await connect(good, { origin: 'https://evil.example' })).toEqual({ status: 403 });
    // Control: the same pass from the app's own page.
    expect(await connect(good, { origin: `http://127.0.0.1:${port}` })).toHaveProperty('ws');
  });

  it('fails: saying nothing about being 18, or going around the question with next', async () => {
    for (const first of [
      { type: 'join', avatar: null, color: '#112233' },
      { type: 'join', adult: 'true', avatar: null, color: '#112233' },
      { type: 'join', adult: false, avatar: null, color: '#112233' },
      { type: 'next' },
    ]) {
      const p = (await connect(await guestCookie())) as Player;
      p.say(first);
      expect(await p.closed).toBe(4400);
    }
    expect(rouletteQueue.size).toBe(0);
  });

  it('fails: a look the server wouldn’t store for an account, or a message that isn’t one', async () => {
    const look = { type: 'join', adult: true, avatar: null, color: '#112233' };
    for (const bad of [
      JSON.stringify({ ...look, color: 'red;background:url(x)' }),
      JSON.stringify({ ...look, color: undefined }),
      JSON.stringify({ ...look, avatar: '{"hair":"<script>"}' }),
      JSON.stringify({ ...look, avatar: 7 }),
      '{"type":"admin"}',
      '[]',
      'null',
      'not json',
    ]) {
      const p = (await connect(await guestCookie())) as Player;
      p.ws.send(bad);
      expect(await p.closed, bad).toBe(4400);
    }
  });

  it('fails: carrying on after signing out', async () => {
    const alice = await member('alice');
    const cookie = alice.c.cookie;
    const { a, b } = await chatting(cookie);
    await alice.c.gql('mutation { signOut }');
    expect(await a.closed).toBe(4403);
    expect((await b.hears('ended')).why).toBe('left');
    expect(await connect(cookie)).toEqual({ status: 403 });
  });

  it('fails: starting another chat once the pass ran out (the one you are in may finish)', async () => {
    const { a, b } = await chatting();
    const later = Date.now() + GUEST_LIFE_S * 1000 + 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    a.ws.send(READY);
    await expect.poll(() => b.frames.length).toBe(3);
    a.say({ type: 'next' });
    expect(await a.closed).toBe(4403);
  });

  it('says so when Roulette is off', async () => {
    config.roulette.enabled = false;
    try {
      const p = (await connect(await guestCookie())) as Player;
      expect(await p.hears('refused')).toMatchObject({ code: 'off' });
      expect(await p.closed).toBe(1000);
    } finally {
      config.roulette.enabled = true;
    }
  });
});

describe('attack: meet someone you shouldn’t', () => {
  it('fails: yourself, with one account or one pass in two tabs (the older tab closes)', async () => {
    const alice = await member('alice');
    const phone = new Client(app);
    await signIn(phone, 'alice');
    const pass = await guestCookie();
    for (const [one, two] of [
      [alice.c.cookie, alice.c.cookie],
      [alice.c.cookie, phone.cookie], // another session of the same account
      [pass, pass],
    ] as const) {
      const first = await join(one);
      await first.hears('waiting');
      const second = await join(two);
      expect(await first.closed).toBe(4409);
      expect((await second.hears('waiting')).online).toBe(1);
      await settle(50);
      expect(second.got.some((m) => m.type === 'matched')).toBe(false);
      second.ws.close();
      await expect.poll(rouletteOnline).toBe(0);
    }
  });

  it('ends the older tab’s chat as if they left, and the newer tab isn’t in it', async () => {
    const pass = await guestCookie();
    const { a, b } = await chatting(pass);
    const again = (await connect(pass)) as Player;
    expect(await a.closed).toBe(4409);
    expect((await b.hears('ended')).why).toBe('left');
    b.ws.send(READY);
    await settle(50);
    expect(again.frames).toEqual([]);
  });

  it('fails: someone either of you blocked, before or while waiting', async () => {
    const alice = await member('alice');
    const bob = await member('bob');
    const carol = await member('carol');
    const block = (c: Client, id: string) =>
      c.gql('mutation($id: ID!) { blockUser(userId: $id) { id } }', { id });
    await block(bob.c, alice.id);
    const a = await join(alice.c.cookie);
    await a.hears('waiting');
    const b = await join(bob.c.cookie);
    await b.hears('waiting');
    // Both wait now. Alice blocks Carol, who arrives next.
    await block(alice.c, carol.id);
    const c = await join(carol.c.cookie);
    expect((await c.hears('matched')).seat).toBe('b');
    await b.hears('matched');
    await settle(50);
    expect(a.got.some((m) => m.type === 'matched')).toBe(false);
    // Control: a stranger to all of them meets Alice.
    await join(await guestCookie());
    await a.hears('matched');
  });

  it('fails: someone you blocked while you both waited, once your 5 minutes apart are over', async () => {
    rouletteLimits.retryMs = 20;
    const alice = await member('alice');
    const bob = await member('bob');
    const { a, b } = await chatting(alice.c.cookie, bob.c.cookie);
    a.say({ type: 'next' });
    b.say({ type: 'next' });
    await a.hears('waiting');
    await b.hears('waiting');
    // Nobody's wait knew of this block when it began: `blockUser` has to tell the line.
    await alice.c.gql('mutation($id: ID!) { blockUser(userId: $id) { id } }', { id: bob.id });
    const later = Date.now() + 6 * 60 * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    await settle(100);
    expect(a.got.filter((m) => m.type === 'matched')).toHaveLength(1);
  });

  it('fails: the person you just left', async () => {
    const { a, b } = await chatting();
    a.say({ type: 'next' });
    await b.hears('ended');
    b.say({ type: 'next' });
    await b.hears('waiting');
    await settle(50);
    expect(a.got.filter((m) => m.type === 'matched')).toHaveLength(1);
    const c = await join(await guestCookie()); // control: someone new is matched at once
    await c.hears('matched');
  });
});

describe('attack: the relay', () => {
  it('fails: a third person reading or writing in a pair’s chat', async () => {
    const { a, b } = await chatting();
    const eve = await join(await guestCookie());
    await eve.hears('waiting');
    for (let i = 0; i < 5; i++) eve.ws.send(randomBytes(272));
    a.ws.send(READY);
    await expect.poll(() => b.frames.length).toBe(3);
    await settle(50);
    expect(eve.frames).toEqual([]);
    expect(a.frames).toHaveLength(1);
    expect(b.frames).toEqual([HELLO, READY, READY]);
  });

  it('fails: frames sent before a match, or after it ended, reaching anyone', async () => {
    const a = await join(await guestCookie());
    await a.hears('waiting');
    a.ws.send(HELLO);
    await settle(50);
    const b = await join(await guestCookie());
    await b.hears('matched');
    await settle(50);
    expect(b.frames).toEqual([]); // the early HELLO is gone, not kept for the match
    await handshake(a, b);

    b.say({ type: 'next' });
    await a.hears('ended');
    a.ws.send(READY); // to the one who left…
    const c = await join(await guestCookie());
    await b.hears('matched'); // …who has met someone else since
    await c.hears('matched');
    a.ws.send(READY);
    await settle(50);
    expect(b.frames).toHaveLength(2);
    expect(c.frames).toEqual([]);
  });

  it('fails: answering out of turn in the handshake', async () => {
    const { a, b } = await matched();
    b.ws.send(ACCEPT); // a hasn't said anything yet
    a.ws.send(HELLO);
    await expect.poll(() => b.frames.length).toBe(1);
    a.ws.send(READY); // b hasn't answered yet
    await settle(50);
    expect(a.frames).toEqual([]);
    expect(b.frames).toEqual([HELLO]);
  });
});

describe('attack: wear the server out', () => {
  it('fails: a frame over 2 KiB, or a message over 64 KiB', async () => {
    const { a, b } = await chatting();
    a.ws.send(Buffer.alloc(2048)); // control: exactly the limit
    await expect.poll(() => b.frames.length).toBe(3);
    a.ws.send(Buffer.alloc(2049));
    expect(await a.closed).toBe(4413);
    expect((await b.hears('ended')).why).toBe('left');
    b.ws.send('x'.repeat(64 * 1024 + 1));
    expect(await b.closed).toBe(1009);
  });

  it('fails: more than 40 frames in 10 seconds, also across connections', async () => {
    const pass = await guestCookie();
    const { a, b } = await chatting(pass);
    for (let i = 0; i < 38; i++) a.ws.send(READY); // with HELLO and ready: 40
    await expect.poll(() => b.frames.length).toBe(40);
    a.ws.send(READY);
    expect(await a.closed).toBe(4429);
    expect(b.frames).toHaveLength(40);
    const again = (await connect(pass)) as Player;
    again.ws.send(READY);
    expect(await again.closed).toBe(4429);
  });

  it('fails: pressing Next more than 20 times a minute', async () => {
    const p = await join(await guestCookie());
    await p.hears('waiting');
    for (let i = 0; i < 19; i++) {
      p.say({ type: 'leave' });
      p.say({ type: 'join', adult: true, avatar: null, color: '#112233' });
      await p.hears('waiting');
    }
    p.say({ type: 'leave' });
    p.say({ type: 'join', adult: true, avatar: null, color: '#112233' });
    const refused = await p.hears('refused');
    expect(refused.code).toBe('slow_down');
    const wait = new Date(refused.until as string).getTime() - Date.now();
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60_000);
    expect(rouletteOnline()).toBe(0);
  });

  it('fails: flooding the server with small messages', async () => {
    const p = (await connect(await guestCookie())) as Player;
    for (let i = 0; i < 61; i++) p.say({ type: 'leave' });
    expect(await p.closed).toBe(4429);
  });

  it('fails: someone who never reads making the server hold their chat for them', async () => {
    vi.spyOn(frameLimiter, 'allow').mockReturnValue(true);
    const { a, b } = await chatting();
    b.ws.pause();
    const before = process.memoryUsage().arrayBuffers;
    const frame = Buffer.alloc(2048);
    let ended = false;
    void a.hears('ended', 20_000).then((m) => (ended = m.why === 'dropped'));
    for (let sent = 0; !ended && sent < 40_000; sent += 200) {
      for (let i = 0; i < 200; i++) a.ws.send(frame);
      await new Promise((r) => setTimeout(r, 1));
    }
    await expect.poll(() => ended).toBe(true);
    // The other end is cut off, so what waited for them is freed.
    expect(rouletteOnline()).toBe(1);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(64 * 1024 * 1024);
  });

  it('fails: filling it with guests from one address; the rest of the world gets in', async () => {
    rouletteLimits.socketsPerNetwork = 3;
    const from = { 'x-forwarded-for': '203.0.113.9' };
    for (let i = 0; i < 3; i++) await join(await guestCookie(), from);
    const fourth = (await connect(await guestCookie(), from)) as Player;
    expect(await fourth.hears('refused')).toMatchObject({ code: 'full' });
    expect(await fourth.closed).toBe(4429);
    // Writing another address in the header doesn't help: the proxy adds the real one after it.
    const forged = { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' };
    const fifth = (await connect(await guestCookie(), forged)) as Player;
    expect(await fifth.closed).toBe(4429);
    // An address that really is another one, and a member at the full one.
    const other = await join(await guestCookie(), { 'x-forwarded-for': '203.0.113.10' });
    await other.hears('matched');
    const alice = await member('alice');
    const m = await join(alice.c.cookie, from);
    await m.hears('waiting');
  });

  it('says it is full past ROULETTE_MAX, and lets someone in when a place frees', async () => {
    const max = config.roulette.max;
    config.roulette.max = 2;
    try {
      const { a } = await matched();
      const c = await join(await guestCookie());
      expect(await c.hears('refused')).toMatchObject({ code: 'full', until: null });
      a.say({ type: 'leave' });
      await expect.poll(rouletteOnline).toBe(1);
      c.say({ type: 'join', adult: true, avatar: null, color: '#112233' });
      await c.hears('matched');
    } finally {
      config.roulette.max = max;
    }
  });

  it('drops a connection that stops answering', async () => {
    rouletteLimits.pingMs = 60;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/roulette-live`, {
      headers: { cookie: await guestCookie() },
      autoPong: false,
    });
    open.push(ws);
    const code = await new Promise<number>((done) => ws.on('close', done));
    expect(code).toBe(1006);
  });
});
