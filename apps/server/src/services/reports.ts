import { createHmac, hkdfSync } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { rouletteQueue } from './rouletteQueue.js';

/**
 * Reports and bans for Roulette. The server can't read a Roulette chat, so a report is the only way it
 * hears of abuse, and three from different people keep someone out for a while without waiting for
 * anyone to read them. Someone still has to: `cli/reports.ts`.
 *
 * What a report quotes is the reporter's own copy. Nothing proves it is genuine.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Reports are deleted after this, and until then the two people don't meet again. */
export const KEEP_REPORTS_MS = 30 * DAY_MS;
/** A ban's row outlives the ban by this, so a second one can be spotted. */
export const KEEP_BANS_MS = 30 * DAY_MS;
/** Three reports, by three people at three addresses, within this. */
const WINDOW_MS = DAY_MS;
const REPORTS_TO_BAN = 3;
const FIRST_BAN_MS = DAY_MS;
const REPEAT_BAN_MS = 7 * DAY_MS;
/** What `unban` (cli/reports.ts) leaves as the reason: that ban doesn't count as a first one. */
export const LIFTED = 'lifted';

export const REASONS = ['sexual', 'minor', 'threats', 'spam', 'other'] as const;

const reportSchema = z.object({
  matchId: z.string().uuid(),
  reason: z.enum(REASONS),
  lines: z
    .array(z.object({ mine: z.boolean(), text: z.string().min(1).max(500) }))
    .max(20)
    .nullable(),
});
export type ReportInput = z.infer<typeof reportSchema>;

export const parseReport = (message: unknown): ReportInput | null =>
  reportSchema.safeParse(message).data ?? null;

/**
 * Addresses are stored as an HMAC-SHA-384 only (CRYPTO.md §5), under a key derived from the pepper,
 * which isn't in the database: a plain hash of an IPv4 address falls to trying all of them.
 */
const addressKey = Buffer.from(
  hkdfSync('sha384', config.passwordPepper, '', 'jessdek/v1/roulette-address', 48),
);
export const hashAddress = (network: string): string =>
  createHmac('sha384', addressKey).update(network).digest('hex');

/** `key` is `u:<user id>` or `g:<guest id>`; `network` is where they connected from (networkOf). */
export interface Party {
  key: string;
  network: string;
}

/**
 * What a ban on someone is filed under. An account's follows the account alone. A guest can get a new
 * pass at any moment, so theirs follows the address too, and only stops other guests there.
 */
const banKeys = ({ key, network }: Party): string[] =>
  key.startsWith('g:') ? [key, `a:${hashAddress(network)}`] : [key];

/** When someone's ban ends (ms), or null if they have none. */
export async function bannedUntil(key: string, network: string): Promise<number | null> {
  const bans = await prisma.rouletteBan.findMany({
    where: { key: { in: banKeys({ key, network }) }, until: { gt: new Date() } },
    select: { until: true },
  });
  return bans.length ? Math.max(...bans.map((b) => b.until.getTime())) : null;
}

/** Everyone this person reported, or was reported by, in the last 30 days. */
export async function reportedPeople(key: string): Promise<string[]> {
  const rows = await prisma.rouletteReport.findMany({
    where: {
      OR: [{ reporterKey: key }, { reportedKey: key }],
      createdAt: { gt: new Date(Date.now() - KEEP_REPORTS_MS) },
    },
    select: { reporterKey: true, reportedKey: true },
  });
  return [...new Set(rows.map((r) => (r.reporterKey === key ? r.reportedKey : r.reporterKey)))];
}

/** Stores a report, keeps the two apart, and bans the reported person if it's the third. */
export async function fileReport(input: {
  reporter: Party;
  reported: Party;
  reason: string;
  lines: ReportInput['lines'];
}): Promise<{ id: string; banned: boolean }> {
  const { reporter, reported, reason, lines } = input;
  const { id } = await prisma.rouletteReport.create({
    data: {
      reason,
      reporterKey: reporter.key,
      reporterAddr: hashAddress(reporter.network),
      reportedKey: reported.key,
      reportedAddr: hashAddress(reported.network),
      lines: lines && JSON.stringify(lines),
    },
    select: { id: true },
  });
  rouletteQueue.separate(reporter.key, reported.key);
  return { id, banned: await banIfDue(reported) };
}

async function banIfDue(person: Party): Promise<boolean> {
  const now = Date.now();
  const keys = banKeys(person);
  const before = await prisma.rouletteBan.findMany({ where: { key: { in: keys } } });
  // Out already: a late report from a chat before the ban doesn't make it a second one.
  if (before.some((b) => b.until.getTime() > now)) return false;
  // What led to an earlier ban, or was looked at when one was lifted, has been dealt with.
  const since = Math.max(now - WINDOW_MS, ...before.map((b) => b.createdAt.getTime()));
  const reports = await prisma.rouletteReport.findMany({
    where: { reportedKey: person.key, createdAt: { gt: new Date(since) } },
    select: { reporterKey: true, reporterAddr: true },
  });
  if (independent(reports) < REPORTS_TO_BAN) return false;
  const repeat = before.some((b) => b.reason !== LIFTED && b.until.getTime() > now - KEEP_BANS_MS);
  const ban = {
    until: new Date(now + (repeat ? REPEAT_BAN_MS : FIRST_BAN_MS)),
    reason: repeat ? 'reports, again' : 'reports',
    createdAt: new Date(now),
  };
  for (const key of keys)
    await prisma.rouletteBan.upsert({ where: { key }, create: { key, ...ban }, update: ban });
  return true;
}

/**
 * The most reports that can be picked so that no two share a reporter or an address. Counting people
 * and addresses apart isn't enough: one person reporting from three places, plus two friends at one
 * of them, is three people and three addresses, but only two independent reports.
 */
export function independent(
  reports: readonly { reporterKey: string; reporterAddr: string }[],
): number {
  const places = new Map<string, Set<string>>();
  for (const { reporterKey, reporterAddr } of reports) {
    const known = places.get(reporterKey) ?? new Set();
    places.set(reporterKey, known.add(reporterAddr));
  }
  // A maximum matching between people and addresses (Kuhn's algorithm).
  const holder = new Map<string, string>();
  const place = (person: string, seen: Set<string>): boolean => {
    for (const address of places.get(person)!) {
      if (seen.has(address)) continue;
      seen.add(address);
      const current = holder.get(address);
      if (current === undefined || place(current, seen)) {
        holder.set(address, person);
        return true;
      }
    }
    return false;
  };
  return [...places.keys()].filter((person) => place(person, new Set())).length;
}

/** Deletes reports and bans past their time. Runs with the session sweep, every 10 minutes. */
export async function sweepReports(now = Date.now()): Promise<void> {
  await prisma.rouletteReport.deleteMany({
    where: { createdAt: { lt: new Date(now - KEEP_REPORTS_MS) } },
  });
  await prisma.rouletteBan.deleteMany({ where: { until: { lt: new Date(now - KEEP_BANS_MS) } } });
}
