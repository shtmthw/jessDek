// @vitest-environment node
import { sign } from '@/lib/pqc';
import { EpochError } from './epochErrors';
import type { AttachmentDetails } from './payload';
import { sealMessage, type MessageWhere, type SealedMessage } from './seal';

/**
 * Opening stored messages (open.ts), against a server that lies. Real sealing, signing and opening;
 * the trust store and the epoch keys are fakes the test controls. What must hold: a message is shown
 * only when its sending device is trusted here and its signature is right for the place this browser
 * asked for, before anything is fetched or decrypted for it; and what opens is checked again as
 * untrusted input.
 */

const bob = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const mallory = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));

const world = vi.hoisted(() => ({
  /** Devices removed, and when this browser learned it (ms). */
  removed: new Map<string, number>(),
  /** deviceId → public key, for devices this browser trusts (or trusted once). */
  trusted: new Map<string, Uint8Array>(),
  pending: new Set<string>(),
  /** Own devices removed before this browser saw them, and keys the founding device hands down. */
  signedOut: new Set<string>(),
  vouched: new Map<string, Uint8Array>(),
  /** `${owner}/${epoch}` → what the epoch lookup answers: a key, or the reason it can't. */
  epochs: new Map<string, Uint8Array | string>(),
  epochCalls: 0,
  trustListeners: new Set<() => void>(),
  /** While set, the trust lookup waits on it (a check caught in flight). */
  gate: null as null | Promise<void>,
}));

vi.mock('@/features/devices', () => ({
  removedSince: async (_user: string, deviceId: string) => world.removed.get(deviceId),
  REMOVAL_SLACK_MS: 60 * 60_000,
  historyKeyFor: async (_user: string, deviceId: string) => {
    const key = world.trusted.get(deviceId) ?? null;
    await world.gate;
    return key;
  },
  standingOf: async (_user: string, deviceId: string) =>
    world.pending.has(deviceId)
      ? 'pending'
      : world.signedOut.has(deviceId)
        ? 'signed-out'
        : 'untrusted',
  onTrustChange: (fn: () => void) => {
    world.trustListeners.add(fn);
    return () => world.trustListeners.delete(fn);
  },
  onDeviceChange: () => () => {},
}));
vi.mock('@/features/devices/vouch', () => ({
  vouchedKeyFor: async (_user: string, deviceId: string) => world.vouched.get(deviceId) ?? null,
}));
vi.mock('./epochs', async () => {
  const { EpochError } = await import('./epochErrors');
  return {
    epochKey: async (_chat: string, owner: string, epoch: number) => {
      world.epochCalls++;
      const got = world.epochs.get(`${owner}/${epoch}`);
      if (got === 'NETWORK') throw new TypeError('Failed to fetch');
      if (typeof got === 'string') throw new EpochError(got as never);
      if (!got) throw new EpochError('MISSING');
      return { key: got };
    },
  };
});

const { openStored, peek, openedFile } = await import('./open');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

const KEY = new Uint8Array(32).fill(7);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const where = (over: Partial<MessageWhere> = {}): MessageWhere => ({
  conversationId: 'chat',
  messageId: 'm_1',
  senderId: 'bob',
  deviceId: 'bob-phone',
  epoch: 1,
  ...over,
});
const photo: AttachmentDetails = {
  mimeType: 'image/webp',
  name: 'beach.webp',
  width: 1600,
  height: 900,
  durationMs: null,
  digest: 'a'.repeat(96),
  thumbhash: null,
  posterDigest: null,
  posterMime: null,
};

interface Made {
  w: MessageWhere;
  sealed: SealedMessage;
}
async function seal(
  text: string,
  over: { w?: Partial<MessageWhere>; files?: AttachmentDetails[]; replyToId?: string | null } = {},
  signer = bob,
): Promise<Made> {
  const w = where(over.w);
  const sealed = await sealMessage(
    w,
    KEY,
    {
      body: { text, sentAt: 1_000, seq: 1 },
      replyToId: over.replyToId ?? null,
      attachments: (over.files ?? []).map((d) => ({
        kind: 'IMAGE' as const,
        size: 1234,
        posterSize: null,
        ...d,
      })),
    },
    async (bytes) => sign.sign('message', bytes, signer.secretKey),
  );
  return { w, sealed };
}

