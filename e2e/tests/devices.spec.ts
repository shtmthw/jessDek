import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { e2eDatabaseUrl, runSql } from '../server';
import { attach, createGroup, signUp, startDirect, unique } from './helpers';

/**
 * Device keys (CNSA_PLAN.md phases C1 and C2): photos and videos only move between devices that
 * trust each other, and people decide which devices to trust on the screens: the banner in a chat,
 * the codes on a card and in Group info, and Settings → Your devices. Nothing here writes to the
 * trust store: reading it (IndexedDB `jessdek-device`) is only to check what a browser decided.
 */
const PHOTO = fileURLToPath(new URL('../fixtures/photo-gps.jpg', import.meta.url));
const CLIP = fileURLToPath(new URL('../fixtures/clip.webm', import.meta.url));

const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
const tile = (page: Page) => log(page).locator('button[data-phase]').first();
const conversationLink = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name });
const banner = (page: Page) => page.getByRole('region', { name: 'New device' });
const warning = (page: Page) => page.getByRole('region', { name: 'Device warning' });
const sendNow = (page: Page) => page.getByRole('button', { name: 'Send message' }).click();
const row = (page: Page, deviceId: string) => page.locator(`[data-device="${deviceId}"]`);

async function browserFor(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  return { context, page: await context.newPage() };
}

async function signIn(page: Page, username: string) {
  await page.goto('/');
  await page.getByLabel('Username or email').fill(username);
  await page.getByLabel('Password', { exact: true }).fill('test-password-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible();
}

/** What a browser's trust store says about `userId`'s devices: deviceId → state. */
function trustOf(page: Page, userId: string) {
  return page.evaluate(async (uid) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('jessdek-device');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = await new Promise<{ people: Record<string, Record<string, { state: string }>> }[]>(
      (resolve) => {
        const req = db.transaction('trust').objectStore('trust').getAll();
        req.onsuccess = () => resolve(req.result);
      },
    );
    db.close();
    const people = all[0]?.people[uid] ?? {};
    return Object.fromEntries(Object.entries(people).map(([id, d]) => [id, d.state]));
  }, userId);
}

/** This browser's own device id (IndexedDB), and its user id. */
function ownDevice(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('jessdek-device');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const all = await new Promise<{ userId: string; deviceId: string }[]>((resolve) => {
      const req = db.transaction('identity').objectStore('identity').getAll();
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return all[0] ? { userId: all[0].userId, deviceId: all[0].deviceId } : null;
  });
}

/** `me` as the server sees it for a request carrying this session cookie and nothing else. */
async function meWith(page: Page, token: string): Promise<unknown> {
  const res = await page.request.post('/graphql', {
    headers: {
      'content-type': 'application/json',
      cookie: `rt_session=${token}`,
      origin: new URL(page.url()).origin,
    },
    data: { query: '{ me { id } }' },
  });
  return ((await res.json()) as { data?: { me: unknown } }).data?.me ?? null;
}

/** The 30-digit code shown in a group with that accessible name. */
async function codeIn(scope: Page | Locator, name: string | RegExp): Promise<string> {
  const group = scope.getByRole('group', { name });
  await expect(group).toBeVisible();
  const code = await group.getAttribute('data-code');
  expect(code).toMatch(/^(\d{5} ){5}\d{5}$/);
  return code!;
}

/** Signs up two people and starts a chat; Alice is in it, Bob is on his chat list. */
async function twoPeople(browser: Browser) {
  const alice = await browserFor(browser);
  const bob = await browserFor(browser);
  const a = { page: alice.page, username: unique('alice'), context: alice.context };
  const b = { page: bob.page, username: unique('bob'), context: bob.context };
  await signUp(a.page, a.username);
  await signUp(b.page, b.username);
  await expect.poll(() => ownDevice(a.page)).not.toBeNull();
  await expect.poll(() => ownDevice(b.page)).not.toBeNull();
  await startDirect(a, b);
  const aliceId = (await ownDevice(a.page))!.userId;
  const bobId = (await ownDevice(b.page))!.userId;
  // Each browser looked at the other when the chat opened, before any photo needed it.
  await expect.poll(() => trustOf(a.page, bobId)).not.toEqual({});
  await expect.poll(() => trustOf(b.page, aliceId)).not.toEqual({});
  return { a, b, aliceId, bobId };
}

