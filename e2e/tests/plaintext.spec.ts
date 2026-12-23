import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { e2eDatabaseUrl } from '../server';
import { attach, send, signUp, startDirect, unique } from './helpers';
import { meet, say, startRoulette } from './roulette';

const PHOTO = fileURLToPath(new URL('../fixtures/photo-gps.jpg', import.meta.url));
const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
/** A message's row (bubble, chips and toolbar) by its text. */
const row = (page: Page, text: string) =>
  page.locator('.group\\/msg', { has: page.locator('[data-message-key]', { hasText: text }) });

/**
 * Every column of every table, read straight through Postgres: text columns as they are, and bytea
 * columns both as base64 and in `escape` form (printable bytes as themselves, the rest as octal
 * escapes — never a NUL, so a plaintext's own bytes show up if they were ever stored). The dump is
 * searched for the plaintext, for its base64, and for its `escape` form.
 */
function dumpDatabase(): string {
  const psql = (sql: string) =>
    execFileSync('psql', [e2eDatabaseUrl, '-At', '-c', sql], {
      encoding: 'utf8',
      // The dump is the whole database; the default 1 MiB is easily passed once other tests have
      // made users, devices, messages and sealed bytes.
      maxBuffer: 256 * 1024 * 1024,
    });
  const lines = (sql: string) =>
    psql(sql)
      .split('\n')
      .filter((l) => l.length > 0);
  let out = '';
  for (const table of lines(
    `select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by table_name`,
  )) {
    const parts: string[] = [];
    for (const line of lines(
      `select column_name, data_type from information_schema.columns where table_schema='public' and table_name='${table}' order by ordinal_position`,
    )) {
      const [name, type] = line.split('|') as [string, string];
      const col = `"${name}"`;
      if (type === 'bytea')
        parts.push(`coalesce(encode(${col},'base64'),'')`, `coalesce(encode(${col},'escape'),'')`);
      else parts.push(`coalesce(${col}::text,'')`);
    }
    out += `${table}: ${psql(`select string_agg(concat_ws('¦', ${parts.join(', ')}), E'\\n') from "${table}"`)}\n`;
  }
  return out;
}

/** How Postgres's `encode(bytea,'escape')` spells these bytes: printable as they are, else octal. */
function pgEscape(bytes: Buffer): string {
  let out = '';
  for (const b of bytes)
    out +=
      b >= 0x20 && b <= 0x7e && b !== 0x5c
        ? String.fromCharCode(b)
        : `\\${b.toString(8).padStart(3, '0')}`;
  return out;
}

/**
 * The plaintext canary (plan step 9, "Prove it"): two browsers chat, and a unique random string
 * goes out as a message, as the text of a reply's quote, and as a photo's file name, with an
 * unusual emoji for a reaction. None of it may appear in any column of any table, or in either
 * direction of the WebSocket. If the encryption, the padding or the payloads leaked anywhere, this
 * would find the string. Chromium and Firefox both run it.
 */
