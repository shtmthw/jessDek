// @vitest-environment node
import { sign } from '@/lib/pqc';
import type { Job, Reply } from './openWorker';
import { sealReaction, type ReactionWhere } from './reactionSeal';
import { sealMessage, signedBytes, type MessageWhere, type SealedMessage } from './seal';

/**
 * The worker that checks and opens messages (openWorker.ts), driven the way a browser drives it:
 * by messages in, replies out. The worker file talks to `self`, which node doesn't have, so it is
 * stood in for here. What must hold: a forged message is refused by the signature check in the
 * worker itself, a message under the wrong key doesn't open, and the epoch key it was handed is
 * cleared once used.
 */

const replies: Reply[] = [];
const scope = globalThis as unknown as Record<string, unknown>;
scope.self = globalThis;
scope.postMessage = (reply: Reply) => replies.push(reply);
await import('./openWorker');
const onmessage = scope.onmessage as (e: { data: { id: number; job: Job } }) => Promise<void>;

let nextId = 1;
async function ask(job: Job): Promise<Reply> {
  const id = nextId++;
  await onmessage({ data: { id, job } });
  return replies.find((r) => r.id === id)!;
}

const bob = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const mallory = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const KEY = new Uint8Array(32).fill(5);
const where: MessageWhere = {
  conversationId: 'chat',
  messageId: 'm_1',
  senderId: 'bob',
  deviceId: 'bob-phone',
  epoch: 1,
};
async function seal(signer = bob, w = where): Promise<SealedMessage> {
  return sealMessage(
    w,
    KEY,
    { body: { text: 'hello', sentAt: 1, seq: 1 }, replyToId: null, attachments: [] },
    async (bytes) => sign.sign('message', bytes, signer.secretKey),
  );
}

describe('the worker', () => {
  it('verifies, then opens, a message', async () => {
    const stored = await seal();
    expect(await ask({ op: 'verify', where, stored, senderKey: bob.publicKey })).toMatchObject({
      ok: true,
    });
    const opened = await ask({ op: 'open', where, stored, epochKey: KEY.slice() });
    expect(opened).toMatchObject({ ok: true, value: { body: { text: 'hello' } } });
  });

  it('fails: a message signed by another key, a missing key, or another place', async () => {
    const forged = await seal(mallory);
    expect(await ask({ op: 'verify', where, stored: forged, senderKey: bob.publicKey })).toEqual(
      expect.objectContaining({ ok: false, code: 'SIGNATURE' }),
    );
    const stored = await seal();
    expect(await ask({ op: 'verify', where, stored, senderKey: null })).toEqual(
      expect.objectContaining({ ok: false, code: 'UNTRUSTED' }),
    );
    expect(
      await ask({
        op: 'verify',
        where: { ...where, conversationId: 'elsewhere' },
        stored,
        senderKey: bob.publicKey,
      }),
    ).toEqual(expect.objectContaining({ ok: false, code: 'SIGNATURE' }));
  });

  it('fails: opening under another key, or in another place, and says only that it didn’t open', async () => {
    const stored = await seal();
    const wrongKey = await ask({ op: 'open', where, stored, epochKey: new Uint8Array(32).fill(6) });
    expect(wrongKey).toEqual({ id: expect.any(Number), ok: false, code: 'OPEN' });
    const moved = await ask({
      op: 'open',
      where: { ...where, messageId: 'm_2' },
      stored,
      epochKey: KEY.slice(),
    });
    expect(moved).toMatchObject({ ok: false, code: 'OPEN' });
  });

  it('clears the epoch key it was given, used or not', async () => {
    const stored = await seal();
    const given = KEY.slice();
    await ask({ op: 'open', where, stored, epochKey: given });
    expect([...given].every((b) => b === 0)).toBe(true);
    const failed = new Uint8Array(32).fill(6);
    await ask({ op: 'open', where, stored, epochKey: failed });
    expect([...failed].every((b) => b === 0)).toBe(true);
  });

  it('checks the signature over the same bytes the sender signed', async () => {
    const stored = await seal();
    expect(
      sign.verify('message', stored.signature, signedBytes(where, stored), bob.publicKey),
    ).toBe(true);
  });
});

describe('the worker, for reactions (step 8)', () => {
  const at: ReactionWhere = {
    conversationId: 'chat',
    messageId: 'm_1',
    reactionId: 'r_1',
    reactorId: 'bob',
    deviceId: 'bob-phone',
    epoch: 1,
  };
  const react = (signer = bob) =>
    sealReaction(at, KEY, '🙏', async (bytes) => sign.sign('message', bytes, signer.secretKey));

  it('verifies, then opens, a reaction; refuses a forged one; clears the key', async () => {
    const stored = await react();
    expect(
      await ask({ op: 'verifyReaction', where: at, stored, senderKey: bob.publicKey }),
    ).toMatchObject({ ok: true });
    const given = KEY.slice();
    expect(await ask({ op: 'openReaction', where: at, stored, epochKey: given })).toMatchObject({
      ok: true,
      value: '🙏',
    });
    expect([...given].every((b) => b === 0)).toBe(true);

    const forged = await react(mallory);
    expect(
      await ask({ op: 'verifyReaction', where: at, stored: forged, senderKey: bob.publicKey }),
    ).toMatchObject({ ok: false, code: 'SIGNATURE' });
    expect(
      await ask({
        op: 'verifyReaction',
        where: { ...at, reactionId: 'r_2' },
        stored,
        senderKey: bob.publicKey,
      }),
    ).toMatchObject({ ok: false, code: 'SIGNATURE' });
    const moved = await ask({
      op: 'openReaction',
      where: { ...at, messageId: 'm_2' },
      stored,
      epochKey: KEY.slice(),
    });
    expect(moved).toMatchObject({ ok: false, code: 'OPEN' });
  });
});
