import { sha256, sha384 } from '@noble/hashes/sha2.js';

/**
 * File hashes: how a photo or video proves it arrived intact. Lives apart from pqc.ts on purpose:
 * hashing happens in the main bundle (the media worker, the composer), while pqc.ts pulls in
 * ML-KEM and is only loaded with the first transfer. So the import goes one way: pqc.ts →
 * digest.ts, never back. See CRYPTO.md.
 *
 * A digest is lowercase hex, and its length says which algorithm made it, so the field names don't
 * have to (CNSA_PLAN.md phase B):
 * - 96 characters: SHA-384, for every file sent from now on.
 * - 64 characters: SHA-256, for files sent before. The server never held the bytes, so it can't
 *   re-hash them. They're read and verified as before, never written.
 */

/** SHA-384, the suite's file hash. `fileHash(bytes)` in one go, or `fileHash.create()` in slices. */
export const fileHash = sha384;

/** SHA-256, only to check files sent before SHA-384. Never use it for a new file. */
export const legacyFileHash = sha256;

export type DigestAlgorithm = 'SHA-384' | 'SHA-256';

const HEX = /^[0-9a-f]+$/;

/** Which algorithm a digest belongs to, from its length. `null` when it is neither. */
export function digestAlgorithm(hex: string): DigestAlgorithm | null {
  if (!HEX.test(hex)) return null;
  if (hex.length === 96) return 'SHA-384';
  if (hex.length === 64) return 'SHA-256';
  return null;
}

/** A hasher you feed in slices, for the algorithm a digest was made with. */
export const newHasher = (algorithm: DigestAlgorithm) =>
  (algorithm === 'SHA-384' ? fileHash : legacyFileHash).create();