test('plaintext never reaches the database or the socket', async ({ browser }) => {
  test.setTimeout(120_000);
  const viewport = { width: 1100, height: 760 };
  const aCtx = await browser.newContext({ viewport });
  const bCtx = await browser.newContext({ viewport });
  const aPage = await aCtx.newPage();
  const bPage = await bCtx.newPage();

  // Everything the socket carries, both ways, from both browsers. Attached before signing in, so
  // the first connection (opened during sign-in) is watched too.
  const frames: string[] = [];
  const watch = (page: Page) =>
    page.on('websocket', (ws) => {
      ws.on('framesent', (f) => frames.push(String(f.payload)));
      ws.on('framereceived', (f) => frames.push(String(f.payload)));
    });
  watch(aPage);
  watch(bPage);

  const a = { page: aPage, username: unique('alice') };
  const b = { page: bPage, username: unique('bob') };
  await signUp(aPage, a.username);
  await signUp(bPage, b.username);
  await startDirect(a, b);

  const secret = `s9canary${randomBytes(9).toString('hex')}`;
  const emoji = '🫧';
  const photoName = `jessdek-${secret}.jpg`;
  const photoPath = join(tmpdir(), photoName);
  copyFileSync(PHOTO, photoPath);

  try {
    // 1. The string as a message.
    await send(a.page, secret);
    await expect(log(a.page).getByText(secret).first()).toBeVisible();

    // 2. The same string as the text of a reply's quote (the quote is the message above).
    const original = row(a.page, secret);
    await original.hover();
    await original.getByRole('button', { name: 'Reply' }).click();
    await expect(a.page.locator('[data-reply-bar]')).toContainText(secret);
    await send(a.page, 'quoted above');
    await expect(a.page.locator('[data-reply-bar]')).toHaveCount(0);

    // 3. The same string as a photo's file name.
    await attach(a.page, photoPath);
    await a.page.getByRole('button', { name: 'Send message' }).click();
    await expect(log(a.page).getByText('Sent').last()).toBeVisible();

    // Bob receives all of it: it really is stored and delivered.
    await b.page.getByRole('link', { name: new RegExp(a.username) }).click();
    await expect(log(b.page).getByText(secret).first()).toBeVisible();
    await expect(log(b.page).getByText('quoted above')).toBeVisible();
    await expect(log(b.page).locator('button[data-phase]').first()).toHaveAttribute(
      'data-phase',
      'ready',
      { timeout: 30_000 },
    );

    // 4. An unusual emoji for a reaction (on the reply, whose row is unambiguous).
    const target = row(a.page, 'quoted above');
    await target.hover();
    await target.getByRole('button', { name: 'React', exact: true }).click();
    await a.page.getByRole('button', { name: 'More reactions' }).click();
    await a.page.getByPlaceholder('Search emoji').fill('bubbles');
    await a.page.locator(`[data-emoji="${emoji}"]`).first().click();
    await expect(target.locator('[data-reaction-chips]')).toContainText(emoji);
    await expect(log(b.page).locator('[data-reaction-chips]').first()).toContainText(emoji, {
      timeout: 15_000,
    });
  } finally {
    rmSync(photoPath, { force: true });
  }

  // Nothing of it is in the database: not the string, not the emoji, raw, base64 or byte-escaped.
  const dump = dumpDatabase();
  expect(dump).toContain('Message:'); // the dump really read the tables
  const needles = [
    secret,
    Buffer.from(secret).toString('base64'),
    emoji,
    Buffer.from(emoji).toString('base64'),
    pgEscape(Buffer.from(emoji)),
  ];
  for (const needle of needles) expect(dump).not.toContain(needle);

  // And nothing of it went over the socket, either way.
  const socket = frames.join('\n');
  expect(socket).not.toContain(secret);
  expect(socket).not.toContain(emoji);
  expect(socket.length).toBeGreaterThan(0); // the capture really saw traffic

  await aCtx.close();
  await bCtx.close();
});

/**
 * The same for Roulette (CRYPTO.md §5): what two strangers say is in no table and on no socket, until
 * one of them chooses to send it along with a report. The report is also the control: the same
 * search does find the string once it's there.
 */
test('Roulette text reaches the server only in a report', async ({ browser }) => {
  const frames: string[] = [];
  const pages: Page[] = [];
  for (let i = 0; i < 2; i++) {
    const page = await (await browser.newContext()).newPage();
    page.on('websocket', (ws) => {
      ws.on('framesent', (f) => frames.push(String(f.payload)));
      ws.on('framereceived', (f) => frames.push(String(f.payload)));
    });
    await startRoulette(page);
    pages.push(page);
  }
  const [a, b] = pages as [Page, Page];
  await meet(a, b);
  const secret = `r5canary${randomBytes(9).toString('hex')}`;
  await say(a, secret);
  await expect(log(b).getByText(secret)).toBeVisible();

  const needles = [secret, Buffer.from(secret).toString('base64')];
  for (const needle of needles) expect(dumpDatabase()).not.toContain(needle);
  const socket = frames.join('\n');
  expect(socket).toContain('"matched"'); // the capture really saw this socket
  for (const needle of needles) expect(socket).not.toContain(needle);

  await b.getByRole('button', { name: 'Report' }).click();
  await b.getByRole('radio', { name: 'Something else' }).check();
  await b.getByRole('button', { name: 'Send report' }).click();
  await expect(b.getByText('Report sent')).toBeVisible();
  expect(dumpDatabase()).toContain(secret);

  for (const page of pages) await page.context().close();
});
