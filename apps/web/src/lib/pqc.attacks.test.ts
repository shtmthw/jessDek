// @vitest-environment node
import { p384 } from '@noble/curves/nist.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { handshakeBinding, sessionKey } from '@/features/media/secure';
import {
  aes256gcm,
  checkKemKey,
  encodeFields,
  fingerprint,
  kdf,
  kem,
  messageAad,
  messageCipher,
  sign,
  signKemKey,
  transcriptHash,
  type MessagePlace,
} from './pqc';
import cfrgFile from './vectors/cfrg/mlkem1024_p384.json';

/**
 * Fail checks for the suite itself. Each test plays an attacker against the primitives in pqc.ts,
 * and the attack must FAIL. Where an attack could fail for the wrong reason (a bug in the attack),
 * a control runs the same procedure with the missing secret supplied and shows that it succeeds.
 */

interface HybridVector {
  encapsulation_key: string;
  decapsulation_key_pq: string;
  decapsulation_key_t: string;
  ciphertext: string;
  shared_secret: string;
}
const vectors = (cfrgFile as unknown as { vectors: HybridVector[] }).vectors;
const ML_KEM = 1568; // ML-KEM-1024's share of a public key or ciphertext; P-384's point follows
const LABEL = utf8ToBytes('MLKEM1024-P384');

/** The hybrid's combining step, rebuilt from its parts (CFRG MLKEM1024-P384: P-384 gives x only). */
const combine = (ssPq: Uint8Array, ssT: Uint8Array, ct: Uint8Array, ek: Uint8Array) =>
  bytesToHex(sha3_256(concatBytes(ssPq, ssT, ct.subarray(ML_KEM), ek.subarray(ML_KEM), LABEL)));
const p384Secret = (scalar: Uint8Array, point: Uint8Array) =>
  p384.getSharedSecret(scalar, point, false).subarray(1, 49);
const parts = (t: HybridVector) => {
  const ek = hexToBytes(t.encapsulation_key);
  const ct = hexToBytes(t.ciphertext);
  const mlkemSecret = ml_kem1024.keygen(hexToBytes(t.decapsulation_key_pq)).secretKey;
  return {
    ek,
    ct,
    ssPq: ml_kem1024.decapsulate(ct.subarray(0, ML_KEM), mlkemSecret),
    ssT: p384Secret(hexToBytes(t.decapsulation_key_t), ct.subarray(ML_KEM)),
  };
};

describe('attack: a quantum computer breaks one half of the key exchange', () => {
  it('control: with both halves, the rebuilt combiner gives the real shared secret', () => {
    for (const t of vectors) {
      const { ek, ct, ssPq, ssT } = parts(t);
      expect(combine(ssPq, ssT, ct, ek)).toBe(t.shared_secret);
    }
  });

  it('fails: knowing the P-384 secret (Shor) without ML-KEM’s gives no shared secret', () => {
    for (const t of vectors) {
      const { ek, ct, ssT } = parts(t);
      const guesses = [
        new Uint8Array(32),
        // The attacker's own ML-KEM key on the captured ciphertext (implicit rejection).
        ml_kem1024.decapsulate(ct.subarray(0, ML_KEM), ml_kem1024.keygen().secretKey),
        sha3_256(ct.subarray(0, ML_KEM)),
      ];
      for (const ssPq of guesses) expect(combine(ssPq, ssT, ct, ek)).not.toBe(t.shared_secret);
    }
  });

  it('fails: knowing the ML-KEM secret (a flaw in ML-KEM) without P-384’s gives no shared secret', () => {
    for (const t of vectors) {
      const { ek, ct, ssPq } = parts(t);
      const ownScalar = p384.utils.randomSecretKey();
      const guesses = [
        new Uint8Array(48),
        p384Secret(ownScalar, ct.subarray(ML_KEM)), // the attacker's own P-384 key
        p384Secret(ownScalar, ek.subarray(ML_KEM)),
      ];
      for (const ssT of guesses) expect(combine(ssPq, ssT, ct, ek)).not.toBe(t.shared_secret);
    }
  });
});