test('a new device gets no photos until it is approved in the banner, and a removed one is refused', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const alice = await browserFor(browser);
  const bob1 = await browserFor(browser);
  const a = { page: alice.page, username: unique('alice') };
  const b = { page: bob1.page, username: unique('bob') };
  await signUp(a.page, a.username);
  await signUp(b.page, b.username);
  await expect.poll(() => ownDevice(a.page)).not.toBeNull();
  await expect.poll(() => ownDevice(b.page)).not.toBeNull();
  const bobId = (await ownDevice(b.page))!.userId;
  await startDirect(a, b);

  // First sight happens when the chat opens, before any photo is sent: Bob's device is trusted
  // and nothing asks Alice about it.
  const first = (await ownDevice(b.page))!.deviceId;
  await expect.poll(() => trustOf(a.page, bobId)).toEqual({ [first]: 'trusted' });
  await expect(banner(a.page)).toHaveCount(0);

  // Control: the photo arrives.
  await attach(a.page, PHOTO);
  await sendNow(a.page);
  await expect(log(a.page).getByText('Sent')).toBeVisible();
  await conversationLink(b.page, new RegExp(a.username)).click();
  await expect(tile(b.page)).toHaveAttribute('data-phase', 'ready', { timeout: 30_000 });

  // Bob signs out (his device key is removed) and back in elsewhere: a new device.
  await b.page.getByRole('link', { name: 'Settings' }).click();
  await b.page.getByRole('button', { name: 'Sign out' }).click();
  await b.page.getByRole('button', { name: 'Sign out' }).last().click();
  await expect(b.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await bob1.context.close();

  const bob2 = await browserFor(browser);
  await signIn(bob2.page, b.username);
  await expect.poll(() => ownDevice(bob2.page)).not.toBeNull();
  const second = (await ownDevice(bob2.page))!.deviceId;
  expect(second).not.toBe(first);
  await conversationLink(bob2.page, new RegExp(a.username)).click();

  // Alice's chat asks about it, in so many words, and serves it nothing.
  await expect(banner(a.page)).toContainText(`${b.username} has a new device`);
  await expect(banner(a.page)).toContainText(
    'Messages, photos and videos won’t go to it until you approve.',
  );
  await expect.poll(() => trustOf(a.page, bobId)).toMatchObject({ [second]: 'pending' });
  await bob2.page.waitForTimeout(4_000);
  // Messages are sealed to the devices there were when they were sent: the earlier photo is not
  // for this one, approved or not, so there is no tile at all.
  await expect(tile(bob2.page)).toHaveCount(0);
  await expect(
    log(bob2.page).getByText('Sent before this device was set up').first(),
  ).toBeVisible();

  // Approved in the banner: a photo sent now arrives.
  await banner(a.page).getByRole('button', { name: 'Approve' }).click();
  await expect(banner(a.page)).toHaveCount(0);
  await expect.poll(() => trustOf(a.page, bobId)).toMatchObject({ [second]: 'trusted' });
  await attach(a.page, PHOTO);
  await sendNow(a.page);
  await bob2.page.reload();
  await conversationLink(bob2.page, new RegExp(a.username)).click();
  await expect(tile(bob2.page)).toHaveAttribute('data-phase', 'ready', { timeout: 30_000 });

  // That device is removed (as from Settings on another of Bob's devices): its browser is signed
  // out and wiped, its key is refused everywhere, and signing in again makes a new device that
  // Alice's chat holds back again.
  await bob2.page.evaluate(async (id) => {
    await fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'mutation($id: ID!) { removeDevice(id: $id) }',
        variables: { id },
      }),
    });
  }, second);
  await expect(bob2.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible({
    timeout: 20_000,
  });
  await expect.poll(() => ownDevice(bob2.page), { timeout: 20_000 }).toBeNull();
  await signIn(bob2.page, b.username);
  await expect.poll(() => ownDevice(bob2.page)).not.toBeNull();
  const third = (await ownDevice(bob2.page))!.deviceId;
  expect(third).not.toBe(second);
  await conversationLink(bob2.page, new RegExp(a.username)).click();
  await expect
    .poll(() => trustOf(a.page, bobId), { timeout: 20_000 })
    .toMatchObject({
      [third]: 'pending',
    });
  await expect(banner(a.page)).toContainText(`${b.username} has a new device`);

  // A video sent now: this device can't read it (it's pending), so nothing of it is shown.
  await attach(a.page, CLIP);
  await expect(a.page.getByRole('list', { name: 'Attachments' }).getByText('0:02')).toBeVisible();
  await sendNow(a.page);
  await expect(log(a.page).getByText('Sent').last()).toBeVisible();
  const pictures = log(bob2.page).locator('img[src^="blob:"]');
  await bob2.page.waitForTimeout(4_000);
  // None: signing that browser out wiped the photo it had, and nothing sent now is for it yet.
  await expect(pictures).toHaveCount(0);
  await expect(log(bob2.page).getByText('0:02')).toHaveCount(0);
  await banner(a.page).getByRole('button', { name: 'Approve' }).click();
  await expect(banner(a.page)).toHaveCount(0);
  // Once approved, a photo and a video sent after it arrive, with the video's poster.
  await attach(a.page, PHOTO);
  await sendNow(a.page);
  await attach(a.page, CLIP);
  await expect(a.page.getByRole('list', { name: 'Attachments' }).getByText('0:02')).toBeVisible();
  await sendNow(a.page);
  await bob2.page.reload();
  await conversationLink(bob2.page, new RegExp(a.username)).click();
  await expect(pictures).toHaveCount(2, { timeout: 30_000 });
  await alice.context.close();
  await bob2.context.close();
});

