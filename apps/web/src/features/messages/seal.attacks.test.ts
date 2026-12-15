// @vitest-environment node
import { encodeFields, kdf, sign, uint32 } from '@/lib/pqc';
import {
  decodeAttachment,
  decodeBody,
  encodeBody,
  encodePadded,
  PAD_TO,
  type AttachmentDetails,
} from './payload';
import {
  messageKey,
  OpenError,
  openMessage,
  sealMessage,
  signedBytes,
  type MessageWhere,
  type OpenFailure,
  type SealedMessage,
} from './seal';

/**
 * Sealing and signing a message (CRYPTO.md §3, message encryption step 4), attacked. The server
 * stores and relays every message, so it can move, change or swap anything it holds; another
 * member holds the sender's epoch key (they need it to read), so a shared key alone must never be
 * enough to forge. Every attack must fail, and controls show the honest message opens.
 */

const alice = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const mallory = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
const signer = (k: { secretKey: Uint8Array }) => async (b: Uint8Array) =>
  sign.sign('message', b, k.secretKey);

const epochKey = crypto.getRandomValues(new Uint8Array(32));
const where: MessageWhere = {
  conversationId: 'chat-1',
  messageId: 'm_AAAAAAAAAAAAAAAAAAAAAA',
  senderId: 'alice',
  deviceId: 'alice-phone',
  epoch: 3,
};
const photo: AttachmentDetails & { kind: 'IMAGE'; size: number; posterSize: null } = {
  kind: 'IMAGE',
  size: 123_456,
  posterSize: null,
  mimeType: 'image/jpeg',
  name: 'beach.jpg',
  width: 1200,
  height: 800,
  durationMs: null,
  digest: 'a'.repeat(96),
  thumbhash: 'abcd',
  posterDigest: null,
  posterMime: null,
};
const video: AttachmentDetails & { kind: 'VIDEO'; size: number; posterSize: number } = {
  kind: 'VIDEO',
  size: 9_000_000,
  posterSize: 40_000,
  mimeType: 'video/mp4',
  name: 'wave.mp4',
  width: 1920,
  height: 1080,
  durationMs: 12_345,
  digest: 'b'.repeat(96),
  thumbhash: null,
  posterDigest: 'c'.repeat(96),
  posterMime: 'image/jpeg',
};
const message = {
  body: { text: 'see you at 6 🌊', sentAt: 1_765_000_000_000, seq: 7 },
  replyToId: 'm_BBBBBBBBBBBBBBBBBBBBBB',
  attachments: [photo, video],
};

let sealed: SealedMessage;
beforeAll(async () => {
  sealed = await sealMessage(where, epochKey, message, signer(alice));
});

async function refusal(p: Promise<unknown>): Promise<OpenFailure> {
  try {
    await p;
  } catch (err) {
    if (err instanceof OpenError) return err.code;
    throw err;
  }
  throw new Error('the attack succeeded');
}
const open = (s: SealedMessage, w = where, key: Uint8Array | null = alice.publicKey) =>
  openMessage(w, s, key, epochKey);

describe('control: an honest message', () => {
  it('opens to exactly the text and file details that were sealed', async () => {
    const opened = await open(sealed);
    expect(opened.body).toEqual(message.body);
    expect(opened.attachments).toEqual([photo, video]);
  });

  it('pads: payloads of 1 byte and 256 bytes (229 of text, with its framing) seal to the same size', async () => {
    const sizes = await Promise.all(
      ['x', 'y'.repeat(200), 'z'.repeat(229)].map(async (text) => {
        const s = await sealMessage(
          where,
          epochKey,
          { ...message, body: { ...message.body, text }, attachments: [] },
          signer(alice),
        );
        return s.sealedBody.length;
      }),
    );
    expect(new Set(sizes).size).toBe(1);
    expect(sizes[0]).toBe(PAD_TO + 12 + 16); // 284: one step, plus nonce and tag
    // A longer one moves up a whole step.
    const long = await sealMessage(
      where,
      epochKey,
      { ...message, body: { ...message.body, text: 'w'.repeat(230) }, attachments: [] },
      signer(alice),
    );
    expect(long.sealedBody.length).toBe(2 * PAD_TO + 28);
  });

  it('a file’s name length doesn’t show either: details are padded too', async () => {
    const short = await sealMessage(
      where,
      epochKey,
      { ...message, attachments: [{ ...photo, name: 'a' }] },
      signer(alice),
    );
    const long = await sealMessage(
      where,
      epochKey,
      { ...message, attachments: [{ ...photo, name: 'b'.repeat(100) }] },
      signer(alice),
    );
    expect(short.attachments[0]!.sealed.length).toBe(long.attachments[0]!.sealed.length);
  });
});