/** The message as a stored row reaches the browser. */
const row = ({ w, sealed }: Made, over: Record<string, unknown> = {}) => ({
  id: w.messageId,
  senderDeviceId: w.deviceId,
  epoch: w.epoch,
  sealedBody: b64(sealed.sealedBody),
  signature: b64(sealed.signature),
  replyToId: sealed.replyToId,
  sender: { id: w.senderId },
  attachments: sealed.attachments.map((a, i) => ({
    id: `att${i}`,
    kind: a.kind,
    size: a.size,
    posterSize: a.posterSize,
    sealed: b64(a.sealed),
  })),
  ...over,
});

beforeEach(async () => {
  await runSignOutHooks();
  world.trusted = new Map([['bob-phone', bob.publicKey]]);
  world.pending = new Set();
  world.signedOut = new Set();
  world.vouched = new Map();
  world.epochs = new Map([['bob/1', KEY]]);
  world.epochCalls = 0;
  world.removed = new Map();
  world.gate = null;
});

const reason = async (m: ReturnType<typeof row>, chat = 'chat') => {
  const shown = await openStored(chat, m);
  return shown.ok ? 'shown' : shown.reason;
};

describe('opening a stored message', () => {
  it('shows what a trusted device sealed, with its files', async () => {
    const made = await seal('see you at 7', { files: [photo] });
    const shown = await openStored('chat', row(made));
    expect(shown).toMatchObject({ ok: true, text: 'see you at 7', sentAt: 1_000, seq: 1 });
    if (!shown.ok) throw new Error();
    expect(shown.files[0]).toMatchObject({ id: 'att0', kind: 'IMAGE', name: 'beach.webp' });
    expect(openedFile('att0')?.file.digest).toBe(photo.digest);
    expect(openedFile('att0')?.conversationId).toBe('chat');
  });

  it('is checked once: asking again gives the kept answer', async () => {
    const m = row(await seal('hi'));
    await openStored('chat', m);
    await openStored('chat', m);
    expect(world.epochCalls).toBe(1);
    expect(peek('chat', m)).toMatchObject({ ok: true });
  });
});