test('a new device on the other side: compare codes, the photo says why it waits, and approving brings it', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const { a, b } = await twoPeople(browser);

  // Alice signs in on a second browser: her first one is told, and she sends a photo from the new
  // one (only that device has it).
  const alice2 = await browserFor(browser);
  await signIn(alice2.page, a.username);
  await expect.poll(() => ownDevice(alice2.page)).not.toBeNull();
  await expect(a.page.getByText('New device on your account')).toBeVisible();
  await conversationLink(alice2.page, new RegExp(b.username)).click();
  await attach(alice2.page, PHOTO);
  await sendNow(alice2.page);
  await expect(log(alice2.page).getByText('Sent')).toBeVisible();

  // Bob opens the chat: a banner, and the photo says why it isn't coming.
  await conversationLink(b.page, new RegExp(a.username)).click();
  await expect(banner(b.page)).toContainText(`${a.username} has a new device`);
  await expect(banner(b.page)).toContainText(/added (just now|\d+ min ago)/);
  // Until then the photo can't be read at all: it says whose device to approve, and shows no tile.
  await expect(tile(b.page)).toHaveCount(0);
  await expect(
    log(b.page).getByText(`Approve ${a.username}’s new device to read this`),
  ).toBeVisible();

  // Compare code: both codes, and the new device's is what Alice's own Settings shows for it.
  await banner(b.page).getByRole('button', { name: 'Compare code' }).click();
  const dialog = b.page.getByRole('dialog', { name: 'Compare codes' });
  const theirs = await codeIn(dialog, `${a.username}’s device code`);
  const mine = await codeIn(dialog, 'Your device code');
  expect(theirs).not.toBe(mine);
  await alice2.page.getByRole('link', { name: 'Settings' }).click();
  expect(await codeIn(alice2.page, 'This device’s code')).toBe(theirs);

  // They match: approve from the dialog. The photo arrives without a reload.
  await dialog.getByRole('button', { name: /They match/ }).click();
  await expect(dialog).toBeHidden();
  await expect(banner(b.page)).toHaveCount(0);
  await expect(tile(b.page)).toHaveAttribute('data-phase', 'ready', { timeout: 30_000 });

  // The "Your device" code Bob was shown is the one in his own Settings.
  await b.page.getByRole('link', { name: 'Settings' }).click();
  expect(await codeIn(b.page, 'This device’s code')).toBe(mine);
  await a.context.close();
  await b.context.close();
  await alice2.context.close();
});

