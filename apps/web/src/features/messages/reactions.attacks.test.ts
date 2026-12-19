// @vitest-environment node
import { sign } from '@/lib/pqc';
import { encodePadded } from './payload';
import {
  openVerifiedReaction,
  reactionSignedBytes,
  sealReaction,
  verifyReaction,
  type ReactionWhere,
  type SealedReaction,
} from './reactionSeal';
import { OpenError, sealMessage, signedBytes, sealPart } from './seal';

/**
 * Reactions (CRYPTO.md §3, message encryption step 8), against a server that lies. Real sealing,
 * signing and opening; the trust store and the epoch keys are fakes the test controls. What must
 * hold, as for messages: a reaction is shown only when the reacting device is trusted here and its
 * signature is right for the place this browser asked for (checked before any key is fetched); it
 * opens only there, under that reaction id; what opens is checked as untrusted input (one emoji);
 * and a new reaction always goes under the reactor's current key, which someone who left doesn't
 * hold.
 */

const bob = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const mallory = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const me = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));

const world = vi.hoisted(() => ({
  /** deviceId → public key, for devices this browser trusts (or trusted once). */
  trusted: new Map<string, Uint8Array>(),
  pending: new Set<string>(),
  /** `${owner}/${epoch}` → what the epoch lookup answers: a key, or the reason it can't. */
  epochs: new Map<string, Uint8Array | string>(),
  epochCalls: 0,
  trustListeners: new Set<() => void>(),
  /** What `sendingEpoch` hands out, in turn, and what it was asked. */
  sending: [] as { epoch: number; key: Uint8Array }[],
  sendingAsked: [] as { chat: string; after: number }[],
  signer: null as null | ((bytes: Uint8Array) => Promise<Uint8Array>),
}));

vi.mock('@/features/devices', () => ({
  removedSince: async () => undefined,
  REMOVAL_SLACK_MS: 60 * 60_000,
  historyKeyFor: async (_user: string, deviceId: string) => world.trusted.get(deviceId) ?? null,
  isPending: async (_user: string, deviceId: string) => world.pending.has(deviceId),
  standingOf: async (_user: string, deviceId: string) =>
    world.pending.has(deviceId) ? 'pending' : 'untrusted',
  onTrustChange: (fn: () => void) => {
    world.trustListeners.add(fn);
    return () => world.trustListeners.delete(fn);
  },
  onDeviceChange: () => () => {},
  getDevice: () => ({ userId: 'me', deviceId: 'my-laptop' }),
  signMessage: (bytes: Uint8Array) => world.signer!(bytes),
}));
vi.mock('@/features/devices/vouch', () => ({ vouchedKeyFor: async () => null }));
vi.mock('./epochs', async () => {
  const { EpochError } = await import('./epochErrors');
  return {
    epochKey: async (_chat: string, owner: string, epoch: number) => {
      world.epochCalls++;
      const got = world.epochs.get(`${owner}/${epoch}`);
      if (typeof got === 'string') throw new EpochError(got as never);
      if (!got) throw new EpochError('MISSING');
      return { key: got };
    },
    sendingEpoch: async (chat: string, o: { after?: number } = {}) => {
      world.sendingAsked.push({ chat, after: o.after ?? 0 });
      const next = world.sending.shift();
      if (!next) throw new Error('no key');
      return { epoch: next.epoch, key: next.key.slice() };
    },
  };
});

const { openReaction, peekReaction } = await import('./open');
const { sendReaction, reactionSentAs } = await import('./sendReaction');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

const KEY = new Uint8Array(32).fill(7);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const where = (over: Partial<ReactionWhere> = {}): ReactionWhere => ({
  conversationId: 'chat',
  messageId: 'm_target',
  reactionId: 'r_one',
  reactorId: 'bob',
  deviceId: 'bob-phone',
  epoch: 1,
  ...over,
});
const signer =
  (keys: { secretKey: Uint8Array }) =>
  async (bytes: Uint8Array): Promise<Uint8Array> =>
    sign.sign('message', bytes, keys.secretKey);

