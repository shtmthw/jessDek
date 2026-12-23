import { expect, type Page } from '@playwright/test';

/** Playing Roulette in a browser, for the tests that need it. */

export const messageBox = (page: Page) => page.getByRole('textbox', { name: 'Message' });

/** Opens Roulette, signed in or not, and waits in the line. */
export async function startRoulette(page: Page) {
  await page.goto('/roulette');
  const adult = page.getByRole('checkbox', { name: 'I’m 18 or over' });
  await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeVisible();
  if (!(await adult.isChecked())) await page.getByText('I’m 18 or over').click();
  await page.getByRole('button', { name: 'Start', exact: true }).click();
}

/** Both are in the same chat. */
export async function meet(a: Page, b: Page) {
  await expect(messageBox(a)).toBeVisible({ timeout: 15_000 });
  await expect(messageBox(b)).toBeVisible({ timeout: 15_000 });
}

export async function say(page: Page, text: string) {
  await messageBox(page).fill(text);
  await page.getByRole('button', { name: 'Send message' }).click();
}