test('"Not now" puts the banner off until reload, and Reject keeps a device out', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { a, b, aliceId } = await twoPeople(browser);
  await conversationLink(b.page, new RegExp(a.username)).click();
  await expect(b.page.getByRole('region', { name: /Chat with/ })).toBeVisible();

  // Alice signs in elsewhere while Bob is looking: the banner comes up live.
  const alice2 = await browserFor(browser);
  await signIn(alice2.page, a.username);
  await expect.poll(() => ownDevice(alice2.page)).not.toBeNull();
  const second = (await ownDevice(alice2.page))!.deviceId;
  await expect(banner(b.page)).toContainText(`${a.username} has a new device`);

  // Not now: gone from the chat, nothing decided.
  await banner(b.page).getByRole('button', { name: 'Not now' }).click();
  await expect(banner(b.page)).toHaveCount(0);
  expect(await trustOf(b.page, aliceId)).toMatchObject({ [second]: 'pending' });

  // A reload brings it back.
  await b.page.reload();
  await expect(banner(b.page)).toContainText(`${a.username} has a new device`);

  // Reject, from the menu: it stays out, reload or not.
  await banner(b.page)
    .getByRole('button', { name: /^More for/ })
    .click();
  await b.page.getByRole('menuitem', { name: 'Reject this device' }).click();
  await expect(banner(b.page)).toHaveCount(0);
  await expect.poll(() => trustOf(b.page, aliceId)).toMatchObject({ [second]: 'rejected' });
  await b.page.reload();
  await expect(b.page.getByRole('region', { name: /Chat with/ })).toBeVisible();
  await b.page.waitForTimeout(1_500); // a banner, if it were coming, would be here by now
  await expect(banner(b.page)).toHaveCount(0);

  // It can still be approved after all, from the codes on Alice's card.
  await b.page.getByRole('button', { name: /see their card/ }).click();
  await b.page.getByRole('button', { name: /Device codes/ }).click();
  const codes = b.page.getByRole('dialog', { name: new RegExp(`device codes$`) });
  await expect(codes.getByText('Rejected')).toBeVisible();
  await codes.getByRole('button', { name: 'Approve after all' }).click();
  await expect(codes.getByText('Approved').first()).toBeVisible();
  await expect.poll(() => trustOf(b.page, aliceId)).toMatchObject({ [second]: 'trusted' });
  await a.context.close();
  await b.context.close();
  await alice2.context.close();
});

test('a device whose key changed is blocked, with a warning and no way to approve it', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { a, b, bobId } = await twoPeople(browser);
  const bobDevice = (await ownDevice(b.page))!.deviceId;
  await expect.poll(() => trustOf(a.page, bobId)).toEqual({ [bobDevice]: 'trusted' });

  // The server lists Bob's device under another key (it can't happen honestly: ids aren't reused).
  // 2592 bytes like a real ML-DSA-87 key, ending in this device's own 16 so it's unique (keys are,
  // and the database is shared by every browser's run of this test).
  runSql(
    e2eDatabaseUrl,
    `UPDATE "Device" SET "publicKey" = decode(repeat('ab', 2576) || md5('${bobDevice}'), 'hex') WHERE id = '${bobDevice}';`,
  );

  // Alice's next look at the chat sees it.
  await a.page.reload();
  await expect(warning(a.page)).toContainText(`A device of ${b.username}’s changed its key`);
  await expect(warning(a.page)).toContainText('never go to or from it');
  await expect(warning(a.page).getByRole('button')).toHaveCount(0);
  await expect(banner(a.page)).toHaveCount(0);

  // Nothing offers to approve it, on the card either.
  await a.page.getByRole('button', { name: /see their card/ }).click();
  await a.page.getByRole('button', { name: /Device codes/ }).click();
  const codes = a.page.getByRole('dialog', { name: /device codes$/ });
  await expect(codes.getByText('Key changed · blocked')).toBeVisible();
  await expect(codes.getByRole('button', { name: /Approve|Reject/ })).toHaveCount(0);
  await closeCardAndCodes(a.page);

  // And it really is refused: a photo from Alice never goes to that device.
  await attach(a.page, PHOTO);
  await sendNow(a.page);
  await expect(log(a.page).getByText('Sent')).toBeVisible();
  await conversationLink(b.page, new RegExp(a.username)).click();
  await b.page.waitForTimeout(5_000);
  await expect(tile(b.page)).toHaveCount(0);
  await a.context.close();
  await b.context.close();
});

test('the codes on a card and in Group info are the ones in each person’s Settings', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const { a, b } = await twoPeople(browser);
  await b.page.getByRole('link', { name: 'Settings' }).click();
  const bobsCode = await codeIn(b.page, 'This device’s code');

  // On Bob's card, from the chat.
  await a.page.getByRole('button', { name: /see their card/ }).click();
  await a.page.getByRole('button', { name: /Device codes/ }).click();
  const codes = a.page.getByRole('dialog', { name: /device codes$/ });
  await expect(codes.getByText('Approved')).toBeVisible();
  expect(await codeIn(codes, /device code, added/)).toBe(bobsCode);
  await closeCardAndCodes(a.page);

  // And in a group's member list.
  await createGroup({ page: a.page, username: a.username }, 'Trio', [
    { page: b.page, username: b.username },
  ]);
  await a.page.getByRole('button', { name: 'Chat options' }).click();
  await a.page.getByRole('menuitem', { name: 'Group info' }).click();
  await a.page.getByRole('button', { name: new RegExp(`Options for ${b.username}`) }).click();
  await a.page.getByRole('menuitem', { name: 'Device codes' }).click();
  const groupCodes = a.page.getByRole('dialog', { name: /device codes$/ });
  expect(await codeIn(groupCodes, /device code, added/)).toBe(bobsCode);
  await a.context.close();
  await b.context.close();
});

