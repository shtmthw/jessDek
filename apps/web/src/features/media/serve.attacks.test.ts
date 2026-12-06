// @vitest-environment node
import { bytesToHex } from '@noble/hashes/utils.js';
import { fileHash } from '@/lib/digest';
import { fetchOver, getSink, TransferError } from './fetch';
import { authorize, authorized, serve } from './serve';
import { pair } from './testChannels';

/**
 * Fail checks for the holder's side (serve.ts): a requester that keeps a holder busy without ever
 * finishing. A tab serves at most MAX_SERVES (4) at once, so four of these would stop it sharing
 * any photo with anyone. The mirror of "a holder that stalls a download" in attacks.test.ts.
 * Pacing sits above the encryption, so these use a plain pipe. The holder reads the file with real
 * async I/O, so they run on real timers, with the limits shrunk: 200 ms windows, 128 KiB each.
 */
vi.mock('./limits', async (orig) => ({
  ...(await orig<typeof import('./limits')>()),
  PROGRESS_WINDOW_MS: 200,
  MIN_PROGRESS_BYTES: 128 * 1024,
  TRANSFER_IDLE_MS: 200,
  ACK_WAIT_MS: 200,
  HIGH_WATER: 256 * 1024,
  LOW_WATER: 64 * 1024,
}));

const held = new Map<string, Blob>();
vi.mock('./store', () => ({
  hasAsync: async (digest: string) => held.has(digest),
  get: async (digest: string) => held.get(digest),
}));

const REQUESTER = 'requester-peer';
let n = 0;

/** A held file of `size` bytes, authorized for one request. */
function offer(size: number) {
  const bytes = new Uint8Array(size).map((_, i) => (i * 31 + 7) & 0xff);
  bytes.set([0x89, 0x50, 0x4e, 0x47]);
  const digest = bytesToHex(fileHash(bytes));
  held.set(digest, new Blob([bytes], { type: 'image/png' }));
  const requestId = `req-${++n}`;
  authorize(requestId, {
    digest,
    conversationId: 'conv-1',
    requesterPeerId: REQUESTER,
    requesterUserId: 'bob',
    requesterDeviceId: 'bob-device',
  });
  return { requestId, bytes, expected: { digest, size, mime: 'image/png' } };
}

const ask = (p: ReturnType<typeof pair>, requestId: string) =>
  p.requester.send(JSON.stringify({ t: 'get', requestId, offset: 0 }));

/** How a serve ended within `ms`: 'served' once it let go, or 'still serving'. */
async function within(served: Promise<void>, ms: number) {
  const start = performance.now();
  const outcome = await Promise.race([
    served.then(() => 'served'),
    new Promise<string>((r) => setTimeout(() => r('still serving'), ms)),
  ]);
  return { outcome, ms: performance.now() - start };
}

/** The requester makes room for `bytes` every `every` ms until stopped. */
function reader(p: ReturnType<typeof pair>, bytes: number, every: number) {
  const timer = setInterval(() => p.take(bytes), every);
  return () => clearInterval(timer);
}

const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof TransferError ? e.code : String(e)),
  );

beforeEach(() => {
  held.clear();
  authorized.clear();
});

describe('a requester that stalls the holder (resource exhaustion)', () => {
  it('control: a slow but steady reader (64 KiB every 25 ms) gets the whole file', async () => {
    const { requestId, bytes, expected } = offer(1024 * 1024);
    const p = pair({ metered: true });
    const stop = reader(p, 64 * 1024, 25);
    const served = serve(p.holder, REQUESTER, requestId);
    const blob = await fetchOver(p.requester, { requestId, expected }, getSink(`steady-${n}`));
    stop();
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect((await within(served, 2000)).outcome).toBe('served');
  });

  it('fails: opening the channel and never asking for anything', async () => {
    const { requestId } = offer(100_000);
    const p = pair();
    const result = await within(serve(p.holder, REQUESTER, requestId), 2000);
    expect(result.outcome).toBe('served'); // it let go
    expect(p.holder.closed).toBe(true);
    expect(p.holder.sent).toEqual([]); // and never sent a byte
  });

  it('fails: asking, then never reading', async () => {
    const { requestId } = offer(2 * 1024 * 1024);
    const p = pair({ metered: true });
    const served = serve(p.holder, REQUESTER, requestId);
    ask(p, requestId);
    const result = await within(served, 2000);
    expect(result.outcome).toBe('served');
    expect(p.holder.closed).toBe(true);
    expect(p.holder.maxBuffered).toBeLessThan(512 * 1024); // it stopped at the high-water mark
  });

  it('fails: reading a trickle (1 KiB every 25 ms, a 32nd of the floor)', async () => {
    const { requestId } = offer(2 * 1024 * 1024);
    const p = pair({ metered: true });
    const stop = reader(p, 1024, 25);
    const served = serve(p.holder, REQUESTER, requestId);
    ask(p, requestId);
    const result = await within(served, 2000);
    stop();
    expect(result.outcome).toBe('served');
    expect(p.holder.closed).toBe(true);
  });

  it('fails: four stalling requesters locking everyone else out', async () => {
    const stalled = Array.from({ length: 4 }, () => {
      const { requestId } = offer(2 * 1024 * 1024);
      const p = pair({ metered: true });
      const served = serve(p.holder, REQUESTER, requestId);
      ask(p, requestId);
      return served;
    });
    // A fifth, honest requester comes while they hold every slot. It queues behind them, waiting
    // for the holder's `head`, and still gets its file once they've been dropped.
    await new Promise((r) => setTimeout(r, 150));
    const { requestId, bytes, expected } = offer(300 * 1024);
    const p = pair();
    const served = serve(p.holder, REQUESTER, requestId);
    const fetched = fetchOver(p.requester, { requestId, expected }, getSink(`fifth-${n}`));
    const outcome = await Promise.race([
      codeOf(fetched),
      new Promise<string>((r) => setTimeout(() => r('locked out'), 3000)),
    ]);
    expect(outcome).toBe('resolved');
    expect(new Uint8Array(await (await fetched).arrayBuffer())).toEqual(bytes);
    for (const s of [...stalled, served]) expect((await within(s, 2000)).outcome).toBe('served');
  });
});