interface Made {
  w: ReactionWhere;
  sealed: SealedReaction;
}
async function seal(emoji: string, over: Partial<ReactionWhere> = {}, by = bob): Promise<Made> {
  const w = where(over);
  return { w, sealed: await sealReaction(w, KEY, emoji, signer(by)) };
}

/** The reaction as a stored row reaches the browser (listed under its message). */
const row = ({ w, sealed }: Made, over: Record<string, unknown> = {}) => ({
  id: w.reactionId,
  deviceId: w.deviceId,
  epoch: w.epoch,
  sealedEmoji: b64(sealed.sealedEmoji),
  signature: b64(sealed.signature),
  user: { id: w.reactorId },
  ...over,
});

/** Opens a stored row as this browser would, for the chat and message it asked for. */
const show = (
  made: Made,
  over: Record<string, unknown> = {},
  chat = 'chat',
  message = 'm_target',
) => openReaction(chat, message, row(made, over));

beforeEach(() => {
  runSignOutHooks();
  world.trusted.clear();
  world.pending.clear();
  world.epochs.clear();
  world.epochCalls = 0;
  world.sending = [];
  world.sendingAsked = [];
  world.trusted.set('bob-phone', bob.publicKey);
  world.epochs.set('bob/1', KEY);
});

describe('a reaction opens only where it was made', () => {
  it('control: a trusted device’s reaction opens to its emoji', async () => {
    const made = await seal('👍🏽');
    expect(await show(made)).toEqual({ ok: true, emoji: '👍🏽' });
    expect(made.sealed.sealedEmoji).toHaveLength(284);
  });

  it('every emoji seals to the same size', async () => {
    for (const e of ['❤️', '👨‍👩‍👧‍👦', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '1️⃣'])
      expect((await seal(e)).sealed.sealedEmoji, e).toHaveLength(284);
  });

  it('attack: moved to another message, chat, reactor, device or epoch, it doesn’t open', async () => {
    const made = await seal('❤️');
    world.trusted.set('bob-laptop', bob.publicKey);
    world.epochs.set('bob/2', KEY);
    world.epochs.set('carol/1', KEY);
    world.trusted.set('carol-phone', bob.publicKey);
    const moves: [string, Promise<unknown>][] = [
      ['message', show(made, {}, 'chat', 'm_other')],
      ['chat', show(made, {}, 'other-chat')],
      ['reactor', show(made, { user: { id: 'carol' }, deviceId: 'carol-phone' })],
      ['device', show(made, { deviceId: 'bob-laptop' })],
      ['epoch', show(made, { epoch: 2 })],
    ];
    for (const [what, p] of moves)
      expect(await p, what).toEqual({ ok: false, reason: 'UNVERIFIED' });
  });

  it('attack: moved, even with a signature made for the new place, the key and AAD still refuse', async () => {
    // A member who could sign for the new place (the reactor themselves, say) still can't move the
    // ciphertext: the reaction key and the AAD name the place.
    const made = await seal('❤️');
    const places: Partial<ReactionWhere>[] = [
      { messageId: 'm_other' },
      { conversationId: 'other-chat' },
      { reactorId: 'carol' },
      { deviceId: 'bob-laptop' },
      { epoch: 2 },
      { reactionId: 'r_two' },
    ];
    for (const p of places) {
      const moved = where(p);
      const resigned = {
        ...made.sealed,
        signature: await signer(bob)(reactionSignedBytes(moved, made.sealed.sealedEmoji)),
      };
      verifyReaction(moved, resigned, bob.publicKey); // the signature is fine there…
      await expect(openVerifiedReaction(moved, resigned, KEY), JSON.stringify(p)).rejects.toEqual(
        new OpenError('OPEN'), // …but it doesn't open
      );
    }
  });

  it('attack: the signature alone refuses every move, before anything is opened', async () => {
    const made = await seal('❤️');
    const places: Partial<ReactionWhere>[] = [
      { messageId: 'm_other' },
      { conversationId: 'other-chat' },
      { reactorId: 'carol' },
      { deviceId: 'bob-laptop' },
      { epoch: 2 },
      { reactionId: 'r_two' },
    ];
    for (const p of places)
      expect(() => verifyReaction(where(p), made.sealed, bob.publicKey), JSON.stringify(p)).toThrow(
        new OpenError('SIGNATURE'),
      );
    verifyReaction(made.w, made.sealed, bob.publicKey); // control
  });

  it('is sealed as field “reaction”, and opens as nothing else', async () => {
    const made = await seal('❤️');
    const { reactionKey } = await import('./reactionSeal');
    const { openPart } = await import('./seal');
    const place = {
      conversationId: made.w.conversationId,
      messageId: made.w.messageId,
      senderId: made.w.reactorId,
      deviceId: made.w.deviceId,
      epoch: made.w.epoch,
    };
    for (const field of ['body', 'attachment', 'edit'] as const)
      await expect(
        openPart(reactionKey(KEY, made.w), place, field, 0, made.sealed.sealedEmoji),
        field,
      ).rejects.toEqual(new OpenError('OPEN'));
    await openPart(reactionKey(KEY, made.w), place, 'reaction', 0, made.sealed.sealedEmoji);
  });

  it('a kept answer is never used for a row with other bytes under the same id', async () => {
    const made = await seal('❤️');
    expect(await show(made)).toEqual({ ok: true, emoji: '❤️' });
    const flipped = made.sealed.sealedEmoji.slice();
    flipped[50]! ^= 1;
    expect(await show(made, { sealedEmoji: b64(flipped) })).toEqual({
      ok: false,
      reason: 'UNVERIFIED',
    });
    const other = await seal('😂', {}, mallory);
    expect(await show(made, { signature: b64(other.sealed.signature) })).toEqual({
      ok: false,
      reason: 'UNVERIFIED',
    });
  });

  it('attack: replayed under another reaction id, it doesn’t open', async () => {
    const made = await seal('😂');
    expect(await show(made, { id: 'r_two' })).toEqual({ ok: false, reason: 'UNVERIFIED' });
    expect(await show(made)).toEqual({ ok: true, emoji: '😂' }); // control
  });

  it('attack: forged or altered, it is refused before any key is fetched', async () => {
    const forged = await seal('❤️', {}, mallory);
    expect(await show(forged)).toEqual({ ok: false, reason: 'UNVERIFIED' });

    const made = await seal('❤️');
    const flipped = made.sealed.sealedEmoji.slice();
    flipped[40]! ^= 1;
    expect(await show(made, { sealedEmoji: b64(flipped) })).toEqual({
      ok: false,
      reason: 'UNVERIFIED',
    });
    const badSig = made.sealed.signature.slice();
    badSig[10]! ^= 1;
    expect(await show(made, { signature: b64(badSig) })).toEqual({
      ok: false,
      reason: 'UNVERIFIED',
    });
    expect(await show(made, { sealedEmoji: '❤️' })).toEqual({ ok: false, reason: 'UNVERIFIED' });
    expect(world.epochCalls).toBe(0);
  });

  it('attack: a message’s signature or sealed part can’t pass for a reaction', async () => {
    // Every payload signed or derived in the 'message' context starts with its own label.
    const w = where();
    const message = await sealMessage(
      {
        conversationId: w.conversationId,
        messageId: w.messageId,
        senderId: w.reactorId,
        deviceId: w.deviceId,
        epoch: w.epoch,
      },
      KEY,
      { body: { text: '❤️', sentAt: 1, seq: 1 }, replyToId: null, attachments: [] },
      signer(bob),
    );
    expect(() =>
      verifyReaction(
        w,
        { sealedEmoji: message.sealedBody, signature: message.signature },
        bob.publicKey,
      ),
    ).toThrow(new OpenError('SIGNATURE'));
    // A part sealed under the message key, even with the reaction's AAD, doesn't open as one.
    const { messageKey } = await import('./seal');
    const place = { ...w, senderId: w.reactorId };
    const part = await sealPart(messageKey(KEY, place), place, 'reaction', 0, encodePadded(['❤️']));
    await expect(
      openVerifiedReaction(w, { sealedEmoji: part, signature: new Uint8Array() }, KEY),
    ).rejects.toEqual(new OpenError('OPEN'));
    // And a reaction's signature isn't a message's either.
    const reaction = await seal('❤️');
    expect(
      sign.verify(
        'message',
        reaction.sealed.signature,
        signedBytes(place, {
          replyToId: null,
          sealedBody: reaction.sealed.sealedEmoji,
          attachments: [],
        }),
        bob.publicKey,
      ),
    ).toBe(false);
  });
});