describe('attack: recover a shared secret from what crosses the wire', () => {
  it('fails: decapsulating a captured ciphertext with any other key', () => {
    const { publicKey, secretKey } = kem.keygen();
    const { cipherText, sharedSecret } = kem.encapsulate(publicKey);
    expect(bytesToHex(kem.decapsulate(cipherText, secretKey))).toBe(bytesToHex(sharedSecret)); // control
    for (let i = 0; i < 8; i++) {
      const stranger = kem.keygen().secretKey;
      expect(bytesToHex(kem.decapsulate(cipherText, stranger))).not.toBe(bytesToHex(sharedSecret));
    }
  });

  it('fails: altering the ciphertext to steer the secret', () => {
    const { publicKey, secretKey } = kem.keygen();
    const { cipherText, sharedSecret } = kem.encapsulate(publicKey);
    for (const at of [0, 700, ML_KEM - 1]) {
      const bent = cipherText.slice();
      bent[at]! ^= 0x01;
      expect(bytesToHex(kem.decapsulate(bent, secretKey))).not.toBe(bytesToHex(sharedSecret));
    }
    // Bending the P-384 point makes it invalid, which is refused outright.
    const bent = cipherText.slice();
    bent[bent.length - 1]! ^= 0x01;
    expect(() => kem.decapsulate(bent, secretKey)).toThrow();
  });

  it('fails: keys or ciphertexts of the wrong length', () => {
    const { publicKey, secretKey } = kem.keygen();
    const { cipherText } = kem.encapsulate(publicKey);
    expect(() => kem.encapsulate(publicKey.subarray(1))).toThrow();
    expect(() => kem.decapsulate(concatBytes(cipherText, new Uint8Array(1)), secretKey)).toThrow();
  });
});

describe('attack: open sealed data without the right key, nonce or bytes', () => {
  const key = new Uint8Array(32).map((_, i) => i + 1);
  const iv = new Uint8Array(12).map((_, i) => 0xa0 + i);
  const secret = utf8ToBytes('a photo’s bytes, which nobody else may read');

  describe.each([
    ['WebCrypto', true],
    ['the plain-HTTP fallback', false],
  ] as const)('with %s', (_name, native) => {
    async function sealed() {
      const aead = await aes256gcm(key, native);
      const frame = await aead.seal(iv, secret);
      expect(bytesToHex(await aead.open(iv, frame))).toBe(bytesToHex(secret)); // control
      return frame;
    }

    it('fails: the wrong key', async () => {
      const frame = await sealed();
      const wrong = key.slice();
      wrong[0]! ^= 1;
      await expect((await aes256gcm(wrong, native)).open(iv, frame)).rejects.toThrow();
    });

    it('fails: the wrong nonce (another frame’s counter, or the other direction)', async () => {
      const frame = await sealed();
      for (const at of [0, 11]) {
        const other = iv.slice();
        other[at]! ^= 1;
        await expect((await aes256gcm(key, native)).open(other, frame)).rejects.toThrow();
      }
    });

    it('fails: any changed, cut or added byte', async () => {
      const frame = await sealed();
      const aead = await aes256gcm(key, native);
      for (const at of [0, Math.floor(frame.length / 2), frame.length - 1]) {
        const bent = frame.slice();
        bent[at]! ^= 0x80;
        await expect(aead.open(iv, bent)).rejects.toThrow();
      }
      await expect(aead.open(iv, frame.subarray(0, frame.length - 1))).rejects.toThrow();
      await expect(aead.open(iv, frame.subarray(0, 16))).rejects.toThrow();
      await expect(aead.open(iv, concatBytes(frame, new Uint8Array(1)))).rejects.toThrow();
    });
  });
});

