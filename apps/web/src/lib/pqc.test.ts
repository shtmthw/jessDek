// @vitest-environment node
import { aes256gcm, kdf, kem, transcriptHash } from './pqc';

const utf8 = (s: string) => new TextEncoder().encode(s);
const join = (...parts: Uint8Array[]) => Buffer.concat(parts);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('the CNSA 1.0 + 2.0 hybrid suite', () => {
  it('agrees a shared secret with ML-KEM-1024 + P-384', () => {
    expect(kem.lengths).toMatchObject({ publicKey: 1665, cipherText: 1665 });
    const { publicKey, secretKey } = kem.keygen();
    const { cipherText, sharedSecret } = kem.encapsulate(publicKey);
    expect(Buffer.from(kem.decapsulate(cipherText, secretKey))).toEqual(Buffer.from(sharedSecret));
    const other = kem.keygen();
    expect(Buffer.from(kem.decapsulate(cipherText, other.secretKey))).not.toEqual(
      Buffer.from(sharedSecret),
    );
  });

  describe('key derivation', () => {
    const secret = new Uint8Array(32).map((_, i) => i * 7);
    const extra = utf8('a handshake transcript');

    it('is standard HKDF-SHA-384 with the info `jessdek/v1/<context>` ‖ 0x00 ‖ extra', async () => {
      const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
      for (const context of ['media', 'message'] as const) {
        const info = join(utf8(`jessdek/v1/${context}`), new Uint8Array([0]), extra);
        const expected = await crypto.subtle.deriveBits(
          { name: 'HKDF', hash: 'SHA-384', salt: new Uint8Array(0), info },
          base,
          256,
        );
        expect(hex(kdf(context, secret, extra)), context).toBe(hex(new Uint8Array(expected)));
      }
    });

    it('gives unrelated keys for media and for messages, from the same secret and extra', () => {
      expect(hex(kdf('media', secret, extra))).not.toBe(hex(kdf('message', secret, extra)));
      // And a context can't be faked through `extra`: the label is part of the input either way.
      expect(hex(kdf('media', secret, utf8('x')))).not.toBe(hex(kdf('message', secret, utf8('x'))));
    });

    it('gives a different key for any different secret or extra, and the same for the same', () => {
      const base = hex(kdf('media', secret, extra));
      expect(hex(kdf('media', secret, extra))).toBe(base);
      expect(hex(kdf('media', secret, utf8('another transcript')))).not.toBe(base);
      expect(hex(kdf('media', secret, new Uint8Array(0)))).not.toBe(base);
      const other = secret.slice();
      other[31]! ^= 1;
      expect(hex(kdf('media', other, extra))).not.toBe(base);
    });

    it('hashes a transcript with SHA-384 over the parts joined end to end', async () => {
      const a = utf8('HELLO frame');
      const b = utf8('ACCEPT frame');
      const expected = new Uint8Array(await crypto.subtle.digest('SHA-384', join(a, b)));
      expect(hex(transcriptHash(a, b))).toBe(hex(expected));
      expect(hex(transcriptHash(a, b))).not.toBe(hex(transcriptHash(b, a)));
    });
  });

  it('seals the same with WebCrypto and the plain-HTTP fallback, so those tabs can talk', async () => {
    const key = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plain = new Uint8Array(70_000).map((_, i) => (i * 131 + 17) & 0xff); // > one chunk
    const native = await aes256gcm(key, true);
    const js = await aes256gcm(key, false);
    const a = await native.seal(iv, plain);
    const b = await js.seal(iv, plain);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    expect(Buffer.from(await js.open(iv, a)).equals(Buffer.from(plain))).toBe(true);
    expect(Buffer.from(await native.open(iv, b)).equals(Buffer.from(plain))).toBe(true);
    b[0]! ^= 1;
    await expect(native.open(iv, b)).rejects.toThrow();
    await expect(js.open(iv, b)).rejects.toThrow();
  });
});
