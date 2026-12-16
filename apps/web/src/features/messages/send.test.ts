// @vitest-environment node
import { sign } from '@/lib/pqc';
import type { PreparedAttachment } from '@/features/media/prepare';
import type { Openable, Shown } from './open';
import { openMessage, type MessageWhere } from './seal';

/**
 * Sealing a message to send (send.ts). Real sealing and signing; the epoch, the device and the
 * counter are fakes. What must hold: nothing in the clear leaves, a message is sealed once (a retry
 * sends the same bytes, never a second sealing under the same key), and a sent message is only
 * remembered as sent when the server stored exactly the bytes this browser made. Step 7: every
 * attempt brings the key up to date first, and a message the server refused because its key was
 * replaced is sealed again under a newer one, never sent under the old one again.
 */

const phone = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const KEY = new Uint8Array(32).fill(3);
const world = vi.hoisted(() => ({
  device: null as null | { userId: string; deviceId: string },
  epochCalls: 0,
  /** This user's latest epoch, as the fake `sendingEpoch` hands it out. */
  latest: 4,
  afters: [] as number[],
  seqs: 0,
  /** The next signing throws (a crypto or worker error, say). */
  signFails: false,
  remembered: [] as { conversationId: string; id: string; shown: Shown }[],
}));
const secretKey = phone.secretKey;

vi.mock('@/features/devices', () => ({
  getDevice: () => world.device,
  nextMessageSeq: async () => ++world.seqs,
  signMessage: async (bytes: Uint8Array) => {
    if (world.signFails) {
      world.signFails = false;
      throw new Error('signing failed');
    }
    return sign.sign('message', bytes, secretKey);
  },
}));
vi.mock('./epochs', () => ({
  sendingEpoch: async (_chat: string, { after = 0 }: { after?: number } = {}) => {
    world.epochCalls++;
    world.afters.push(after);
    world.latest = Math.max(world.latest, after + 1);
    return {
      key: world.latest === 4 ? KEY : new Uint8Array(32).fill(world.latest),
      epoch: world.latest,
    };
  },
}));
vi.mock('./open', () => ({
  remember: (conversationId: string, m: Openable, shown: Shown) =>
    world.remembered.push({ conversationId, id: m.id, shown }),
}));

const { sealOutgoing, sendSealed, sentAs, forgetSealed } = await import('./send');
const { fromBase64 } = await import('@/features/devices/api');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

const out = (over: Record<string, unknown> = {}) => ({
  id: 'm_1',
  conversationId: 'chat',
  text: '  the launch code is 4821  ',
  replyToId: null,
  files: [] as PreparedAttachment[],
  ...over,
});
const photo = {
  kind: 'IMAGE',
  size: 1234,
  mimeType: 'image/webp',
  name: 'beach.webp',
  width: 1600,
  height: 900,
  digest: 'a'.repeat(96),
  thumbhash: null,
} as unknown as PreparedAttachment;

beforeEach(() => {
  world.device = { userId: 'alice', deviceId: 'alice-phone' };
  world.epochCalls = 0;
  world.latest = 4;
  world.afters = [];
  world.seqs = 0;
  world.signFails = false;
  world.remembered = [];
  forgetSealed('m_1');
  forgetSealed('m_2');
});

describe('sealing a message to send', () => {
  it('sends only ciphertext, which opens to the text under the epoch key and this device’s place', async () => {
    const fields = await sealOutgoing(out({ files: [photo] }));
    const wire = JSON.stringify(fields);
    for (const secret of ['launch code', '4821', 'beach.webp', 'a'.repeat(96)])
      expect(wire).not.toContain(secret);
    expect(Buffer.from(fields.sealedBody, 'base64').includes(Buffer.from('4821'))).toBe(false);
    expect(fields.epoch).toBe(4);
    const where: MessageWhere = {
      conversationId: 'chat',
      messageId: 'm_1',
      senderId: 'alice',
      deviceId: 'alice-phone',
      epoch: 4,
    };
    const opened = await openMessage(
      where,
      {
        replyToId: null,
        sealedBody: fromBase64(fields.sealedBody),
        signature: fromBase64(fields.signature),
        attachments: fields.attachments!.map((a) => ({
          kind: a.kind,
          size: a.size,
          posterSize: a.posterSize,
          sealed: fromBase64(a.sealed),
        })),
      },
      phone.publicKey,
      KEY,
    );
    expect(opened.body).toMatchObject({ text: 'the launch code is 4821', seq: 1 }); // trimmed
    expect(opened.attachments[0]).toMatchObject({ name: 'beach.webp', size: 1234 });
  });

  it('seals a message once: a retry sends the same bytes, and takes no new number', async () => {
    const first = await sealOutgoing(out());
    const again = await sealOutgoing(out());
    expect(again).toBe(first);
    expect(world.seqs).toBe(1);
  });

  it('a retry brings the key up to date before sending the kept bytes (step 7)', async () => {
    const first = await sealOutgoing(out());
    // Bob was removed since: the retry makes the new epoch first, so the server, which takes only the
    // latest key, refuses the kept bytes unless the first try was stored.
    world.latest = 5;
    expect(await sealOutgoing(out())).toBe(first);
    expect(world.epochCalls).toBe(2);
  });

  it('two messages with the same text are different bytes, and count up', async () => {
    const a = await sealOutgoing(out());
    const b = await sealOutgoing(out({ id: 'm_2' }));
    expect(b.sealedBody).not.toBe(a.sealedBody);
    expect(world.seqs).toBe(2);
  });

  it('seals again only after the kept bytes were dropped (a discarded message)', async () => {
    const first = await sealOutgoing(out());
    forgetSealed('m_1');
    const second = await sealOutgoing(out());
    expect(second.sealedBody).not.toBe(first.sealedBody);
  });

  it('a sealing that fails keeps its number: the retry takes no new one (no false gap)', async () => {
    world.signFails = true;
    await expect(sealOutgoing(out())).rejects.toThrow('signing failed');
    await sealOutgoing(out());
    await sealOutgoing(out({ id: 'm_2' }));
    expect(world.seqs).toBe(2); // m_1 is 1 (both tries), m_2 is 2
  });

  it('sign-out drops every kept message: nothing written by one account stays for the next', async () => {
    const first = await sealOutgoing(out());
    await runSignOutHooks();
    const after = await sealOutgoing(out());
    expect(after.sealedBody).not.toBe(first.sealedBody);
    expect(world.seqs).toBe(2);
  });

  it('fails: a device with no key seals nothing', async () => {
    world.device = null;
    await expect(sealOutgoing(out())).rejects.toMatchObject({ code: 'NO_DEVICE' });
    expect(world.epochCalls).toBe(0);
  });
});