describe('fails: a message that shouldn’t be shown', () => {
  it('from a device this browser doesn’t trust', async () => {
    world.trusted.clear();
    expect(await reason(row(await seal('hi')))).toBe('UNVERIFIED');
  });

  it('from a device waiting for approval: held back, shown the moment it is approved', async () => {
    world.trusted.clear();
    world.pending.add('bob-phone');
    const m = row(await seal('hi'));
    expect(await reason(m)).toBe('PENDING');
    world.trusted.set('bob-phone', bob.publicKey);
    world.pending.clear();
    world.trustListeners.forEach((fn) => fn());
    expect(peek('chat', m)).toBeUndefined(); // looked at again
    expect(await reason(m)).toBe('shown');
  });

  it('from one of your own devices removed before this browser saw it: says so, not "approve"', async () => {
    world.trusted.clear();
    world.signedOut.add('bob-phone');
    expect(await reason(row(await seal('hi')))).toBe('SIGNED_OUT');
  });

  it('from such a device, once the founding device hands its key down: shown', async () => {
    world.trusted.clear();
    world.vouched.set('bob-phone', bob.publicKey);
    expect(await reason(row(await seal('hi')))).toBe('shown');
  });

  it('attack: a handed-down key doesn’t pass another device’s forgery', async () => {
    world.trusted.clear();
    world.vouched.set('bob-phone', bob.publicKey);
    expect(await reason(row(await seal('hi', {}, mallory)))).toBe('UNVERIFIED');
  });

  it('from a handed-down device, stamped well after its removal: refused', async () => {
    world.trusted.clear();
    world.vouched.set('bob-phone', bob.publicKey);
    world.removed.set('bob-phone', 1_000 - 2 * 60 * 60_000); // sentAt is 1000
    expect(await reason(row(await seal('hi')))).toBe('UNVERIFIED');
  });

  it('signed by a device other than the one it names (the server’s own forgery)', async () => {
    const forged = await seal('hi', {}, mallory);
    expect(await reason(row(forged))).toBe('UNVERIFIED');
  });

  it('with one byte of the sealed body changed, and the key never asked for', async () => {
    const made = await seal('hi');
    const bytes = new Uint8Array(made.sealed.sealedBody);
    bytes[bytes.length - 1]! ^= 1;
    expect(await reason(row(made, { sealedBody: b64(bytes) }))).toBe('UNVERIFIED');
    expect(world.epochCalls).toBe(0); // the signature stops it before any key is fetched
  });

  it('with a file’s sealed details changed', async () => {
    const made = await seal('hi', { files: [photo] });
    const m = row(made);
    const bytes = new Uint8Array(made.sealed.attachments[0]!.sealed);
    bytes[20]! ^= 1;
    m.attachments[0]!.sealed = b64(bytes);
    expect(await reason(m)).toBe('UNVERIFIED');
  });

  it('with another message’s signature', async () => {
    const a = await seal('first');
    const b = await seal('second', { w: { messageId: 'm_2' } });
    expect(await reason(row(a, { signature: b64(b.sealed.signature) }))).toBe('UNVERIFIED');
  });

  it('moved to another chat, message id, sender, device or epoch', async () => {
    const made = await seal('hi');
    expect(await reason(row(made), 'another-chat')).toBe('UNVERIFIED');
    expect(await reason(row(made, { id: 'm_other' }))).toBe('UNVERIFIED');
    expect(await reason(row(made, { sender: { id: 'carol' } }))).toBe('UNVERIFIED');
    world.trusted.set('bob-laptop', bob.publicKey); // the same key, another device name
    expect(await reason(row(made, { senderDeviceId: 'bob-laptop' }))).toBe('UNVERIFIED');
    world.epochs.set('bob/2', KEY);
    expect(await reason(row(made, { epoch: 2 }))).toBe('UNVERIFIED');
  });

  it('with its reply link changed (the quote is signed with it)', async () => {
    const made = await seal('hi', { replyToId: 'm_old' });
    expect(await reason(row(made))).toBe('shown'); // control
    expect(await reason(row(made, { replyToId: 'm_other' }))).toBe('UNVERIFIED');
    expect(await reason(row(made, { replyToId: null }))).toBe('UNVERIFIED');
  });

  it('replayed under a new id', async () => {
    const made = await seal('pay me');
    const replay = row(made, { id: 'm_replay' });
    expect(await reason(replay)).toBe('UNVERIFIED');
  });
});

describe('fails: no key to open it with', () => {
  it('sent before this device was set up: no envelope for it', async () => {
    world.epochs.set('bob/1', 'NO_ENVELOPE');
    expect(await reason(row(await seal('hi')))).toBe('EARLIER');
  });

  it('under an epoch made by a device waiting for approval: held back as pending', async () => {
    world.epochs.set('bob/1', 'PENDING');
    expect(await reason(row(await seal('hi')))).toBe('PENDING');
  });

  it('under an epoch made by a device that can’t be approved: never asks for approval', async () => {
    // The phone's bug (2026-12-19): an unknown maker read "Approve … new device".
    world.epochs.set('bob/1', 'UNTRUSTED');
    expect(await reason(row(await seal('hi')))).toBe('UNVERIFIED');
  });

  it('under an epoch made by one of your own devices removed before this browser saw it', async () => {
    world.epochs.set('bob/1', 'SIGNED_OUT');
    expect(await reason(row(await seal('hi')))).toBe('SIGNED_OUT');
  });

  it('under an epoch the server doesn’t have, or that fails its checks', async () => {
    world.epochs.set('bob/1', 'MISSING');
    expect(await reason(row(await seal('hi')))).toBe('UNVERIFIED');
    world.epochs.set('bob/1', 'COMMITMENT');
    expect(await reason(row(await seal('hi', { w: { messageId: 'm_2' } }), { id: 'm_2' }))).toBe(
      'UNVERIFIED',
    );
    expect(EpochError).toBeDefined();
  });

  it('sealed under a different key than the epoch’s', async () => {
    world.epochs.set('bob/1', new Uint8Array(32).fill(9));
    expect(await reason(row(await seal('hi')))).toBe('UNVERIFIED');
  });
});

