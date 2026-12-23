import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/db.js';
import { rouletteLimits } from '../src/roulette.js';
import {
  bannedUntil,
  fileReport,
  hashAddress,
  independent,
  KEEP_BANS_MS,
  KEEP_REPORTS_MS,
  sweepReports,
} from '../src/services/reports.js';
import { Client, newApp, resetDb, settle, signUp } from './helpers.js';
import { ACCEPT, guestCookie, HELLO, players, type Player } from './roulettePlayers.js';

/**
 * Fail checks for Roulette's reports and bans: making up a report, getting someone banned alone, and
 * getting around a ban. Each attack must FAIL; the controls show honest reports work.
 */

let app: FastifyInstance;
let port: number;
const { open, connect, join, matched, chatting } = players(() => port);
const defaults = { ...rouletteLimits };
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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
  await settle(30);
  Object.assign(rouletteLimits, defaults);
});

const lines = [
  { mine: true, text: 'hi' },
  { mine: false, text: 'something \u0000 awful\u202e' },
];
const from = (address: string) => ({ 'x-forwarded-for': address });
const report = (matchId: string, extra: object = {}) => ({
  type: 'report',
  matchId,
  reason: 'threats',
  lines,
  ...extra,
});
async function answer(p: Player, message: object): Promise<boolean> {
  p.say(message);
  return (await p.hears('reported')).ok as boolean;
}

describe('reporting someone', () => {
  it('stores what was sent, ends the chat and tells the other only that they left', async () => {
    const alice = new Client(app);
    const { id } = await signUp(alice, 'alice');
    const guest = randomUUID();
    const { a, b, ma } = await chatting(alice.cookie, await guestCookie(guest));
    expect(await answer(a, report(ma.matchId as string))).toBe(true);
    expect(await b.hears('ended')).toEqual({ type: 'ended', why: 'left' });
    const [row] = await prisma.rouletteReport.findMany();
    expect(row).toMatchObject({
      reason: 'threats',
      reporterKey: `u:${id}`,
      reportedKey: `g:${guest}`,
    });
    expect(JSON.parse(row!.lines!)).toEqual(lines);
  });

  it('never stores an address, or anything that gives it away', async () => {
    const { a, ma } = await chatting();
    await answer(a, report(ma.matchId as string, { lines: null }));
    const [row] = await prisma.rouletteReport.findMany();
    expect(row!.lines).toBeNull();
    expect(row!.reporterAddr).toMatch(/^[0-9a-f]{96}$/);
    expect(row!.reporterAddr).toBe(hashAddress('127.0.0.1'));
    for (const algorithm of ['sha256', 'sha384', 'sha512'])
      expect(row!.reporterAddr).not.toContain(
        createHash(algorithm).update('127.0.0.1').digest('hex').slice(0, 32),
      );
  });

  it('works after the chat ended, from a new connection, and files one however often it’s sent', async () => {
    const pass = await guestCookie();
    const { a, b, ma } = await chatting(pass);
    b.say({ type: 'next' });
    await a.hears('ended');
    a.ws.close();
    await a.closed;
    const again = (await connect(pass)) as Player;
    expect(await answer(again, report(ma.matchId as string))).toBe(true);
    expect(await answer(again, report(ma.matchId as string))).toBe(true);
    // The other may report the same chat.
    expect(await answer(b, report(ma.matchId as string, { reason: 'spam' }))).toBe(true);
    expect(await prisma.rouletteReport.count()).toBe(2);
  });
});

describe('attack: make up a report', () => {
  it('fails: a chat you weren’t in, one that never was, or one that never began', async () => {
    const { a, ma } = await chatting();
    const eve = await join(await guestCookie());
    await eve.hears('waiting');
    expect(await answer(eve, report(ma.matchId as string))).toBe(false);
    expect(await answer(eve, report(randomUUID()))).toBe(false);
    // It didn't end the chat it named either.
    await settle(30);
    expect(a.got.some((m) => m.type === 'ended')).toBe(false);

    const x = await join(await guestCookie());
    const early = await x.hears('matched');
    x.ws.send(HELLO);
    x.ws.send(ACCEPT);
    expect(await answer(x, report(early.matchId as string))).toBe(false);
    expect(await prisma.rouletteReport.count()).toBe(0);
  });

  it('fails: more than 10 minutes after it ended', async () => {
    rouletteLimits.reportMs = 60;
    const { a, b, ma } = await chatting();
    await settle(120); // a long chat can be reported however long it lasts
    b.say({ type: 'leave' });
    await a.hears('ended');
    await settle(120);
    expect(await answer(a, report(ma.matchId as string))).toBe(false);
    expect(await prisma.rouletteReport.count()).toBe(0);
  });

  it('fails: a report of another shape', async () => {
    const id = randomUUID();
    for (const bad of [
      report(id, { reason: 'because' }),
      report(id, { reason: undefined }),
      report(id, { lines: undefined }),
      report(id, { lines: 'text' }),
      report(id, { lines: Array(21).fill(lines[0]) }),
      report(id, { lines: [{ mine: true, text: 'x'.repeat(501) }] }),
      report(id, { lines: [{ mine: 'yes', text: 'x' }] }),
      report('not-an-id'),
    ]) {
      const p = (await connect(await guestCookie())) as Player;
      p.say(bad);
      expect(await p.closed).toBe(4400);
    }
  });
});

