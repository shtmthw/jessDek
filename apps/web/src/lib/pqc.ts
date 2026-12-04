import { hkdf } from '@noble/hashes/hkdf.js';
import { sha384 } from '@noble/hashes/sha2.js';
import { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';

/**
 * jessDek's one cryptographic suite, built from CNSA 2.0 algorithms (the NSA's Commercial National
 * Security Algorithm Suite 2.0, which is post-quantum). Every job that agrees keys, derives keys or
 * encrypts uses these exports and nothing else: photo and video transfers today, chat messages
 * next. Changing an algorithm means changing it here, for everything at once. See CRYPTO.md.
 *
 * Only the media layer imports this, and it's loaded with the first transfer, so the app's first
 * paint carries none of it. Anything that has to run earlier (hashing files) lives in digest.ts,
 * which this file builds on, and which never imports this one.
 */

/**
 * Key exchange: ML-KEM-1024 (FIPS 203) combined with ECDH on P-384, as the CFRG's MLKEM1024-P384
 * hybrid (built like X-Wing: the shared secret is SHA3-256 of both secrets plus the P-384 public
 * values). Both halves are NSA-approved. An attacker has to break both, so a flaw in the ML-KEM
 * code (whose library isn't independently audited yet) still leaves P-384 from the audited
 * @noble/curves. Public keys and ciphertexts are 1665 bytes; a handshake costs ~15 ms of CPU.
 */
export const kem = ml_kem1024_p384;

/** Key derivation: HKDF (RFC 5869) with SHA-384. */
export const kdf = (secret: Uint8Array, info: Uint8Array, length = 32): Uint8Array =>
  hkdf(sha384, secret, undefined, info, length);

/**
 * File hashing: SHA-384. Defined in digest.ts and re-exported here so the whole suite reads in one
 * place. Code in the main bundle (the media worker, the composer) imports `digest.ts` directly:
 * importing this file from there would pull ML-KEM into the first page load.
 */
export { fileHash } from './digest';

export interface Aead {
  seal(nonce: Uint8Array, plain: Uint8Array): Promise<Uint8Array>;
  /** Rejects when the data was altered, or sealed under another key or nonce. */
  open(nonce: Uint8Array, sealed: Uint8Array): Promise<Uint8Array>;
}

/**
 * Encryption: AES-256-GCM, 12-byte nonces, 16-byte tags. A 256-bit key keeps 128-bit security even
 * against Grover's algorithm. Runs through WebCrypto (hardware-accelerated, off the main thread).
 * Plain-HTTP pages have no `crypto.subtle`, so they use the same cipher in JavaScript: identical
 * output, about 20× slower, and only downloaded there.
 */
export async function aes256gcm(
  key: Uint8Array,
  native = typeof crypto.subtle !== 'undefined',
): Promise<Aead> {
  if (native) {
    const k = await crypto.subtle.importKey('raw', key as BufferSource, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    const params = (iv: Uint8Array) => ({ name: 'AES-GCM', iv: iv as BufferSource });
    return {
      seal: async (iv, plain) =>
        new Uint8Array(await crypto.subtle.encrypt(params(iv), k, plain as BufferSource)),
      open: async (iv, sealed) =>
        new Uint8Array(await crypto.subtle.decrypt(params(iv), k, sealed as BufferSource)),
    };
  }
  const { gcm } = await import('@noble/ciphers/aes.js');
  const k = key.slice();
  return {
    seal: async (iv, plain) => gcm(k, iv).encrypt(plain),
    open: async (iv, sealed) => gcm(k, iv).decrypt(sealed),
  };
}
