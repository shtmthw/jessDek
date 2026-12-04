import { networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { attach, signUp, startDirect, unique } from './helpers';

/**
 * Every photo and video transfer is sealed by the post-quantum layer
 * (apps/web/src/features/media/secure.ts): these tests look at what actually crosses the wire.
 */
const PHOTO = fileURLToPath(new URL('../fixtures/photo-gps.jpg', import.meta.url));

/**
 * The app at this machine's network address. Unlike localhost, plain http:// there is not a secure
 * context, so the page has no WebCrypto: like a plain-HTTP deployment.
 */
function lanOrigin(): string | null {
  const ip = Object.values(networkInterfaces())
    .flat()
    .find((n) => n?.family === 'IPv4' && !n.internal)?.address;
  const base = test.info().project.use.baseURL;
  if (!ip || !base) return null;
  const url = new URL(base);
  url.hostname = ip;
  return url.origin;
}

const log = (page: Page) => page.getByRole('log', { name: 'Messages' });
const arrived = (page: Page, transport: 'p2p' | 'relay') =>
  log(page).locator(`button[data-phase="ready"][data-transport="${transport}"]`);
const conversationLink = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Conversations' }).getByRole('link', { name });

async function person(browser: Browser, name: string, baseURL?: string) {
  const context = await browser.newContext({
    viewport: { width: 1100, height: 760 },
    ...(baseURL ? { baseURL } : {}),
  });
  const page = await context.newPage();
  const chunks: string[] = [];
  page.on('request', (r) => {
    const m = /\/assets\/(secure|aes)-[^/]+\.js$/.exec(r.url());
    if (m) chunks.push(m[1]!);
  });
  const relayIn: Buffer[] = [];
  const relayOut: Buffer[] = [];
  const signaling: string[] = [];
  page.on('websocket', (ws) => {
    if (ws.url().includes('/media-relay')) {
      ws.on('framesent', (f) => relayOut.push(Buffer.from(f.payload as Buffer)));
      ws.on('framereceived', (f) => relayIn.push(Buffer.from(f.payload as Buffer)));
    } else ws.on('framesent', (f) => signaling.push(String(f.payload)));
  });
  await signUp(page, name);
  return { context, page, username: name, chunks, relayIn, relayOut, signaling };
}

const env = (page: Page) =>
  page.evaluate(() => ({ secure: isSecureContext, subtle: typeof crypto.subtle }));

test('a plain-HTTP tab and a secure one still talk, device to device', async ({ browser }) => {
  const lan = lanOrigin();
  test.skip(!lan, 'needs a non-loopback network address');
  const a = await person(browser, unique('alice'), lan!);
  const b = await person(browser, unique('bob'));
  expect(await env(a.page)).toEqual({ secure: false, subtle: 'undefined' });
  expect(await env(b.page)).toEqual({ secure: true, subtle: 'object' });

  await startDirect(a, b);
  await attach(a.page, PHOTO);
  await a.page.getByRole('button', { name: 'Send message' }).click();
  await expect(log(a.page).getByText('Sent')).toBeVisible();
  await conversationLink(b.page, /alice/i).click();
  await expect(arrived(b.page, 'p2p')).toBeVisible({ timeout: 30_000 });

  // The insecure holder sealed with the JS cipher, the secure requester opened with WebCrypto.
  expect(a.chunks).toEqual(expect.arrayContaining(['secure', 'aes']));
  expect(b.chunks).toContain('secure');
  expect(b.chunks).not.toContain('aes');
  await a.context.close();
  await b.context.close();
});

test('the relay only ever sees the handshake and ciphertext', async ({ browser }) => {
  const a = await person(browser, unique('alice'));
  const b = await person(browser, unique('bob'));
  await startDirect(a, b);

  await b.page.getByRole('link', { name: 'Settings' }).click();
  const hide = b.page.getByRole('switch', { name: 'Hide my IP address' });
  await hide.click();
  await expect(hide).toBeChecked();
  await conversationLink(b.page, /alice/i).click();

  await attach(a.page, PHOTO);
  await a.page.getByRole('button', { name: 'Send message' }).click();
  await expect(arrived(b.page, 'relay')).toBeVisible({ timeout: 30_000 });

  // Requester (b) opens with HELLO, the holder (a) answers with ACCEPT, each carrying an
  // ML-KEM-1024 + P-384 public key or ciphertext and an ML-DSA-87 signature by its device key.
  // Relay framing adds 1 byte; the tag and the version (4) add 2 more.
  expect(b.relayOut[0]!.length).toBe(1 + 2 + 1665 + 4627);
  expect([...b.relayOut[0]!.subarray(0, 3)]).toEqual([1, 0x01, 4]);
  expect(a.relayOut[0]!.length).toBe(1 + 2 + 1665 + 4627);
  expect([...a.relayOut[0]!.subarray(0, 3)]).toEqual([1, 0x02, 4]);
  const wire = [...a.relayOut, ...b.relayOut];
  expect(wire.length).toBeGreaterThan(3);
  for (const frame of wire) {
    expect(frame[0]).toBe(1); // all binary: the relay can't tell control frames from file bytes
    expect(frame.includes('WEBP')).toBe(false); // the photo's own header
    expect(frame.includes('{"t":')).toBe(false); // control messages
  }
  expect(a.relayOut.reduce((n, f) => n + f.length, 0)).toBeGreaterThan(5_000);

  // Nothing resembling a key goes through the server's signaling either.
  const open = b.signaling.find((m) => m.includes('openRelay'));
  expect(open).toBeDefined();
  expect(open).not.toMatch(/"key"/);
  await a.context.close();
  await b.context.close();
});
