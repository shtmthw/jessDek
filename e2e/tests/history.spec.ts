import { expect, test, type Browser, type Page } from '@playwright/test';
import { newUser, send, startDirect, unique } from './helpers';

/**
 * History on a new device (CRYPTO.md §3, message encryption step 11). A browser you sign in on
 * wasn't sealed the older epochs, so it reads nothing of the past on its own. One of your own other
 * online devices that holds an epoch key re-wraps it for the new device and signs the envelope; the
 * new device trusts it only from one of its own trusted devices, and checks the key against the
 * commitment the epoch's sender signed. Before the new device is approved, the history reads as
 * "Sent before this device was set up"; after, it opens.
 */
const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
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

/** This browser's own device id and user id (IndexedDB `jessdek-device`). */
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

test('a new device reads the history its own other device re-wraps, once approved', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const alice = await newUser(browser, unique('alice'));
  const bob1 = await newUser(browser, unique('bob'));
  await startDirect(alice, bob1);

  // Alice sends something Bob's first device reads and holds the key for.
  const secret = `history${Math.random().toString(36).slice(2, 8)}`;
  await send(alice.page, secret);
  await expect(log(alice.page).getByText(secret)).toBeVisible();
  await bob1.page.getByRole('link', { name: new RegExp(alice.username) }).click();
  await expect(log(bob1.page).getByText(secret)).toBeVisible();

  const bobId = (await ownDevice(bob1.page))!.userId;

  // Bob signs in on a second browser: a new device that was never sealed Alice's epoch.
  const bob2 = await browserFor(browser);
  await signIn(bob2.page, bob1.username);
  await expect.poll(() => ownDevice(bob2.page)).not.toBeNull();
  const second = (await ownDevice(bob2.page))!.deviceId;

  // It reads nothing of the past yet: no device has re-wrapped the key for it.
  await bob2.page.getByRole('link', { name: new RegExp(alice.username) }).click();
  await expect(log(bob2.page).getByText('Sent before this device was set up').first()).toBeVisible({
    timeout: 30_000,
  });
  expect(await log(bob2.page).getByText(secret).count()).toBe(0);

  // Bob's first device approves the new one, so it will answer a history request from it.
  await bob1.page.getByRole('link', { name: 'Settings' }).click();
  await expect
    .poll(() => trustOf(bob1.page, bobId), { timeout: 20_000 })
    .toMatchObject({ [second]: 'pending' });
  await row(bob1.page, second).getByRole('button', { name: 'Approve' }).click();
  await expect(row(bob1.page, second)).toContainText('Approved');

  // Reloaded, the new device asks its own other device and reads the history.
  await bob2.page.reload();
  await bob2.page.getByRole('link', { name: new RegExp(alice.username) }).click();
  await expect(log(bob2.page).getByText(secret)).toBeVisible({ timeout: 30_000 });

  await alice.context.close();
  await bob1.context.close();
  await bob2.context.close();
});