describe('a reaction from a device this browser doesn’t trust', () => {
  it('attack: an untrusted device’s reaction isn’t shown', async () => {
    world.trusted.clear();
    expect(await show(await seal('❤️'))).toEqual({ ok: false, reason: 'UNVERIFIED' });
    expect(world.epochCalls).toBe(0);
  });

  it('a pending device’s reaction is held back, and shown once it is approved', async () => {
    world.trusted.clear();
    world.pending.add('bob-phone');
    const made = await seal('🙏');
    expect(await show(made)).toEqual({ ok: false, reason: 'PENDING' });
    expect(peekReaction('chat', 'm_target', row(made))).toEqual({ ok: false, reason: 'PENDING' });
    // Approved here: the kept refusal is forgotten, and the reaction opens.
    world.pending.clear();
    world.trusted.set('bob-phone', bob.publicKey);
    world.trustListeners.forEach((fn) => fn());
    expect(peekReaction('chat', 'm_target', row(made))).toBeUndefined();
    expect(await show(made)).toEqual({ ok: true, emoji: '🙏' });
  });

  it('a reaction under a key this device never got isn’t shown', async () => {
    world.epochs.set('bob/1', 'NO_ENVELOPE');
    expect(await show(await seal('❤️'))).toEqual({ ok: false, reason: 'EARLIER' });
  });
});

