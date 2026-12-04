import { hkdf } from '@noble/hashes/hkdf.js';
import { sha384 } from '@noble/hashes/sha2.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';

/**
 * jessDek's one cryptographic suite: a CNSA 1.0 + 2.0 hybrid, built from the NSA's Commercial
 * National Security Algorithm Suites. ML-KEM-1024 (post-quantum) is from CNSA 2.0; P-384 sits beside
 * it in the key exchange and is from CNSA 1.0; AES-256 and SHA-384 are in both (and ML-DSA-87, from
 * CNSA 2.0, is planned for device keys). CNSA 2.0 itself specifies ML-KEM-1024 on its own, so this
 * is not a pure CNSA 2.0 suite: the P-384 half is a deliberate addition (see `kem`).
 *
 * Every job that agrees keys, derives keys or encrypts uses these exports and nothing else: photo
 * and video transfers today, chat messages next. Changing an algorithm means changing it here, for
 * everything at once. See CRYPTO.md.
 *
 * Only the media layer imports this, and it's loaded with the first transfer, so the app's first
 * paint carries none of it. Anything that has to run earlier (hashing files) lives in digest.ts,
 * which this file builds on, and which never imports this one.
 */

/**
 * Key exchange: ML-KEM-1024 (FIPS 203, CNSA 2.0) combined with ECDH on P-384 (CNSA 1.0), as the
 * CFRG's MLKEM1024-P384 hybrid (built like X-Wing: the shared secret is SHA3-256 of both secrets
 * plus the P-384 public values). An attacker has to break both, so a flaw in the ML-KEM code
 * (whose library isn't independently audited yet) still leaves P-384 from the audited
 * @noble/curves. Public keys and ciphertexts are 1665 bytes; a handshake costs ~15 ms of CPU.
 * Both ends reject a P-384 value that isn't a point on the curve.
 */
export const kem = ml_kem1024_p384;

/** What a derived key is for. Each job has its own, so one job's key can never be another's. */
export type KdfContext = 'media' | 'message';

/** Ends the label in a key derivation's `info`. Labels are ASCII, so they never contain it. */
const SEPARATOR = new Uint8Array([0]);

/**
 * Key derivation: HKDF (RFC 5869) with SHA-384, separated by job. The HKDF `info` is the label
 * `jessdek/v1/<context>`, a zero byte, then `extra`, so the same secret gives unrelated keys for
 * media and for messages. Photo and video transfers use `'media'`; chat-message encryption must use
 * `'message'` (CRYPTO.md §3). Labels never contain a zero byte, so the first one marks where the
 * label ends: no label and `extra` can run together into another label's input, whatever contexts
 * are added later.
 *
 * `extra` ties the key to its session. Pass the hash of the whole handshake (`transcriptHash`), so
 * a key only works for the exact exchange that produced it.
 */
export const kdf = (
  context: KdfContext,
  secret: Uint8Array,
  extra: Uint8Array,
  length = 32,
): Uint8Array =>
  hkdf(
    sha384,
    secret,
    undefined,
    concatBytes(new TextEncoder().encode(`jessdek/v1/${context}`), SEPARATOR, extra),
    length,
  );

/**
 * SHA-384 of the parts joined end to end. Hash a whole handshake with it (every frame, in order,
 * including tags and versions) and pass the result to `kdf` as `extra`.
 */
export const transcriptHash = (...parts: Uint8Array[]): Uint8Array => sha384(concatBytes(...parts));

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
