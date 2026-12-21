import { expect, test } from '@playwright/test';
import { signUp, unique } from './helpers';

test('validates the form and reports a wrong password', async ({ page }) => {
  const name = unique('dana');
  await signUp(page, name);

  await page.getByRole('link', { name: /@/ }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();

  // Client-side validation
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('Enter your username or email')).toBeVisible();

  // Wrong password: the server's message is shown, with no hint about which part was wrong
  await page.getByLabel('Username or email').fill(name);
  await page.getByLabel('Password', { exact: true }).fill('wrong-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Incorrect username/email or password');

  // Correct password signs back in
  await page.getByLabel('Password', { exact: true }).fill('test-password-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible();
});

test('rejects a username that is already taken', async ({ page, browser }) => {
  const name = unique('erin');
  await signUp(page, name);
  const other = await browser.newContext();
  const p = await other.newPage();
  await p.goto('/');
  await p.getByRole('tab', { name: 'Sign up' }).click();
  await p.getByLabel('Username').fill(name);
  await p.getByLabel('Email').fill('different@example.com');
  await p.getByLabel('Password', { exact: true }).fill('test-password-1');
  await p.getByRole('button', { name: 'Create account' }).click();
  await expect(p.getByText('That username is taken')).toBeVisible();
  await other.close();
});

test('greets a new account once, and never again', async ({ page }) => {
  const name = unique('wren');
  // signUp waits for the welcome and closes it.
  await signUp(page, name);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Welcome to jessDek' })).toHaveCount(0);

  // Not on the next sign-in either.
  await page.getByRole('link', { name: /@/ }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Username or email').fill(name);
  await page.getByLabel('Password', { exact: true }).fill('test-password-1');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Welcome to jessDek' })).toHaveCount(0);
});

test('signing out ends the session on the server: a saved copy of the cookie gets nothing', async ({
  page,
  playwright,
}) => {
  const name = unique('ivy');
  await signUp(page, name);
  const saved = (await page.context().cookies()).find((c) => c.name === 'rt_session')!;
  expect(saved).toBeDefined();
  const origin = new URL(page.url()).origin;
  const me = async () => {
    // A fresh client with only that cookie, as someone who copied it would send it.
    const api = await playwright.request.newContext({ baseURL: origin });
    const res = await api.post('/graphql', {
      headers: { 'content-type': 'application/json', cookie: `rt_session=${saved.value}`, origin },
      data: { query: '{ me { username } }' },
    });
    const body = (await res.json()) as { data?: { me: { username: string } | null } };
    await api.dispose();
    return body.data?.me ?? null;
  };
  // Control: the copy works while the session is live.
  expect(await me()).toEqual({ username: name });

  await page.getByRole('link', { name: /@/ }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible();
  expect(await me()).toBeNull();
});

test('a guest gets a random name, avatar and a filled-in card', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Continue as guest' }).click();
  await expect(page.getByRole('dialog', { name: 'Welcome to jessDek' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('heading', { name: 'Chats' })).toBeVisible();

  const me = await page.evaluate(async () => {
    const res = await fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ me { username displayName avatar } }' }),
    });
    return (await res.json()).data.me as { username: string; displayName: string; avatar: string };
  });
  expect(me.username).toMatch(/^[a-z]+_[a-z]+\d{4}$/);
  expect(me.displayName).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
  expect(me.avatar).toBeTruthy();

  const card = await page.evaluate(async (username) => {
    const res = await fetch('/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($u: String!) { card(username: $u) { recipe } }',
        variables: { u: username },
      }),
    });
    return (await res.json()).data.card as { recipe: string };
  }, me.username);
  const recipe = JSON.parse(card.recipe) as {
    about: string;
    interests: unknown[];
    stickers: unknown[];
  };
  expect(recipe.about.length).toBeGreaterThan(0);
  expect(recipe.interests.length).toBeGreaterThanOrEqual(3);
  expect(recipe.stickers.length).toBeGreaterThanOrEqual(2);
});