describe('what opens is checked as untrusted input', () => {
  it('attack: content that isn’t one emoji is refused by the receiver', async () => {
    for (const bad of ['a', '❤️❤️', '❤', ' 🙂', '🙂 ', 'x'.repeat(64), '<script>', '‮']) {
      expect(await show(await seal(bad, { reactionId: `r_${bad.length}${bad}` })), bad).toEqual({
        ok: false,
        reason: 'UNSHOWABLE',
      });
    }
    for (const good of ['👨‍👩‍👧', '🇮🇳', '1️⃣', '❤️'])
      expect(await show(await seal(good, { reactionId: `r_${good}` })), good).toEqual({
        ok: true,
        emoji: good,
      });
  });

  it('attack: an empty reaction, two fields, or another payload version, is refused', async () => {
    const reseal = async (plain: Uint8Array, reactionId: string) => {
      const w = where({ reactionId });
      const { reactionKey } = await import('./reactionSeal');
      const place = {
        conversationId: w.conversationId,
        messageId: w.messageId,
        senderId: w.reactorId,
        deviceId: w.deviceId,
        epoch: w.epoch,
      };
      const sealedEmoji = await sealPart(reactionKey(KEY, w), place, 'reaction', 0, plain);
      const signature = await signer(bob)(reactionSignedBytes(w, sealedEmoji));
      return show({ w, sealed: { sealedEmoji, signature } });
    };
    const twoFields = encodePadded(['❤️', 'extra']);
    const otherVersion = encodePadded(['❤️']);
    otherVersion[0] = 2;
    const twoSteps = new Uint8Array(512);
    twoSteps.set(encodePadded(['❤️']));
    for (const [what, plain] of [
      ['empty', encodePadded([''])],
      ['two fields', twoFields],
      ['version', otherVersion],
      ['two steps', twoSteps],
      ['raw', new TextEncoder().encode('❤️')],
    ] as const)
      expect(await reseal(plain, `r_${what}`), what).toEqual({ ok: false, reason: 'UNSHOWABLE' });
    // (An empty field decodes, and is refused as not an emoji; the others don't decode.)
  });
});

