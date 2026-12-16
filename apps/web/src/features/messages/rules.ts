import type { AttachmentDetails, BodyPayload } from './payload';

/**
 * What a message's content must look like (CRYPTO.md §3, message encryption step 6). The server
 * can't check any of this: the text, file names, types and hashes are sealed, so a sender can seal
 * anything. The receiver applies the rules the server used to, to what it decrypts, as untrusted
 * input. This is a port of `apps/server/src/services/messageRules.ts`, and its cases are in
 * `rules.test.ts`. A message that breaks them isn't shown (`RulesError`), not cleaned up into
 * something the sender never wrote, except where the server cleaned too (the text is trimmed, a file
 * name is made safe).
 */

export class RulesError extends Error {
  constructor(what: string) {
    super(`Message content refused: ${what}`);
    this.name = 'RulesError';
  }
}

export const MAX_TEXT = 4000;
export const MAX_NAME = 120;
const MAX_DIMENSION = 16384;
const MAX_DURATION_MS = 3 * 60 * 60 * 1000;

// Hashes are SHA-384 (96 hex characters). Files sent before that kept a 64-character SHA-256 hash,
// but none can exist here: every message is sealed, and sealing came after SHA-384.
const DIGEST = /^[0-9a-f]{96}$/;
const THUMBHASH = /^[A-Za-z0-9+/]{1,64}={0,2}$/;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);
const POSTER_TYPES = new Set(['image/jpeg', 'image/webp']);

const refuse = (what: string): never => {
  throw new RulesError(what);
};

/** A file name: NFC, no control characters or slashes, trimmed, at most 120 characters. */
export function cleanName(name: string, fallback: string): string {
  return (
    name
      .normalize('NFC')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f/\\]/g, '')
      .trim()
      .slice(0, MAX_NAME) || fallback
  );
}

const dimension = (n: number, what: string) => {
  if (!Number.isInteger(n) || n < 1 || n > MAX_DIMENSION) refuse(what);
};

/** The text of a message: trimmed, at most 4000 characters. */
export function checkBody(body: BodyPayload): BodyPayload {
  const text = body.text.trim();
  if (text.length > MAX_TEXT) refuse('text too long');
  return { ...body, text };
}

/** A photo's or video's details, checked for its kind; the name is made safe. */
export function checkAttachment(kind: 'IMAGE' | 'VIDEO', a: AttachmentDetails): AttachmentDetails {
  dimension(a.width, 'width');
  dimension(a.height, 'height');
  if (!DIGEST.test(a.digest)) refuse('file hash');
  if (a.thumbhash !== null && !THUMBHASH.test(a.thumbhash)) refuse('preview');
  if (kind === 'IMAGE') {
    if (!IMAGE_TYPES.has(a.mimeType)) refuse('photo type');
    // A photo has no duration and no poster: anything there is a sender's mistake or an attack.
    if (a.durationMs !== null || a.posterDigest !== null || a.posterMime !== null)
      refuse('photo with a video’s details');
    return { ...a, name: cleanName(a.name, 'photo') };
  }
  if (!VIDEO_TYPES.has(a.mimeType)) refuse('video type');
  if (a.durationMs === null || a.durationMs < 0 || a.durationMs > MAX_DURATION_MS)
    refuse('duration');
  if (a.posterDigest === null || !DIGEST.test(a.posterDigest)) refuse('poster hash');
  if (a.posterMime === null || !POSTER_TYPES.has(a.posterMime)) refuse('poster type');
  return { ...a, name: cleanName(a.name, 'video') };
}

/** An emoji is at most this many UTF-16 units (the longest RGI sequences are well under it). */
export const EMOJI_MAX = 64;

// Built at run time: the TS target rejects a `/…/v` literal. A browser without the `v` flag (before
// 2023) falls back to a stricter-than-needed check: pictographs, their modifiers and joiners only.
let oneEmoji: RegExp;
try {
  oneEmoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
} catch {
  // The joiner and variation selector in the class are the point of it, not a mistake.
  oneEmoji =
    // eslint-disable-next-line no-misleading-character-class
    /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣)(?:[‍️\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]|\p{Extended_Pictographic}|\p{Regional_Indicator})*$/u;
}

/**
 * A reaction (step 8): exactly one fully-qualified RGI emoji (a bare text heart without U+FE0F
 * doesn't count), as the server used to check (`isEmoji` in messageRules.ts). A reactor can seal
 * anything, so what opens is refused unless it is one emoji.
 */
export function checkEmoji(emoji: string): string {
  if (emoji.length === 0 || emoji.length > EMOJI_MAX || !oneEmoji.test(emoji)) refuse('emoji');
  return emoji;
}
