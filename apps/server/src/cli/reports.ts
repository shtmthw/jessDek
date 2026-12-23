import { prisma } from '../db.js';

/**
 * Reading Roulette's reports, from the command line of the server:
 *
 *   docker compose exec app node dist/cli/reports.js list
 *
 * Imports the database and nothing else on purpose: config.ts stops without a pepper, and `exec` skips
 * the entrypoint script that supplies one. A ban counts from the person's next match.
 */

const USAGE = `Usage: reports <command>

  list [count]                  the newest reports (20 by default)
  show <report id>              one report, with the messages the reporter sent along
  delete <report id>            delete a report
  ban <key> [hours] [reason]    keep someone out of Roulette (24 hours by default)
  unban <key>                   lift a ban

A key is "u:<user id>", "g:<guest id>" or "a:<address hash>", as "show" prints them.`;

const HOUR_MS = 60 * 60 * 1000;
const KEY = /^(u|g):[A-Za-z0-9_-]+$|^a:[0-9a-f]{96}$/;

/**
 * Text from a stranger, made safe to print: control characters could move the cursor, rewrite what is
 * on screen or change its reading direction, so they are written out.
 */
const printable = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

const when = (d: Date) => d.toISOString().replace('T', ' ').slice(0, 16);

async function nameOf(key: string): Promise<string> {
  if (!key.startsWith('u:')) return key;
  const user = await prisma.user.findUnique({
    where: { id: key.slice(2) },
    select: { username: true },
  });
  return `${key} (${user ? `@${user.username}` : 'deleted account'})`;
}

async function list(count: number): Promise<void> {
  const reports = await prisma.rouletteReport.findMany({
    orderBy: { createdAt: 'desc' },
    take: count,
  });
  if (reports.length === 0) return console.log('No reports.');
  for (const r of reports)
    console.log(
      [
        r.id,
        when(r.createdAt),
        r.reason.padEnd(8),
        r.lines ? 'messages' : '-'.padEnd(8),
        await nameOf(r.reportedKey),
      ].join('  '),
    );
}

async function show(id: string): Promise<void> {
  const r = await prisma.rouletteReport.findUnique({ where: { id } });
  if (!r) throw new Error(`No report ${id}`);
  const others = await prisma.rouletteReport.count({
    where: { reportedKey: r.reportedKey, id: { not: id } },
  });
  const ban = await prisma.rouletteBan.findUnique({ where: { key: r.reportedKey } });
  console.log(`Report    ${r.id}
When      ${when(r.createdAt)} UTC
Reason    ${r.reason}
Reported  ${await nameOf(r.reportedKey)}
  address a:${r.reportedAddr}
  other reports about them: ${others}
  banned: ${ban && ban.until > new Date() ? `until ${when(ban.until)} UTC (${printable(ban.reason)})` : 'no'}
Reporter  ${await nameOf(r.reporterKey)}
  address a:${r.reporterAddr}`);
  if (!r.lines) return console.log('\nThe reporter sent no messages.');
  console.log('\nThe reporter’s own copy of the last messages. Nothing proves it is genuine.\n');
  for (const line of JSON.parse(r.lines) as { mine: boolean; text: string }[])
    console.log(`  ${line.mine ? 'reporter' : 'reported'}: ${printable(line.text)}`);
}

function checkKey(key: string | undefined): string {
  if (!key || !KEY.test(key)) throw new Error('Name who to ban by a key, as "show" prints it');
  return key;
}

async function main([command, ...args]: string[]): Promise<void> {
  switch (command) {
    case 'list': {
      const count = Number(args[0] ?? 20);
      if (!Number.isInteger(count) || count < 1) throw new Error('How many must be a number');
      return list(count);
    }
    case 'show':
      return show(args[0] ?? '');
    case 'delete': {
      const { count } = await prisma.rouletteReport.deleteMany({ where: { id: args[0] ?? '' } });
      if (count === 0) throw new Error(`No report ${args[0] ?? ''}`);
      return console.log('Deleted.');
    }
    case 'ban': {
      const key = checkKey(args[0]);
      const hours = Number(args[1] ?? 24);
      if (!(hours > 0 && hours <= 24 * 3650)) throw new Error('Hours must be a number above 0');
      const ban = {
        until: new Date(Date.now() + hours * HOUR_MS),
        reason: args.slice(2).join(' ') || 'by hand',
        createdAt: new Date(),
      };
      await prisma.rouletteBan.upsert({ where: { key }, create: { key, ...ban }, update: ban });
      return console.log(`Banned ${await nameOf(key)} until ${when(ban.until)} UTC.`);
    }
    case 'unban': {
      const key = checkKey(args[0]);
      // The row stays, ended now: reports from before this moment are dealt with, and `lifted` keeps
      // it from counting as a first ban (LIFTED in services/reports.ts).
      const now = new Date();
      const { count } = await prisma.rouletteBan.updateMany({
        where: { key, until: { gt: now } },
        data: { until: now, createdAt: now, reason: 'lifted' },
      });
      if (count === 0) throw new Error(`${key} isn’t banned`);
      return console.log(`Lifted the ban on ${await nameOf(key)}.`);
    }
    default:
      throw new Error(USAGE);
  }
}

try {
  await main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
