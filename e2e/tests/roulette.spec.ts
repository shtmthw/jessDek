import { expect, test, type Page } from '@playwright/test';
import { newUser, unique } from './helpers';
import { meet, messageBox, say, startRoulette } from './roulette';

const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click();

test('a guest and a member meet, chat, play a whole game and move on', async ({ browser }) => {
  const { page: member, username } = await newUser(browser, unique('mia'));
  const guest = await (await browser.newContext()).newPage();
  await member.getByRole('link', { name: 'Roulette' }).click();
  await startRoulette(member);
  await expect(member.getByText('1 person here right now: you')).toBeVisible();
  await startRoulette(guest);
  await meet(guest, member);

  await say(guest, 'hello, stranger');
  await expect(log(member).getByText('hello, stranger')).toBeVisible();
  await say(member, 'hi! https://example.com');
  await expect(log(guest).getByText('hi! https://example.com')).toBeVisible();
  await expect(guest.locator('[data-bubble] a')).toHaveCount(0);
  // A random name, and nothing that says who the member is.
  await expect(guest.locator('body')).not.toContainText(username);

  await guest.getByRole('button', { name: 'Play a game' }).click();
  await guest.getByRole('button', { name: /^Four in a row/ }).click();
  await press(member, 'Play');
  // The invited person begins, and builds a column the other never blocks.
  for (let i = 0; i < 4; i++) {
    await member.getByRole('button', { name: /^Column 1:/ }).click();
    if (i < 3) await guest.getByRole('button', { name: /^Column 2:/ }).click();
  }
  await expect(member.getByText('You won!')).toBeVisible();
  await expect(guest.getByText('They won')).toBeVisible();

  await press(guest, 'Next');
  await expect(member.getByText('They left')).toBeVisible();
  await expect(log(member).getByText('hello, stranger')).toBeVisible(); // still readable
  await expect(guest.getByText('Looking for someone…')).toBeVisible();
  await press(member, 'Next');
  await expect(member.getByText('2 people here right now')).toBeVisible();
  // They've just met, so they aren't matched again.
  await expect(messageBox(member)).toHaveCount(0);

  await member.context().close();
  await guest.context().close();
});

test('a second tab takes over from the first', async ({ browser }) => {
  const context = await browser.newContext();
  const [first, second] = [await context.newPage(), await context.newPage()];
  await startRoulette(first);
  await expect(first.getByText('Looking for someone…')).toBeVisible();
  await startRoulette(second);
  await expect(first.getByText('Roulette is open in another tab now.')).toBeVisible();
  await expect(second.getByText('1 person here right now: you')).toBeVisible();
  await context.close();
});

test('reporting ends the chat, and the other only sees that you left', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  await startRoulette(a);
  await startRoulette(b);
  await meet(a, b);
  await say(b, 'something unpleasant');
  await expect(log(a).getByText('something unpleasant')).toBeVisible();
  await a.getByRole('button', { name: 'Report' }).click();
  await expect(a.getByRole('list', { name: 'Messages that will be sent' })).toContainText(
    'something unpleasant',
  );
  await a.getByRole('radio', { name: 'Threats or harassment' }).check();
  await press(a, 'Send report');
  await expect(a.getByText('Report sent')).toBeVisible();
  await expect(b.getByText('They left')).toBeVisible();
  await expect(b.locator('body')).not.toContainText(/reported/i);
  await a.context().close();
  await b.context().close();
});
