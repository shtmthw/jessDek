// @vitest-environment node
import { sign } from '@/lib/pqc';
import { REQUEST_DEVICE_VOUCH, SEND_DEVICE_VOUCH } from '@/lib/gql';
import type { DeviceVouchOfferedEvent, DeviceVouchRequestedEvent } from '@/lib/gql';

/**
 * Handing a removed device's key down (vouch.ts), with real signatures, against a server that lies.
 * The trust store is a fake the test controls (its own rules are trust.test.ts's): what must hold
 * here is that only an answer signed by a device this browser trusts, over exactly what it asked
 * (this account, that device, this browser), reaches the trust store; and that a device answers
 * only its own trusted devices, about what it may hand down.
 */

const keys = {
  phone: sign.keygen(new Uint8Array(32).fill(1)),
  pc: sign.keygen(new Uint8Array(32).fill(2)),
  old: sign.keygen(new Uint8Array(32).fill(3)),
  mallory: sign.keygen(new Uint8Array(32).fill(4)),
};

const world = vi.hoisted(() => ({
  me: 'phone' as 'phone' | 'pc',
  /** deviceId → the key this browser trusts for it (trusted, listed, never changed). */
  trusted: new Map<string, Uint8Array>(),
  standing: new Map<string, string>(),
  adopted: [] as unknown[][],
  adoptOk: true,
  handDown: null as null | { publicKey: Uint8Array; removedAt: number },
  requests: [] as Record<string, any>[],
  answers: [] as Record<string, any>[],
}));

vi.mock('./identity', () => ({
  getDevice: () => ({ userId: 'matt', deviceId: world.me }),
  signMessage: async (bytes: Uint8Array) => sign.sign('message', bytes, keys[world.me].secretKey),
}));
vi.mock('./trust', () => ({
  keyFor: async (_user: string, deviceId: string) => world.trusted.get(deviceId) ?? null,
  standingOf: async (_user: string, deviceId: string) =>
    world.standing.get(deviceId) ?? 'untrusted',
  adoptVouched: async (...args: unknown[]) => {
    world.adopted.push(args);
    return world.adoptOk;
  },
  handDown: async () => world.handDown,
}));
vi.mock('@/features/media/wsRequest', () => ({
  wsRequest: async (doc: unknown, v: Record<string, any>) => {
    if (doc === REQUEST_DEVICE_VOUCH) {
      world.requests.push(v);
      return { requestDeviceVouch: `req-${world.requests.length}` };
    }
    if (doc === SEND_DEVICE_VOUCH) {
      world.answers.push(v);
      return { sendDeviceVouch: true };
    }
    throw new Error('unexpected');
  },
}));

