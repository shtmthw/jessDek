// @vitest-environment node
import { p384 } from '@noble/curves/nist.js';
import { sha3_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { sessionKey } from '@/features/media/secure';
import { aes256gcm, kdf, kem, transcriptHash } from './pqc';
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

describe('attack: derive a working key from public values or another job’s key', () => {
  const shared = new Uint8Array(32).map((_, i) => 255 - i);
  const hello = new Uint8Array(1667).map((_, i) => i * 3);
  const accept = new Uint8Array(1667).map((_, i) => i * 5);
  const iv = new Uint8Array(12);
  const secret = utf8ToBytes('{"t":"get","requestId":"r-1","offset":0}');

  async function frame() {
    const k = await aes256gcm(sessionKey(shared, hello, accept));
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
    const transcript = transcriptHash(hello, accept);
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
    expect(await opens(sessionKey(shared, rewritten, accept), sealed)).toBe(false);
    expect(await opens(sessionKey(shared, accept, hello), sealed)).toBe(false);
  });

  it('fails: a key made for chat messages, on a media frame', async () => {
    const sealed = await frame();
    const transcript = transcriptHash(hello, accept);
    expect(await opens(kdf('message', shared, transcript), sealed)).toBe(false);
  });
});