describe('attack: move a sealed message somewhere else', () => {
  const secret = new Uint8Array(32).fill(5);
  const key = kdf('message', secret, utf8ToBytes('chat, epoch, message'));
  const nonce = new Uint8Array(12).fill(1);
  const plain = utf8ToBytes('the vault opens at nine');
  const place: MessagePlace = {
    conversationId: 'chat-1',
    messageId: 'm_AAAAAAAAAAAAAAAAAAAAAA',
    senderId: 'alice',
    deviceId: 'alice-phone',
    field: 'body',
    position: 0,
    epoch: 1,
  };
  /** Every way to move it: one part of its place changed, the rest (and the key) the same. */
  const moves: [string, Partial<MessagePlace>][] = [
    ['another conversation', { conversationId: 'chat-2' }],
    ['another message id (a replay)', { messageId: 'm_BBBBBBBBBBBBBBBBBBBBBA' }],
    ['another sender', { senderId: 'mallory' }],
    ['another of the sender’s devices', { deviceId: 'alice-laptop' }],
    ['another field', { field: 'reaction' }],
    ['another position', { position: 1 }],
    ['another epoch', { epoch: 2 }],
  ];

  describe.each([
    ['WebCrypto', true],
    ['the plain-HTTP fallback', false],
  ] as const)('with %s', (_name, native) => {
    const seal = async () =>
      (await messageCipher(key, native)).seal(nonce, plain, messageAad(place));

    it('control: in its own place it opens', async () => {
      const cipher = await messageCipher(key, native);
      // The receiver's own copy of the place, not the sender's object.
      expect(await cipher.open(nonce, await seal(), messageAad({ ...place }))).toEqual(plain);
    });

    it.each(moves)('fails: moved to %s', async (_where, change) => {
      const cipher = await messageCipher(key, native);
      const moved = messageAad({ ...place, ...change });
      await expect(cipher.open(nonce, await seal(), moved)).rejects.toThrow();
    });

    it('fails: sealed without AAD, or opened without it', async () => {
      const raw = await aes256gcm(key, native);
      const cipher = await messageCipher(key, native);
      const bare = await raw.seal(nonce, plain);
      await expect(cipher.open(nonce, bare, messageAad(place))).rejects.toThrow();
      await expect(raw.open(nonce, await seal())).rejects.toThrow();
      expect(await raw.open(nonce, bare)).toEqual(plain); // control: the attack's own sealing works
    });

    it('fails: sealed in the media context (its key, or its label in the AAD)', async () => {
      const cipher = await messageCipher(key, native);
      const aad = messageAad(place);
      const mediaKey = kdf('media', secret, utf8ToBytes('chat, epoch, message'));
      const underMediaKey = await (await messageCipher(mediaKey, native)).seal(nonce, plain, aad);
      await expect(cipher.open(nonce, underMediaKey, aad)).rejects.toThrow();
      const label = utf8ToBytes('jessdek/v1/media');
      const mediaAad = concatBytes(
        encodeFields(label),
        aad.subarray(4 + 'jessdek/v1/message'.length),
      );
      const underMediaLabel = await cipher.seal(nonce, plain, mediaAad);
      await expect(cipher.open(nonce, underMediaLabel, aad)).rejects.toThrow();
    });

    it('fails: message code that forgets the AAD gets an error, both ways', async () => {
      const cipher = await messageCipher(key, native);
      const bare = await (await aes256gcm(key, native)).seal(nonce, plain);
      for (const none of [new Uint8Array(0), undefined as unknown as Uint8Array]) {
        await expect(cipher.seal(nonce, plain, none)).rejects.toThrow('needs AAD');
        await expect(cipher.open(nonce, bare, none)).rejects.toThrow('needs AAD');
      }
    });
  });

  it('fails: text shifted from one part of the place into the next', () => {
    const a = messageAad({ ...place, senderId: 'alice', deviceId: 'phone' });
    const b = messageAad({ ...place, senderId: 'alicep', deviceId: 'hone' });
    expect(bytesToHex(a)).not.toBe(bytesToHex(b));
  });

  it('fails: a position or epoch that would wrap round to another one', () => {
    for (const n of [2 ** 32, -1, 0.5, NaN, undefined as unknown as number]) {
      expect(() => messageAad({ ...place, position: n })).toThrow('Invalid position');
      expect(() => messageAad({ ...place, epoch: n })).toThrow('Invalid epoch');
    }
    expect(() => messageAad({ ...place, epoch: 2 ** 32 - 1 })).not.toThrow(); // control
  });

  it('fails: a place with a part missing', () => {
    for (const part of ['conversationId', 'messageId', 'senderId', 'deviceId', 'field'] as const)
      expect(() => messageAad({ ...place, [part]: '' }), part).toThrow('whole place');
  });

  it('the AAD is exactly the documented bytes', () => {
    // Written out by hand, so a change to the layout (which would orphan stored messages) shows.
    const field = (b: Uint8Array) => concatBytes(new Uint8Array([0, 0, 0, b.length]), b);
    expect(bytesToHex(messageAad({ ...place, position: 2, epoch: 258 }))).toBe(
      bytesToHex(
        concatBytes(
          field(utf8ToBytes('jessdek/v1/message')),
          field(utf8ToBytes('chat-1')),
          field(utf8ToBytes('m_AAAAAAAAAAAAAAAAAAAAAA')),
          field(utf8ToBytes('alice')),
          field(utf8ToBytes('alice-phone')),
          field(utf8ToBytes('body')),
          field(new Uint8Array([0, 0, 0, 2])),
          field(new Uint8Array([0, 0, 1, 2])),
        ),
      ),
    );
  });
});