const {
  vouchedKeyFor,
  onDeviceVouchOffered,
  onDeviceVouchRequested,
  vouchStatement,
  VOUCH_WAIT_MS,
} = await import('./vouch');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
/** Until the `n`th question has gone out and is waiting for its answer. */
async function questionsOut(n: number) {
  await vi.waitFor(() => expect(world.requests).toHaveLength(n));
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
const REMOVED_AT = 1_766_160_000_000;

/** An answer from `by`, signed over `over` (what an honest founder signs, unless changed). */
async function offer(
  requestId: string,
  by: keyof typeof keys,
  over: Partial<Parameters<typeof vouchStatement>[0]> = {},
  event: Partial<DeviceVouchOfferedEvent> = {},
): Promise<DeviceVouchOfferedEvent> {
  const statement = await vouchStatement({
    userId: 'matt',
    deviceId: 'old',
    publicKey: keys.old.publicKey,
    removedAt: REMOVED_AT,
    voucherDeviceId: 'pc',
    requesterDeviceId: 'phone',
    ...over,
  });
  return {
    __typename: 'DeviceVouchOffered',
    requestId,
    deviceId: 'old',
    publicKey: b64(keys.old.publicKey),
    removedAt: String(REMOVED_AT),
    signature: b64(sign.sign('message', statement, keys[by].secretKey)),
    fromUserId: 'matt',
    fromPeerId: 'pc-tab',
    fromDeviceId: 'pc',
    ...event,
  };
}

beforeEach(async () => {
  vi.useRealTimers();
  await runSignOutHooks();
  world.me = 'phone';
  world.trusted = new Map([['pc', keys.pc.publicKey]]);
  world.standing = new Map([['old', 'signed-out']]);
  world.adopted = [];
  world.adoptOk = true;
  world.handDown = null;
  world.requests = [];
  world.answers = [];
});

describe('asking for a removed device’s key', () => {
  it('asks once about one of your own devices this browser never saw, and takes a good answer', async () => {
    const p = vouchedKeyFor('matt', 'old');
    const again = vouchedKeyFor('matt', 'old'); // a second message from it shares the question
    await questionsOut(1);
    expect(world.requests).toEqual([{ deviceId: 'old' }]);
    await onDeviceVouchOffered(await offer('req-1', 'pc'));
    expect(await p).toEqual(keys.old.publicKey);
    expect(await again).toEqual(keys.old.publicKey);
    expect(world.adopted).toEqual([['pc', 'old', keys.old.publicKey, REMOVED_AT]]);
  });

  it('never asks about someone else’s device, this device, or one known here', async () => {
    expect(await vouchedKeyFor('jess', 'old')).toBeNull();
    expect(await vouchedKeyFor('matt', 'phone')).toBeNull();
    world.standing.set('waiting', 'pending');
    world.standing.set('refused', 'untrusted');
    expect(await vouchedKeyFor('matt', 'waiting')).toBeNull();
    expect(await vouchedKeyFor('matt', 'refused')).toBeNull();
    expect(world.requests).toEqual([]);
  });

  it('no answer in time: null, and the message reads as signed out', async () => {
    vi.useFakeTimers();
    const p = vouchedKeyFor('matt', 'old');
    await questionsOut(1);
    await vi.advanceTimersByTimeAsync(VOUCH_WAIT_MS + 1);
    expect(await p).toBeNull();
    expect(world.adopted).toEqual([]);
  });

  /** Asks, answers with what `make` builds for the request id, and waits the question out. */
  async function refused(make: (requestId: string) => Promise<DeviceVouchOfferedEvent>) {
    vi.useFakeTimers();
    const before = world.requests.length;
    const p = vouchedKeyFor('matt', 'old');
    await questionsOut(before + 1);
    await onDeviceVouchOffered(await make(`req-${world.requests.length}`));
    await vi.advanceTimersByTimeAsync(VOUCH_WAIT_MS + 1);
    return { key: await p, adopted: world.adopted.length };
  }

  it('attack: an answer signed by a device this browser doesn’t trust (the server’s own)', async () => {
    expect(await refused((r) => offer(r, 'mallory'))).toEqual({ key: null, adopted: 0 });
  });

  it('attack: a genuine signature under another answering device’s name', async () => {
    world.trusted.set('laptop', keys.mallory.publicKey);
    expect(await refused((r) => offer(r, 'pc', {}, { fromDeviceId: 'laptop' }))).toEqual({
      key: null,
      adopted: 0,
    });
  });

  it('attack: an untrusted answering device, even with its own good signature', async () => {
    world.trusted.clear();
    expect(await refused((r) => offer(r, 'pc'))).toEqual({ key: null, adopted: 0 });
  });

  it('attack: the key swapped for another', async () => {
    const swapped = async (r: string) => ({
      ...(await offer(r, 'pc')),
      publicKey: b64(keys.mallory.publicKey),
    });
    expect(await refused(swapped)).toEqual({ key: null, adopted: 0 });
  });

  it('attack: a later removal time than the one signed (to let more backdated content through)', async () => {
    const later = async (r: string) => ({
      ...(await offer(r, 'pc')),
      removedAt: String(REMOVED_AT + 86_400_000),
    });
    expect(await refused(later)).toEqual({
      key: null,
      adopted: 0,
    });
  });

  it('attack: a vouch made for another device, another browser or another account, replayed', async () => {
    for (const over of [
      { deviceId: 'other' },
      { requesterDeviceId: 'laptop' },
      { userId: 'jess' },
    ]) {
      world.adopted = [];
      await runSignOutHooks();
      expect(await refused((r) => offer(r, 'pc', over)), JSON.stringify(over)).toEqual({
        key: null,
        adopted: 0,
      });
    }
  });

  it('attack: an answer about another device than the one asked, or to a question never asked', async () => {
    expect(await refused((r) => offer(r, 'pc', { deviceId: 'x' }, { deviceId: 'x' }))).toEqual({
      key: null,
      adopted: 0,
    });
    await runSignOutHooks();
    expect(await refused(() => offer('req-never', 'pc'))).toEqual({ key: null, adopted: 0 });
  });

  it('a good signature from a trusted device that isn’t the founder: the trust store refuses it', async () => {
    world.adoptOk = false;
    const result = await refused((r) => offer(r, 'pc'));
    expect(result.key).toBeNull();
    expect(world.adopted).toHaveLength(1); // checked there, on the saved copy
  });
});

describe('answering as the founding device', () => {
  const asked = (over: Partial<DeviceVouchRequestedEvent> = {}): DeviceVouchRequestedEvent => ({
    __typename: 'DeviceVouchRequested',
    requestId: 'req-1',
    deviceId: 'old',
    fromUserId: 'matt',
    fromPeerId: 'phone-tab',
    fromDeviceId: 'phone',
    ...over,
  });

  beforeEach(() => {
    world.me = 'pc';
    world.trusted = new Map([['phone', keys.phone.publicKey]]);
    world.handDown = { publicKey: keys.old.publicKey, removedAt: REMOVED_AT };
  });

  it('signs exactly what the phone will check, and sends it to the asking tab', async () => {
    await onDeviceVouchRequested(asked());
    expect(world.answers).toHaveLength(1);
    const { input } = world.answers[0]!;
    expect(input).toMatchObject({
      requestId: 'req-1',
      toPeerId: 'phone-tab',
      publicKey: b64(keys.old.publicKey),
      removedAt: String(REMOVED_AT),
    });
    const statement = await vouchStatement({
      userId: 'matt',
      deviceId: 'old',
      publicKey: keys.old.publicKey,
      removedAt: REMOVED_AT,
      voucherDeviceId: 'pc',
      requesterDeviceId: 'phone',
    });
    expect(
      sign.verify('message', Buffer.from(input.signature, 'base64'), statement, keys.pc.publicKey),
    ).toBe(true);
  });

  it('answers nobody it doesn’t trust, no other account, and nothing it may not hand down', async () => {
    await onDeviceVouchRequested(asked({ fromDeviceId: 'stranger' }));
    await onDeviceVouchRequested(asked({ fromUserId: 'jess' }));
    await onDeviceVouchRequested(asked({ deviceId: 'pc' })); // about itself
    await onDeviceVouchRequested(asked({ deviceId: 'phone' })); // about the asker
    world.handDown = null; // not the founder, or it never trusted that device
    await onDeviceVouchRequested(asked());
    expect(world.answers).toEqual([]);
  });
});
