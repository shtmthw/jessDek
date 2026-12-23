import { hkdf } from '@noble/hashes/hkdf.js';
import { sha384 } from '@noble/hashes/sha2.js';
import { concatBytes } from '@noble/hashes/utils.js';
import { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';
import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';

/**
 * jessDek's one cryptographic suite: a CNSA 1.0 + 2.0 hybrid, built from the NSA's Commercial
 * National Security Algorithm Suites. ML-KEM-1024 (post-quantum) is from CNSA 2.0; P-384 sits beside
 * it in the key exchange and is from CNSA 1.0; AES-256 and SHA-384 are in both; ML-DSA-87 (CNSA 2.0)
 * signs with each device's key. CNSA 2.0 itself specifies ML-KEM-1024 on its own, so this
 * is not a pure CNSA 2.0 suite: the P-384 half is a deliberate addition (see `kem`).
 *
 * Every job that agrees keys, derives keys, encrypts or signs uses these exports and nothing else: photo
 * and video transfers today, chat messages next. Changing an algorithm means changing it here, for
 * everything at once. See CRYPTO.md.
 *
 * `@noble/post-quantum` is used until WebCrypto supports ML-KEM and ML-DSA, then `kem` and `sign`
 * move to it (CRYPTO.md §1). ML-DSA-87 has no classical half, so check for an audit on each upgrade.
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

/** What a derived key or a signature is for. Each job has its own, so one job's can never be another's. */
export type KdfContext = 'media' | 'message' | 'roulette';
/**
 * Signatures have one more job, a device vouching for its own KEM key (`signKemKey`), and one fewer:
 * nothing in Roulette is signed (CRYPTO.md §5).
 */
export type SignContext = 'media' | 'message' | 'kem-key';

/** Ends the label in a key derivation's `info`. Labels are ASCII, so they never contain it. */
const SEPARATOR = new Uint8Array([0]);

/**
 * Key derivation: HKDF (RFC 5869) with SHA-384, separated by job. The HKDF `info` is the label
 * `jessdek/v1/<context>`, a zero byte, then `extra`, so the same secret gives unrelated keys for
 * media and for messages. Photo and video transfers use `'media'`; chat-message encryption must use
 * `'message'` (CRYPTO.md §3); a Roulette match uses `'roulette'` (CRYPTO.md §5). Labels never contain a zero byte, so the first one marks where the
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
  /** `aad` is checked by `open` but isn't in the output, so the receiver has to know it. */
  seal(nonce: Uint8Array, plain: Uint8Array, aad?: Uint8Array): Promise<Uint8Array>;
  /** Rejects when the data was altered, or sealed under another key, nonce or `aad`. */
  open(nonce: Uint8Array, sealed: Uint8Array, aad?: Uint8Array): Promise<Uint8Array>;
}

/**
 * Encryption: AES-256-GCM, 12-byte nonces, 16-byte tags. A 256-bit key keeps 128-bit security even
 * against Grover's algorithm. Runs through WebCrypto (hardware-accelerated, off the main thread).
 * Plain-HTTP pages have no `crypto.subtle`, so they use the same cipher in JavaScript: identical
 * output, about 20× slower, and only downloaded there.
 *
 * `aad` (additional authenticated data) is optional here because media passes none: each transfer's
 * key and nonces already bind its context. Messages always need it, so message code never calls this
 * directly. It uses `messageCipher`, which refuses to work without one (CRYPTO.md §3).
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
    const params = (iv: Uint8Array, aad?: Uint8Array) => ({
      name: 'AES-GCM',
      iv: iv as BufferSource,
      ...(aad && { additionalData: aad as BufferSource }),
    });
    return {
      seal: async (iv, plain, aad) =>
        new Uint8Array(await crypto.subtle.encrypt(params(iv, aad), k, plain as BufferSource)),
      open: async (iv, sealed, aad) =>
        new Uint8Array(await crypto.subtle.decrypt(params(iv, aad), k, sealed as BufferSource)),
    };
  }
  const { gcm } = await import('@noble/ciphers/aes.js');
  const k = key.slice();
  return {
    seal: async (iv, plain, aad) => gcm(k, iv, aad).encrypt(plain),
    open: async (iv, sealed, aad) => gcm(k, iv, aad).decrypt(sealed),
  };
}

/**
 * Fields joined so no two different lists encode the same: each is a 4-byte big-endian length, then
 * its bytes (strings as UTF-8). Use it for anything that is signed or hashed as several values.
 */