describe('fails: it opens, but isn’t a valid message (a sender can seal anything)', () => {
  it('text over 4000 characters', async () => {
    expect(await reason(row(await seal('x'.repeat(4001))))).toBe('UNSHOWABLE');
  });

  it('nothing at all: no text and no files', async () => {
    expect(await reason(row(await seal('   ')))).toBe('UNSHOWABLE');
  });

  it('a file with a type, hash or size in pixels the rules refuse', async () => {
    for (const [i, bad] of [
      { mimeType: 'image/svg+xml' },
      { digest: 'xyz' },
      { width: 0 },
    ].entries())
      expect(
        await reason(
          row(await seal('hi', { w: { messageId: `m_${i}` }, files: [{ ...photo, ...bad }] }), {
            id: `m_${i}`,
          }),
        ),
      ).toBe('UNSHOWABLE');
  });

  it('is not looked at again after a trust change: it will never be valid', async () => {
    const m = row(await seal('x'.repeat(4001)));
    expect(await reason(m)).toBe('UNSHOWABLE');
    world.trustListeners.forEach((fn) => fn());
    expect(peek('chat', m)).toMatchObject({ ok: false, reason: 'UNSHOWABLE' });
  });
});

describe('code review of steps 6–8', () => {
  it('a removed device: what it signed before the removal shows; what it stamps well after is refused', async () => {
    const m = row(await seal('hi')); // sentAt 1000
    world.removed.set('bob-phone', 1_000);
    expect(await reason(m)).toBe('shown');
    await runSignOutHooks();
    world.removed.set('bob-phone', 1_000 - 60 * 60_000 - 1); // learned of it over an hour earlier
    expect(await reason(m)).toBe('UNVERIFIED');
  });

  it('a key that couldn’t be fetched (the network) is no verdict: nothing kept, the next ask opens it', async () => {
    vi.useFakeTimers();
    try {
      world.epochs.set('bob/1', 'NETWORK');
      const m = row(await seal('hi'));
      expect(await reason(m)).toBe('UNVERIFIED');
      expect(peek('chat', m)).toBeUndefined(); // not kept as "Couldn't be verified"
      world.epochs.set('bob/1', KEY);
      expect(await reason(m)).toBe('shown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a check caught in flight by an approval doesn’t keep its old "pending"', async () => {
    world.trusted.clear();
    world.pending.add('bob-phone');
    const m = row(await seal('hi'));
    let release!: () => void;
    world.gate = new Promise((r) => (release = r));
    const before = openStored('chat', m); // waiting on the trust lookup
    world.trusted.set('bob-phone', bob.publicKey); // the approval lands meanwhile
    world.pending.clear();
    world.trustListeners.forEach((fn) => fn());
    world.gate = null;
    release();
    await before;
    expect(peek('chat', m)).toBeUndefined(); // the old run's answer wasn't kept
    expect(await reason(m)).toBe('shown');
  });
});

describe('the kept answers', () => {
  it('a different row under the same id is checked again, not answered from the kept one', async () => {
    const good = row(await seal('real'));
    expect(await reason(good)).toBe('shown');
    const bytes = new Uint8Array(Buffer.from(good.sealedBody, 'base64'));
    bytes[bytes.length - 1]! ^= 1;
    const swapped = { ...good, sealedBody: b64(bytes) };
    expect(peek('chat', swapped)).toBeUndefined();
    expect(await reason(swapped)).toBe('UNVERIFIED');
  });

  it('signing out forgets them all', async () => {
    const m = row(await seal('hi'));
    await openStored('chat', m);
    await runSignOutHooks();
    expect(peek('chat', m)).toBeUndefined();
    expect(openedFile('att0')).toBeUndefined();
  });
});