/** Closes the codes dialog and the card under it, one at a time. */
async function closeCardAndCodes(page: Page) {
  const codes = page.getByRole('dialog', { name: /device codes$/ });
  await codes.getByRole('button', { name: 'Close' }).click();
  await expect(codes).toBeHidden();
  const card = page.getByRole('dialog', { name: /’s card$/ });
  await card.getByRole('button', { name: 'Close' }).click();
  await expect(card).toBeHidden();
}

test('Settings → Your devices: this device, another, approving, removing, and signing out', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const alice1 = await browserFor(browser);
  const username = unique('alice');
  await signUp(alice1.page, username);
  await expect.poll(() => ownDevice(alice1.page)).not.toBeNull();
  const first = (await ownDevice(alice1.page))!.deviceId;

  // Just this device, marked, with the code others compare.
  await alice1.page.getByRole('link', { name: 'Settings' }).click();
  const list = alice1.page.getByRole('list', { name: 'Your devices' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(row(alice1.page, first)).toContainText('This device');
  await expect(row(alice1.page, first)).toContainText('You’re here');
  await expect(row(alice1.page, first)).toContainText(/Added (just now|\d+ min ago) · Active now/);
  const firstCode = await codeIn(alice1.page, 'This device’s code');

  // Signing in elsewhere: a toast, and the list grows by itself.
  const alice2 = await browserFor(browser);
  await signIn(alice2.page, username);
  await expect.poll(() => ownDevice(alice2.page)).not.toBeNull();
  const second = (await ownDevice(alice2.page))!.deviceId;
  await expect(alice1.page.getByText('New device on your account')).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(row(alice1.page, second)).toContainText('Another device');
  await expect(row(alice1.page, second)).toContainText('Not approved yet');

  // Its code, compared with what that device shows for itself.
  await row(alice1.page, second).getByRole('button', { name: 'Show code' }).click();
  const secondCode = await codeIn(row(alice1.page, second), 'Code of another device');
  await alice2.page.getByRole('link', { name: 'Settings' }).click();
  expect(await codeIn(alice2.page, 'This device’s code')).toBe(secondCode);
  expect(secondCode).not.toBe(firstCode);
  // …and the other way round.
  await row(alice2.page, first).getByRole('button', { name: 'Show code' }).click();
  expect(await codeIn(row(alice2.page, first), 'Code of another device')).toBe(firstCode);

  // Approve it.
  await row(alice1.page, second).getByRole('button', { name: 'Approve' }).click();
  await expect(row(alice1.page, second)).toContainText('Approved');

  // Remove it: it goes from the list, and that browser is signed out and wiped for good.
  const saved = (await alice2.context.cookies()).find((c) => c.name === 'rt_session')!;
  expect(saved).toBeDefined();
  await row(alice1.page, second).getByRole('button', { name: 'Remove this other device' }).click();
  await expect(row(alice1.page, second)).toContainText('Its browser is signed out');
  await row(alice1.page, second).getByRole('button', { name: 'Remove device' }).click();
  await expect(row(alice1.page, second)).toHaveCount(0);
  await expect(alice2.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible({
    timeout: 20_000,
  });
  await expect.poll(() => ownDevice(alice2.page), { timeout: 20_000 }).toBeNull();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  // A copy of its cookie, replayed, gets nothing.
  expect(await meWith(alice2.page, saved.value)).toBeNull();

  // Removing this device is signing out.
  await row(alice1.page, first).getByRole('button', { name: 'Remove this device' }).click();
  await expect(row(alice1.page, first)).toContainText('signs you out');
  await row(alice1.page, first)
    .getByRole('button', { name: /Remove and sign out/ })
    .click();
  await expect(alice1.page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  await alice1.context.close();
  await alice2.context.close();
});

test('the toast for a new device of your own opens Settings → Your devices', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const alice1 = await browserFor(browser);
  const username = unique('alice');
  await signUp(alice1.page, username);
  await expect.poll(() => ownDevice(alice1.page)).not.toBeNull();
  const alice2 = await browserFor(browser);
  await signIn(alice2.page, username);
  await expect(alice1.page.getByText('New device on your account')).toBeVisible();
  await alice1.page.getByRole('button', { name: 'Review' }).click();
  await expect(alice1.page).toHaveURL(/\/settings#devices$/);
  await expect(alice1.page.getByRole('heading', { name: 'Your devices' })).toBeInViewport();
  await alice1.context.close();
  await alice2.context.close();
});