export function encodeFields(...fields: (string | Uint8Array)[]): Uint8Array {
  const parts = fields.map((f) => (typeof f === 'string' ? new TextEncoder().encode(f) : f));
  const out = new Uint8Array(parts.reduce((n, p) => n + 4 + p.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const p of parts) {
    view.setUint32(at, p.length);
    out.set(p, at + 4);
    at += 4 + p.length;
  }
  return out;
}

/**
 * The reverse of `encodeFields`, strictly: every byte must belong to a field, and with `count`, there
 * must be exactly that many. Throws on anything else, so bytes that decode have one encoding only.
 * The fields are copies.
 */
export function decodeFields(bytes: Uint8Array, count?: number): Uint8Array[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fields: Uint8Array[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (bytes.length - at < 4) throw new RangeError('Malformed fields');
    const length = view.getUint32(at);
    at += 4;
    if (length > bytes.length - at) throw new RangeError('Malformed fields');
    fields.push(bytes.slice(at, at + length));
    at += length;
  }
  if (count !== undefined && fields.length !== count) throw new RangeError('Malformed fields');
  return fields;
}

/**
 * What a message ciphertext holds. Each has its own AAD, so one can't be passed off as another. An
 * epoch key's envelope isn't one of these: it has no message id, and its AAD is its own binding
 * (features/messages/epochKeys.ts), which starts with a different label.
 */
export type MessageField = 'body' | 'attachment' | 'reaction' | 'edit';

/** Where a message ciphertext belongs. Every part is in its AAD (`messageAad`). */
export interface MessagePlace {
  conversationId: string;
  messageId: string;
  /**
   * The sending user, and which of their devices sealed it. All of a user's trusted devices share
   * one key per chat (CRYPTO.md §3), so the key doesn't tell them apart: this does.
   */
  senderId: string;
  deviceId: string;
  field: MessageField;
  /** Which attachment, from 0. Always 0 for the body. */
  position: number;
  /**
   * The generation of the sender's key for this chat. It goes up whenever the sender adds or removes
   * a device, and in a group whenever someone leaves.
   */
  epoch: number;
}

/** 4 bytes, big-endian. Refuses what wouldn't fit: wrapping round would give two places one AAD. */
export function uint32(n: number, what: string): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError(`Invalid ${what}`);
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

/**
 * The AAD of one message ciphertext: the label `jessdek/v1/message` and the whole of its place,
 * length-prefixed. The receiver builds it itself, from routing data it has already checked (the chat
 * it asked for, the row's id, sender and device, the epoch it holds a key for), never from bytes
 * that came with the message. A ciphertext moved to any other place then doesn't open. Throws when a
 * part is missing, so a place that isn't fully known is never sealed or opened for.
 */
export function messageAad(place: MessagePlace): Uint8Array {
  const { conversationId, messageId, senderId, deviceId, field, position, epoch } = place;
  if (![conversationId, messageId, senderId, deviceId, field].every(Boolean))
    throw new TypeError('A message’s AAD needs its whole place');
  return encodeFields(
    'jessdek/v1/message',
    conversationId,
    messageId,
    senderId,
    deviceId,
    field,
    uint32(position, 'position'),
    uint32(epoch, 'epoch'),
  );
}

/** Like `Aead`, but the AAD is required. */
export interface MessageAead {
  seal(nonce: Uint8Array, plain: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
  open(nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
}

/**
 * Encryption for messages: `aes256gcm` that can't be used without AAD. An empty or missing one is
 * refused, both ways, before anything is encrypted or decrypted. Pass what `messageAad` returns. All
 * message code encrypts with this, never with `aes256gcm` directly, under a key from
 * `kdf('message', …)`.
 *
 * The caller still owns the nonce: the same key must never see the same one twice. The key is shared
 * by all of the sender's devices, so the nonce is never a counter: use 12 random bytes per message, or
 * a key for each message (CRYPTO.md §3). Roulette encrypts with this too, under its own keys and AAD, and
 * may count: exactly two browsers hold a match's key, each with its own direction (CRYPTO.md §5).
 */
export async function messageCipher(key: Uint8Array, native?: boolean): Promise<MessageAead> {
  const aead = await aes256gcm(key, native);
  const required = (aad: Uint8Array): Uint8Array => {
    if (!aad?.length) throw new TypeError('Message encryption needs AAD');
    return aad;
  };
  return {
    seal: async (nonce, plain, aad) => aead.seal(nonce, plain, required(aad)),
    open: async (nonce, sealed, aad) => aead.open(nonce, sealed, required(aad)),
  };
}

const signLabel = (context: SignContext) => new TextEncoder().encode(`jessdek/v1/${context}`);

/**
 * Signatures: ML-DSA-87 (FIPS 204, CNSA 2.0), the key of each device (CNSA_PLAN.md phase C).
 * Public keys are 2592 bytes, signatures 4627; a key pair comes from a 32-byte seed, which is all
 * a device stores. Separated by job like `kdf`: the FIPS 204 context string is
 * `jessdek/v1/<context>`, so a signature made for media never verifies as one for a message.
 * Signing is hedged (fresh randomness mixed in), as FIPS 204 recommends. `verify` never throws: a
 * malformed key or signature is simply not valid.
 */
export const sign = {
  lengths: {
    seed: 32,
    publicKey: ml_dsa87.lengths.publicKey!,
    signature: ml_dsa87.lengths.signature!,
  },
  /** The device's key pair from its stored seed. */
  keygen: (seed: Uint8Array) => ml_dsa87.keygen(seed),
  sign: (context: SignContext, message: Uint8Array, secretKey: Uint8Array): Uint8Array =>
    ml_dsa87.sign(message, secretKey, { context: signLabel(context) }),
  verify(
    context: SignContext,
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ): boolean {
    if (signature.length !== sign.lengths.signature || publicKey.length !== sign.lengths.publicKey)
      return false;
    try {
      return ml_dsa87.verify(signature, message, publicKey, { context: signLabel(context) });
    } catch {
      return false;
    }
  },
};

/**
 * What a device signs to vouch for its KEM key: the user id, its ML-DSA-87 public key and its
 * MLKEM1024-P384 public key, length-prefixed. The signing key stands for the device (the server
 * assigns the device id only after both keys exist, so the id can't be inside); the user id keeps
 * the signature from being shown under another account.
 */
const kemKeyBinding = (userId: string, signingKey: Uint8Array, kemKey: Uint8Array) =>
  encodeFields(userId, signingKey, kemKey);

/**
 * A device's KEM key, signed by the same device's ML-DSA-87 key in the `'kem-key'` context, so it
 * can be published through the server without the server being able to swap it (CRYPTO.md, "Device
 * keys"). Each device makes its KEM key once and signs it once.
 */
export const signKemKey = (
  userId: string,
  signingKey: Uint8Array,
  kemKey: Uint8Array,
  signingSecretKey: Uint8Array,
): Uint8Array => sign.sign('kem-key', kemKeyBinding(userId, signingKey, kemKey), signingSecretKey);

/**
 * Whether `kemKey` is `userId`'s device's own, by its signature under `signingKey`: the device's
 * ML-DSA-87 key as this browser already knows it, never one that arrived beside the KEM key. Never
 * throws: a key or signature of the wrong length is simply not valid.
 */
export const checkKemKey = (
  userId: string,
  signingKey: Uint8Array,
  kemKey: Uint8Array,
  signature: Uint8Array,
): boolean =>
  kemKey.length === kem.lengths.publicKey &&
  sign.verify('kem-key', signature, kemKeyBinding(userId, signingKey, kemKey), signingKey);

/**
 * A device's fingerprint, for people to compare in person or on a call: SHA-384 of a label, the
 * user id, the device id and the device's public key, shown as 30 digits in six groups of five
 * (each group is 5 bytes of the hash, modulo 100000: about 100 bits in all, like Signal's safety
 * numbers). The ids are inside it, so a key registered under someone else's name shows a
 * different code.
 */
export function fingerprint(userId: string, deviceId: string, publicKey: Uint8Array): string {
  const hash = sha384(encodeFields('jessdek/v1/fingerprint', userId, deviceId, publicKey));
  const groups: string[] = [];
  for (let i = 0; i < 6; i++) {
    let n = 0;
    for (let j = 0; j < 5; j++) n = n * 256 + hash[i * 5 + j]!;
    groups.push(String(n % 100_000).padStart(5, '0'));
  }
  return groups.join(' ');
}