/** Files a report as if `who` had met `about`. */
const reported = (who: string, address: string, about = 'g:villain', at = '198.51.100.1') =>
  fileReport({
    reporter: { key: who, network: address },
    reported: { key: about, network: at },
    reason: 'other',
    lines: null,
  });
const VILLAIN = ['g:villain', '198.51.100.1'] as const;
const bannedFor = async (key: string, network: string) => {
  const until = await bannedUntil(key, network);
  return until && Math.round((until - Date.now()) / HOUR);
};

describe('automatic bans', () => {
  it('keeps someone out for a day after three people at three addresses report them', async () => {
    const villain = randomUUID();
    const pass = await guestCookie(villain);
    const at = from('203.0.113.66');
    const v = await join(pass, at);
    await v.hears('waiting');
    for (let i = 1; i <= 3; i++) {
      const p = await join(await guestCookie(), from(`203.0.113.${i}`));
      const m = await v.hears('matched');
      v.ws.send(HELLO);
      await expect.poll(() => p.frames.length).toBe(1);
      p.ws.send(ACCEPT);
      await expect.poll(() => v.frames.length).toBe(i);
      v.ws.send(HELLO);
      await expect.poll(() => p.frames.length).toBe(2);
      expect(await answer(p, report(m.matchId as string))).toBe(true);
      p.ws.close();
      await v.hears('ended');
      v.say({ type: 'next' });
      if (i < 3) await v.hears('waiting');
    }
    const refused = await v.hears('refused');
    expect(refused.code).toBe('banned');
    expect(Date.parse(refused.until as string) - Date.now()).toBeGreaterThan(DAY - HOUR);

    // A new pass doesn't help from the same address, however the header is dressed up…
    const fresh = await join(await guestCookie(), from('1.2.3.4, 203.0.113.66'));
    expect((await fresh.hears('refused')).code).toBe('banned');
    // …nor does the same pass from another one.
    v.ws.close();
    const moved = await join(pass, from('203.0.113.67'));
    expect((await moved.hears('refused')).code).toBe('banned');
    // A signed-in person who shares the address isn't affected.
    const alice = new Client(app);
    await signUp(alice, 'alice');
    await (await join(alice.cookie, at)).hears('waiting');
  });

  it('fails: getting someone banned with three passes at one address, or one pass at three', async () => {
    for (const n of [1, 2, 3, 4]) await reported(`g:sock${n}`, '203.0.113.1');
    for (const n of [1, 2, 3, 4]) await reported('g:sock1', `203.0.113.${n}`);
    expect(await bannedUntil(...VILLAIN)).toBeNull();
    // Three people and three addresses, but only two of the reports are independent.
    expect(await prisma.rouletteReport.count()).toBe(8);
    await reported('g:friend', '203.0.113.9'); // control: now there are three
    expect(await bannedFor(...VILLAIN)).toBe(24);
  });

  it('counts independent reports, whichever order they came in', () => {
    const r = (reporterKey: string, reporterAddr: string) => ({ reporterKey, reporterAddr });
    expect(independent([])).toBe(0);
    expect(independent([r('1', 'x'), r('1', 'y'), r('1', 'z'), r('2', 'x'), r('3', 'x')])).toBe(2);
    expect(independent([r('1', 'x'), r('2', 'x'), r('2', 'y'), r('3', 'y'), r('3', 'z')])).toBe(3);
    expect(independent([r('1', 'x'), r('1', 'y'), r('2', 'x'), r('3', 'x'), r('3', 'z')])).toBe(3);
  });

  it('fails: adding up reports from more than a day apart', async () => {
    await reported('g:1', '203.0.113.1');
    await reported('g:2', '203.0.113.2');
    await prisma.rouletteReport.updateMany({
      data: { createdAt: new Date(Date.now() - DAY - 1000) },
    });
    await reported('g:3', '203.0.113.3');
    expect(await bannedUntil(...VILLAIN)).toBeNull();
  });

  const ban = async (n: number, ...about: [string?, string?]) => {
    for (let i = 0; i < 3; i++) await reported(`g:${n}-${i}`, `203.0.${n}.${i}`, ...about);
  };
  /** Moves every report and ban `ms` into the past. */
  const pass = async (ms: number) => {
    for (const r of await prisma.rouletteReport.findMany())
      await prisma.rouletteReport.update({
        where: { id: r.id },
        data: { createdAt: new Date(r.createdAt.getTime() - ms) },
      });
    for (const b of await prisma.rouletteBan.findMany())
      await prisma.rouletteBan.update({
        where: { key: b.key },
        data: {
          until: new Date(b.until.getTime() - ms),
          createdAt: new Date(b.createdAt.getTime() - ms),
        },
      });
  };

  it('lasts a week the second time, also for a guest who came back with a new pass', async () => {
    await ban(1);
    // Late reports from chats before the ban don't make it a second one.
    await reported('g:late', '203.0.113.200');
    expect(await bannedFor(...VILLAIN)).toBe(24);
    await pass(2 * DAY);
    expect(await bannedUntil(...VILLAIN)).toBeNull();
    await ban(2, 'g:villain-again', VILLAIN[1]);
    expect(await bannedFor('g:villain-again', VILLAIN[1])).toBe(24 * 7);
  });

  it('starts over after 30 quiet days', async () => {
    await ban(1);
    await pass(DAY + KEEP_BANS_MS + 1000);
    await sweepReports();
    expect(await prisma.rouletteBan.count()).toBe(0);
    expect(await prisma.rouletteReport.count()).toBe(0);
    await ban(2);
    expect(await bannedFor(...VILLAIN)).toBe(24);
  });

  it('follows an account and nothing else of theirs', async () => {
    const alice = new Client(app);
    const { id } = await signUp(alice, 'alice');
    await ban(1, `u:${id}`, '198.51.100.7');
    expect(await bannedFor(`u:${id}`, 'anywhere')).toBe(24);
    expect(await bannedUntil('g:neighbour', '198.51.100.7')).toBeNull();
    expect((await alice.gql('{ conversations { id } }')).errors).toBeUndefined();
  });
});