describe('attack: derive a working key from public values or another job’s key', () => {
  const shared = new Uint8Array(32).map((_, i) => 255 - i);
  const hello = new Uint8Array(1667).map((_, i) => i * 3);
  const accept = new Uint8Array(1667).map((_, i) => i * 5);
  const iv = new Uint8Array(12);
  const secret = utf8ToBytes('{"t":"get","requestId":"r-1","offset":0}');
  const binding = handshakeBinding({
    requestId: 'r-1',
    requester: { userId: 'bob', deviceId: 'bob-device' },
    holder: { userId: 'alice', deviceId: 'alice-device' },
  });

  async function frame() {
    const k = await aes256gcm(sessionKey(shared, hello, accept, binding));
    const sealed = await k.seal(iv, secret);
    expect(bytesToHex(await k.open(iv, sealed))).toBe(bytesToHex(secret)); // control
    return sealed;
  }
  const opens = async (candidate: Uint8Array, sealed: Uint8Array) =>
    (await aes256gcm(candidate))
      .open(iv, sealed)
      .then(() => true)
      .catch(() => false);

  it('fails: keys built only from the public handshake', async () => {
    const sealed = await frame();
    const transcript = transcriptHash(binding, hello, accept);
    const candidates = [
      new Uint8Array(32), // the all-zero key
      kdf('media', new Uint8Array(32), transcript),
      kdf('media', transcript, transcript),
      kdf('media', accept.subarray(2, 34), transcript),
      transcript.subarray(0, 32),
      sha3_256(concatBytes(hello, accept)),
    ];
    for (const k of candidates) expect(await opens(k, sealed)).toBe(false);
  });

  it('fails: the same secret under another transcript (a rewritten handshake)', async () => {
    const sealed = await frame();
    const rewritten = hello.slice();
    rewritten[1] = 1; // an older version byte
    expect(await opens(sessionKey(shared, rewritten, accept, binding), sealed)).toBe(false);
    expect(await opens(sessionKey(shared, accept, hello, binding), sealed)).toBe(false);
    expect(await opens(sessionKey(shared, hello, accept, new Uint8Array(0)), sealed)).toBe(false);
  });

  it('fails: a key made for chat messages, on a media frame', async () => {
    const sealed = await frame();
    const transcript = transcriptHash(binding, hello, accept);
    expect(await opens(kdf('message', shared, transcript), sealed)).toBe(false);
  });
});

describe('attack: forge an ML-DSA-87 signature (device keys)', () => {
  const { publicKey, secretKey } = sign.keygen(new Uint8Array(32).fill(7));
  const other = sign.keygen(new Uint8Array(32).fill(8));
  const message = utf8ToBytes('jessDek handshake under attack');
  const genuine = sign.sign('media', message, secretKey);

  it('control: a genuine signature verifies', () => {
    expect(sign.verify('media', genuine, message, publicKey)).toBe(true);
  });

  it('fails: random, zeroed, or truncated signatures, and malformed keys', () => {
    for (const forged of [
      crypto.getRandomValues(new Uint8Array(4627)),
      new Uint8Array(4627),
      genuine.subarray(0, 4626),
      new Uint8Array([...genuine, 0]),
      new Uint8Array(0),
    ])
      expect(sign.verify('media', forged, message, publicKey)).toBe(false);
    for (const key of [new Uint8Array(2592), publicKey.subarray(1), new Uint8Array(0)])
      expect(sign.verify('media', genuine, message, key)).toBe(false);
  });

  it('fails: any single bit changed in the signature or the message', () => {
    for (const at of [0, 1, 100, 2000, 4626]) {
      const bent = genuine.slice();
      bent[at]! ^= 0x01;
      expect(sign.verify('media', bent, message, publicKey), `signature byte ${at}`).toBe(false);
    }
    for (const at of [0, 10, message.length - 1]) {
      const bent = message.slice();
      bent[at]! ^= 0x01;
      expect(sign.verify('media', genuine, bent, publicKey), `message byte ${at}`).toBe(false);
    }
  });

  it('fails: another device’s key, or the right key in another job’s context', () => {
    expect(sign.verify('media', genuine, message, other.publicKey)).toBe(false);
    expect(sign.verify('message', genuine, message, publicKey)).toBe(false);
    expect(sign.verify('media', sign.sign('message', message, secretKey), message, publicKey)).toBe(
      false,
    );
  });

  it('fails: fields that run together into another list', () => {
    // Without the length prefixes, ("ab", "c") and ("a", "bc") would sign the same bytes.
    const one = encodeFields('ab', 'c');
    const two = encodeFields('a', 'bc');
    expect(bytesToHex(one)).not.toBe(bytesToHex(two));
    expect(sign.verify('media', sign.sign('media', one, secretKey), two, publicKey)).toBe(false);
  });

  it('fails: two devices, or one key under another person, sharing a fingerprint', () => {
    const a = fingerprint('bob', 'device-1', publicKey);
    expect(a).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(fingerprint('bob', 'device-1', publicKey)).toBe(a); // control: stable
    for (const b of [
      fingerprint('bob', 'device-1', other.publicKey),
      fingerprint('mallory', 'device-1', publicKey),
      fingerprint('bob', 'device-2', publicKey),
    ])
      expect(b).not.toBe(a);
  });
});