describe('sending a reaction', () => {
  beforeEach(() => {
    world.signer = signer(me);
    world.trusted.set('my-laptop', me.publicKey);
  });

  it('goes under the reactor’s current key every time, so someone who left can’t open it', async () => {
    const E1 = new Uint8Array(32).fill(1);
    const E2 = new Uint8Array(32).fill(2);
    world.sending.push({ epoch: 1, key: E1 }, { epoch: 2, key: E2 });
    const sent: { id: string; epoch: number; sealedEmoji: string; signature: string }[] = [];
    await sendReaction('chat', 'm_target', '❤️', async (f) => void sent.push(f));
    // Carol is removed; the next reaction goes under the key made without her (sendingEpoch).
    await sendReaction('chat', 'm_target', '😂', async (f) => void sent.push(f));
    expect(world.sendingAsked).toEqual([
      { chat: 'chat', after: 0 },
      { chat: 'chat', after: 0 },
    ]);
    expect(sent.map((f) => f.epoch)).toEqual([1, 2]);
    // A new reaction id each time.
    expect(new Set(sent.map((f) => f.id)).size).toBe(2);
    for (const f of sent) expect(f.id).toMatch(/^r_[A-Za-z0-9_-]{21}[AQgw]$/);

    const second = sent[1]!;
    const w = where({ reactionId: second.id, reactorId: 'me', deviceId: 'my-laptop', epoch: 2 });
    const stored = {
      sealedEmoji: Buffer.from(second.sealedEmoji, 'base64'),
      signature: Buffer.from(second.signature, 'base64'),
    };
    verifyReaction(w, stored, me.publicKey);
    // Carol holds E1 only: the reaction made after she left doesn't open with it…
    await expect(openVerifiedReaction(w, stored, E1)).rejects.toEqual(new OpenError('OPEN'));
    // …and those who stayed open it with E2.
    expect(await openVerifiedReaction(w, stored, E2)).toBe('😂');
  });

  it('is sealed again under the newer key when the server says its key was replaced', async () => {
    world.sending.push(
      { epoch: 1, key: new Uint8Array(32).fill(1) },
      { epoch: 2, key: new Uint8Array(32).fill(2) },
    );
    const tries: { id: string; epoch: number; sealedEmoji: string }[] = [];
    const stale = { graphQLErrors: [{ extensions: { reason: 'STALE_EPOCH' } }] };
    await sendReaction('chat', 'm_target', '❤️', async (f) => {
      tries.push(f);
      if (tries.length === 1) throw stale;
    });
    expect(world.sendingAsked.map((a) => a.after)).toEqual([0, 1]);
    expect(tries.map((t) => t.epoch)).toEqual([1, 2]);
    expect(tries[1]!.id).toBe(tries[0]!.id);
    expect(tries[1]!.sealedEmoji).not.toBe(tries[0]!.sealedEmoji);
  });

  it('is remembered as sent only for exactly the bytes this browser made', async () => {
    world.sending.push(
      { epoch: 1, key: KEY },
      { epoch: 1, key: KEY },
      { epoch: 1, key: KEY },
    );
    let fields!: { id: string; epoch: number; sealedEmoji: string; signature: string };
    await sendReaction('chat', 'm_target', '❤️', async (f) => void (fields = f));
    const stored = {
      id: fields.id,
      deviceId: 'my-laptop',
      epoch: 1,
      sealedEmoji: fields.sealedEmoji,
      signature: fields.signature,
      user: { id: 'me' },
    };
    // The server returned other bytes under the id: not remembered (it would be opened, and fail).
    const altered = { ...stored, sealedEmoji: b64(new Uint8Array(284)) };
    reactionSentAs('chat', 'm_target', altered);
    expect(peekReaction('chat', 'm_target', altered)).toBeUndefined();
    expect(peekReaction('chat', 'm_target', stored)).toBeUndefined();

    let again!: typeof fields;
    await sendReaction('chat', 'm_target', '🙏', async (f) => void (again = f));
    const mine = {
      ...stored,
      id: again.id,
      sealedEmoji: again.sealedEmoji,
      signature: again.signature,
    };
    reactionSentAs('chat', 'm_target', mine);
    expect(peekReaction('chat', 'm_target', mine)).toEqual({ ok: true, emoji: '🙏' });

    // Nor when the signature is another one under the id.
    let third!: typeof fields;
    await sendReaction('chat', 'm_target', '🔥', async (f) => void (third = f));
    const forged = {
      ...stored,
      id: third.id,
      sealedEmoji: third.sealedEmoji,
      signature: b64(new Uint8Array(4627)),
    };
    reactionSentAs('chat', 'm_target', forged);
    expect(peekReaction('chat', 'm_target', forged)).toBeUndefined();
  });
});