describe('after a report', () => {
  it('fails: the two meeting again, even once their 5 minutes are over', async () => {
    rouletteLimits.retryMs = 20;
    const [passA, passB] = [await guestCookie(), await guestCookie()];
    const { a, b, ma } = await chatting(passA, passB);
    await answer(a, report(ma.matchId as string));
    const later = Date.now() + 6 * 60 * 1000;
    vi.spyOn(Date, 'now').mockImplementation(() => later);
    a.say({ type: 'next' });
    b.say({ type: 'next' });
    await a.hears('waiting');
    await b.hears('waiting');
    await settle(100);
    expect(a.got.filter((m) => m.type === 'matched')).toHaveLength(1);
    // Control: without a report they would have.
    await prisma.rouletteReport.deleteMany();
    for (const p of [a, b]) {
      p.say({ type: 'leave' });
      p.say({ type: 'next' });
    }
    vi.spyOn(Date, 'now').mockImplementation(() => later + 6 * 60 * 1000);
    await a.hears('matched');
  });

  it('is gone after 30 days', async () => {
    await reported('g:1', '203.0.113.1');
    await sweepReports(Date.now() + KEEP_REPORTS_MS - HOUR);
    expect(await prisma.rouletteReport.count()).toBe(1);
    await sweepReports(Date.now() + KEEP_REPORTS_MS + HOUR);
    expect(await prisma.rouletteReport.count()).toBe(0);
  });
});

describe('the reports command', () => {
  /** Run the way `docker compose exec` does: no pepper, no secrets, only the database. */
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/reports.ts', ...args], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL },
      encoding: 'utf8',
      timeout: 15_000,
    });

  it('lists, shows and deletes reports, and makes a stranger’s text safe to print', async () => {
    const { a, ma } = await chatting();
    await answer(a, report(ma.matchId as string));
    const [row] = await prisma.rouletteReport.findMany();
    expect(cli('list').stdout).toContain(row!.id);
    const shown = cli('show', row!.id);
    expect(shown.stderr).toBe('');
    expect(shown.stdout).toContain('reported: something \\u{0} awful\\u{202e}');
    expect(shown.stdout).toContain(row!.reportedKey);
    expect(cli('delete', row!.id).stdout).toBe('Deleted.\n');
    expect(cli('list').stdout).toBe('No reports.\n');
    expect(cli('show', row!.id).status).toBe(1);
  });

  it('bans and unbans; a lifted ban isn’t a first one, and its reports are dealt with', async () => {
    const key = VILLAIN[0];
    expect(cli('ban', 'everyone').status).toBe(1);
    for (let i = 0; i < 3; i++) await reported(`g:${i}`, `203.0.113.${i}`);
    expect(await bannedFor(...VILLAIN)).toBe(24);
    expect(cli('unban', key).status).toBe(0);
    expect(cli('unban', `a:${hashAddress(VILLAIN[1])}`).status).toBe(0);
    expect(await bannedUntil(...VILLAIN)).toBeNull();
    await reported('g:3', '203.0.113.3');
    expect(await bannedUntil(...VILLAIN)).toBeNull(); // one new report, not a fourth
    await reported('g:4', '203.0.113.4');
    await reported('g:5', '203.0.113.5');
    expect(await bannedFor(...VILLAIN)).toBe(24);
    expect(cli('ban', key, '72', 'by', 'hand').stdout).toContain('Banned g:villain until');
    expect(await bannedFor(...VILLAIN)).toBe(72);
  });
});

it('control: matched players are who they say (the helpers above rely on it)', async () => {
  const { ma, mb } = await matched();
  expect([ma.seat, mb.seat]).toEqual(['a', 'b']);
});