describe('a message the server stored', () => {
  const stored = (fields: Awaited<ReturnType<typeof sealOutgoing>>, over = {}): Openable => ({
    id: 'm_1',
    senderDeviceId: 'alice-phone',
    epoch: fields.epoch,
    sealedBody: fields.sealedBody,
    signature: fields.signature,
    replyToId: null,
    sender: { id: 'alice' },
    attachments: (fields.attachments ?? []).map((a, i) => ({ ...a, id: `att${i}` })),
    ...over,
  });

  it('is remembered as sent, with what this browser wrote and the ids the server gave', async () => {
    const fields = await sealOutgoing(out({ files: [photo] }));
    sentAs('chat', stored(fields));
    expect(world.remembered).toHaveLength(1);
    expect(world.remembered[0]).toMatchObject({
      conversationId: 'chat',
      id: 'm_1',
      shown: { ok: true, text: 'the launch code is 4821', seq: 1, files: [{ id: 'att0' }] },
    });
  });

  it('fails: is not remembered when the stored bytes aren’t the ones this browser made', async () => {
    const fields = await sealOutgoing(out());
    sentAs('chat', stored(fields, { sealedBody: Buffer.alloc(284).toString('base64') }));
    sentAs('chat', stored(fields, { signature: Buffer.alloc(4627).toString('base64') }));
    sentAs('chat', stored(fields, { id: 'm_other' }));
    expect(world.remembered).toEqual([]);
  });
});

describe('a key replaced between sealing and sending (step 7)', () => {
  const stale = () =>
    Object.assign(new Error('There’s a newer key for this chat. Try again'), {
      graphQLErrors: [{ extensions: { code: 'CONFLICT', field: 'epoch', reason: 'STALE_EPOCH' } }],
    });

  it('is sealed again under the newer key, as the same message (id, time, number), and sent', async () => {
    const tries: Awaited<ReturnType<typeof sealOutgoing>>[] = [];
    const sent = await sendSealed(out(), async (fields) => {
      tries.push(fields);
      if (tries.length === 1) {
        world.latest = 5; // another of Alice's devices made epoch 5 meanwhile
        throw stale();
      }
      return 'stored';
    });
    expect(sent).toBe('stored');
    expect(tries.map((t) => t.epoch)).toEqual([4, 5]);
    expect(world.afters).toEqual([0, 4]); // the second sealing asked for a key newer than 4
    expect(tries[1]!.sealedBody).not.toBe(tries[0]!.sealedBody);
    expect(world.seqs).toBe(1);
    // It opens under the new key, with the first sealing's time and number.
    const opened = await openMessage(
      {
        conversationId: 'chat',
        messageId: 'm_1',
        senderId: 'alice',
        deviceId: 'alice-phone',
        epoch: 5,
      },
      {
        replyToId: null,
        sealedBody: fromBase64(tries[1]!.sealedBody),
        signature: fromBase64(tries[1]!.signature),
        attachments: [],
      },
      phone.publicKey,
      new Uint8Array(32).fill(5),
    );
    expect(opened.body).toMatchObject({ text: 'the launch code is 4821', seq: 1 });
    // And a retry after that sends the new bytes, not the refused ones.
    expect(await sealOutgoing(out())).toBe(tries[1]);
  });

  it('fails: the refused bytes are never sent again, even when the server serves the old key as the latest', async () => {
    const tries: number[] = [];
    await sendSealed(out(), async (fields) => {
      tries.push(fields.epoch);
      if (tries.length === 1) throw stale();
      return 'stored';
    });
    expect(tries).toEqual([4, 5]);
  });

  it('gives up after two more sealings, and other errors are never sealed again', async () => {
    let calls = 0;
    await expect(
      sendSealed(out(), async () => {
        calls++;
        throw stale();
      }),
    ).rejects.toThrow('newer key');
    expect(calls).toBe(3);
    forgetSealed('m_1');
    calls = 0;
    await expect(
      sendSealed(out(), async () => {
        calls++;
        throw new Error('You’re sending messages too fast');
      }),
    ).rejects.toThrow('too fast');
    expect(calls).toBe(1);
  });
});
