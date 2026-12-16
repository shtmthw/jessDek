import { z } from 'zod';

/**
 * What a message's content must look like. The server can't check any of this any more: the text,
 * file names, types and hashes are sealed (CRYPTO.md §3, message encryption step 5), so a sender can
 * seal anything. These are the rules it used to apply and the *receiver* applies now, treating what
 * it decrypts as untrusted input, exactly as the server did (step 6 ports them to the browser, which
 * has no zod: apps/web/src/features/messages/). They live here, exported and tested
 * (test/messageRules.test.ts), so the port has the rules and their cases to copy from. Nothing on
 * the server calls them.
 */

/** A message's text: trimmed, and at most 4000 characters. */
export const captionSchema = z
  .string({ required_error: 'Write a message first' })
  .transform((s) => s.trim())
  .pipe(z.string().max(4000, 'Messages can be up to 4000 characters'));

// New files are hashed with SHA-384 (96 hex characters). Older rows keep their 64-character SHA-256
// hash and are only read, never accepted here.
const DIGEST = /^[0-9a-f]{96}$/;
const THUMBHASH = /^[A-Za-z0-9+/]{1,64}={0,2}$/;
const dim = z.number().int().min(1).max(16384);

/** A file name: NFC, no control characters or slashes, trimmed, at most 120 characters. */
export const fileName = (fallback: string) =>
  z.string().transform(
    (s) =>
      s
        .normalize('NFC')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f/\\]/g, '')
        .trim()
        .slice(0, 120) || fallback,
  );

/** A photo's details (the part of an attachment that is sealed). */
export const imageDetailsSchema = z.object({
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']),
  name: fileName('photo'),
  width: dim,
  height: dim,
  digest: z.string().regex(DIGEST, 'Invalid file hash'),
  thumbhash: z.string().regex(THUMBHASH).nullish(),
});

/** A video's details. Its poster's size is plain and signed, so the server's limit still holds. */
export const videoDetailsSchema = z.object({
  mimeType: z.enum(['video/mp4', 'video/webm', 'video/quicktime']),
  name: fileName('video'),
  width: dim,
  height: dim,
  durationMs: z
    .number()
    .int()
    .min(0)
    .max(3 * 60 * 60 * 1000),
  digest: z.string().regex(DIGEST, 'Invalid file hash'),
  thumbhash: z.string().regex(THUMBHASH).nullish(),
  posterDigest: z.string().regex(DIGEST, 'Invalid poster hash'),
  posterMime: z.enum(['image/jpeg', 'image/webp']),
});

// Built at run time: the TS target (ES2023) rejects a `/…/v` literal, Node 22+ runs it fine.
const ONE_EMOJI = new RegExp('^\\p{RGI_Emoji}$', 'v');
const EMOJI_MAX = 64;

/**
 * A reaction (step 8): one fully-qualified RGI emoji (a bare text heart without U+FE0F doesn't
 * count), at most 64 UTF-16 units. The server checked this until reactions were sealed; the
 * receiver does now (`checkEmoji` in the web app's messages/rules.ts).
 */
export const isEmoji = (s: string) => s.length <= EMOJI_MAX && ONE_EMOJI.test(s);
