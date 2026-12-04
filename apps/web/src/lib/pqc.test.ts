// @vitest-environment node
import { aes256gcm, kdf, kem } from './pqc';

describe('the CNSA 2.0 suite', () => {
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

  it('derives keys with standard HKDF-SHA-384', async () => {
    const secret = new Uint8Array(32).map((_, i) => i * 7);
    const info = new TextEncoder().encode('jessDek test');
    const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    const expected = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-384', salt: new Uint8Array(0), info },
      base,
      256,
    );
    expect(Buffer.from(kdf(secret, info))).toEqual(Buffer.from(expected));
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