describe('attack: swap a device’s KEM key (what others will encrypt to)', () => {
  const alice = sign.keygen(new Uint8Array(32).fill(11));
  const mallory = sign.keygen(new Uint8Array(32).fill(12));
  const kemKey = kem.keygen(new Uint8Array(32).fill(13)).publicKey;
  const evilKem = kem.keygen(new Uint8Array(32).fill(14)).publicKey;
  const genuine = signKemKey('alice', alice.publicKey, kemKey, alice.secretKey);

  it('control: the device’s own signature over its KEM key checks out', () => {
    expect(checkKemKey('alice', alice.publicKey, kemKey, genuine)).toBe(true);
  });

  it('fails: the server puts its own KEM key beside the device’s signature', () => {
    expect(checkKemKey('alice', alice.publicKey, evilKem, genuine)).toBe(false);
  });

  it('fails: its own KEM key, signed by a key that isn’t the device’s', () => {
    const forged = signKemKey('alice', alice.publicKey, evilKem, mallory.secretKey);
    expect(checkKemKey('alice', alice.publicKey, evilKem, forged)).toBe(false);
    // Signed and checked with the attacker's own key, it holds: so the check must use the
    // signing key this browser already trusts for the device, never one listed beside the KEM key.
    const own = signKemKey('alice', mallory.publicKey, evilKem, mallory.secretKey);
    expect(checkKemKey('alice', mallory.publicKey, evilKem, own)).toBe(true);
    expect(checkKemKey('alice', alice.publicKey, evilKem, own)).toBe(false);
  });

  it('fails: a genuine KEM key and signature moved to another person or another device', () => {
    expect(checkKemKey('mallory', alice.publicKey, kemKey, genuine)).toBe(false);
    expect(checkKemKey('alice', mallory.publicKey, kemKey, genuine)).toBe(false);
  });

  it('fails: the device’s signature from another job (a media or message signature)', () => {
    const binding = encodeFields('alice', alice.publicKey, kemKey);
    for (const context of ['media', 'message'] as const)
      expect(
        checkKemKey('alice', alice.publicKey, kemKey, sign.sign(context, binding, alice.secretKey)),
      ).toBe(false);
    // And the other way round: a KEM-key signature never passes as a handshake's.
    expect(sign.verify('media', genuine, binding, alice.publicKey)).toBe(false);
    expect(sign.verify('kem-key', genuine, binding, alice.publicKey)).toBe(true); // control
  });

  it('fails: any single bit changed, or a KEM key or signature of the wrong length', () => {
    for (const at of [0, 832, 1664]) {
      const bent = kemKey.slice();
      bent[at]! ^= 0x01;
      expect(checkKemKey('alice', alice.publicKey, bent, genuine), `KEM key byte ${at}`).toBe(
        false,
      );
    }
    for (const at of [0, 4626]) {
      const bent = genuine.slice();
      bent[at]! ^= 0x01;
      expect(checkKemKey('alice', alice.publicKey, kemKey, bent), `signature byte ${at}`).toBe(
        false,
      );
    }
    expect(checkKemKey('alice', alice.publicKey, kemKey.subarray(1), genuine)).toBe(false);
    expect(checkKemKey('alice', alice.publicKey, new Uint8Array(0), genuine)).toBe(false);
    expect(checkKemKey('alice', alice.publicKey, kemKey, genuine.subarray(1))).toBe(false);
  });
});