describe('attack: the server changes what it stores', () => {
  const flip = (b: Uint8Array, i = 20) => {
    const c = b.slice();
    c[i]! ^= 1;
    return c;
  };

  it('one changed byte of the body, a file’s details or the signature fails the signature', async () => {
    expect(await refusal(open({ ...sealed, sealedBody: flip(sealed.sealedBody) }))).toBe(
      'SIGNATURE',
    );
    const attachments = sealed.attachments.map((a, i) =>
      i === 1 ? { ...a, sealed: flip(a.sealed) } : a,
    );
    expect(await refusal(open({ ...sealed, attachments }))).toBe('SIGNATURE');
    expect(await refusal(open({ ...sealed, signature: flip(sealed.signature) }))).toBe('SIGNATURE');
  });

  it('changing any plain, signed field fails the signature', async () => {
    const changes: SealedMessage[] = [
      { ...sealed, replyToId: 'm_CCCCCCCCCCCCCCCCCCCCCC' },
      { ...sealed, replyToId: null },
      { ...sealed, attachments: [{ ...sealed.attachments[0]!, size: 1 }, sealed.attachments[1]!] },
      {
        ...sealed,
        attachments: [{ ...sealed.attachments[0]!, kind: 'VIDEO' }, sealed.attachments[1]!],
      },
      {
        ...sealed,
        attachments: [sealed.attachments[0]!, { ...sealed.attachments[1]!, posterSize: 1 }],
      },
      { ...sealed, attachments: [sealed.attachments[1]!, sealed.attachments[0]!] }, // reordered
      { ...sealed, attachments: [sealed.attachments[0]!] }, // one dropped
    ];
    for (const changed of changes) expect(await refusal(open(changed))).toBe('SIGNATURE');
  });

  it('the same message moved to another chat, id, sender, device or epoch fails the signature', async () => {
    for (const moved of [
      { ...where, conversationId: 'chat-2' },
      { ...where, messageId: 'm_DDDDDDDDDDDDDDDDDDDDDD' },
      { ...where, senderId: 'bob' },
      { ...where, deviceId: 'alice-laptop' },
      { ...where, epoch: 4 },
    ])
      expect(await refusal(open(sealed, moved))).toBe('SIGNATURE');
  });

  it('a signature swapped in from another message fails', async () => {
    const other = await sealMessage(
      { ...where, messageId: 'm_EEEEEEEEEEEEEEEEEEEEEE' },
      epochKey,
      message,
      signer(alice),
    );
    expect(await refusal(open({ ...sealed, signature: other.signature }))).toBe('SIGNATURE');
  });
});

describe('attack: forging and replaying', () => {
  it('Mallory holds Alice’s epoch key (every recipient does) but can’t sign as Alice’s device', async () => {
    const forged = await sealMessage(
      where,
      epochKey,
      { ...message, body: { ...message.body, text: 'pay me' } },
      signer(mallory),
    );
    expect(await refusal(open(forged))).toBe('SIGNATURE');
  });

  it('a sender this browser doesn’t trust is refused before anything is checked', async () => {
    expect(await refusal(open(sealed, where, null))).toBe('UNTRUSTED');
  });

  it('an old body replayed under a new id, re-signed by the sending device itself, still doesn’t open (AAD)', async () => {
    // A signature over the new place is what a buggy or compromised sending client could produce.
    // The ciphertext's AAD still names the old place, so it doesn't open anywhere else.
    for (const moved of [
      { ...where, messageId: 'm_FFFFFFFFFFFFFFFFFFFFFF' },
      { ...where, conversationId: 'chat-2' },
      { ...where, epoch: 4 },
      { ...where, deviceId: 'alice-laptop' },
    ]) {
      const unsigned = {
        replyToId: sealed.replyToId,
        sealedBody: sealed.sealedBody,
        attachments: [],
      };
      const resigned = {
        ...unsigned,
        signature: sign.sign('message', signedBytes(moved, unsigned), alice.secretKey),
      };
      expect(await refusal(open(resigned, moved))).toBe('OPEN');
    }
    // A body passed off as an attachment's details, or the other way round (field and position).
    const asAttachment = {
      replyToId: null,
      sealedBody: sealed.attachments[0]!.sealed,
      attachments: [{ ...sealed.attachments[0]!, sealed: sealed.sealedBody }],
    };
    const signedAs = {
      ...asAttachment,
      signature: sign.sign('message', signedBytes(where, asAttachment), alice.secretKey),
    };
    expect(await refusal(open(signedAs))).toBe('OPEN');
  });

  it('a message under another epoch’s key doesn’t open', async () => {
    const otherKey = crypto.getRandomValues(new Uint8Array(32));
    await expect(openMessage(where, sealed, alice.publicKey, otherKey)).rejects.toMatchObject({
      code: 'OPEN',
    });
  });
});

describe('keys and nonces', () => {
  it('the message key is kdf(message, E, label ‖ chat ‖ sender ‖ epoch ‖ id): one per message', () => {
    const expected = kdf(
      'message',
      epochKey,
      encodeFields(
        'jessdek/v1/message-key',
        'chat-1',
        'alice',
        uint32(3, 'epoch'),
        where.messageId,
      ),
    );
    expect(messageKey(epochKey, where)).toEqual(expected);
    const keys = [
      where,
      { ...where, messageId: 'm_GGGGGGGGGGGGGGGGGGGGGG' },
      { ...where, conversationId: 'chat-2' },
      { ...where, senderId: 'bob' },
      { ...where, epoch: 4 },
    ].map((w) => Buffer.from(messageKey(epochKey, w)).toString('hex'));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('every part of a message gets its own random nonce, and resealing gives new ones', async () => {
    const nonces = (s: SealedMessage) =>
      [s.sealedBody, ...s.attachments.map((a) => a.sealed)].map((b) =>
        Buffer.from(b.subarray(0, 12)).toString('hex'),
      );
    const again = await sealMessage(where, epochKey, message, signer(alice));
    const all = [...nonces(sealed), ...nonces(again)];
    expect(new Set(all).size).toBe(all.length);
    expect(again.sealedBody).not.toEqual(sealed.sealedBody);
  });
});

describe('the payload format', () => {
  it('round-trips, and refuses anything but zeros after the fields', () => {
    const body = encodeBody(message.body);
    expect(decodeBody(body)).toEqual(message.body);
    expect(
      decodeAttachment(encodePadded(['image/png', 'x', '1', '1', '', 'd', '', '', ''])),
    ).toMatchObject({
      durationMs: null,
      thumbhash: null,
    });
    const dirty = body.slice();
    dirty[dirty.length - 1] = 1;
    expect(() => decodeBody(dirty)).toThrow();
    expect(() => decodeBody(body.subarray(0, 255))).toThrow(); // not a whole step
    const v2 = body.slice();
    v2[0] = 2;
    expect(() => decodeBody(v2)).toThrow();
  });

  it('a signed, sealed body that doesn’t decode is MALFORMED, not shown', async () => {
    // The sender can seal anything: the receiver treats what opens as untrusted input.
    const { messageCipher, messageAad } = await import('@/lib/pqc');
    const key = messageKey(epochKey, where);
    const nonce = new Uint8Array(12).fill(9);
    const junk = new Uint8Array(PAD_TO).fill(7);
    const ct = await (
      await messageCipher(key)
    ).seal(nonce, junk, messageAad({ ...where, field: 'body', position: 0 }));
    const sealedBody = new Uint8Array([...nonce, ...ct]);
    const unsigned = { replyToId: null, sealedBody, attachments: [] };
    const bad = {
      ...unsigned,
      signature: sign.sign('message', signedBytes(where, unsigned), alice.secretKey),
    };
    expect(await refusal(open(bad))).toBe('MALFORMED');
  });
});
