import { describe, expect, it } from 'vitest';
import {
  captionSchema,
  imageDetailsSchema,
  isEmoji,
  videoDetailsSchema,
} from '../src/services/messageRules.js';

/**
 * The rules the server used to apply to a message's text and a file's details, which it can't any
 * more (they're sealed: CRYPTO.md §3, message encryption step 5). The receiver applies them now,
 * to what it decrypts. Step 6 ports them to the browser; these cases come with them.
 */

const DIGEST = 'a'.repeat(96);
const photo = (over: Record<string, unknown> = {}) => ({
  mimeType: 'image/webp',
  name: 'beach.webp',
  width: 1600,
  height: 900,
  digest: DIGEST,
  thumbhash: 'YJqGPQw7sFlslqhFafSE+Q6oJ1h2iHB2Rw==',
  ...over,
});
const video = (over: Record<string, unknown> = {}) => ({
  mimeType: 'video/mp4',
  name: 'clip.mp4',
  width: 1280,
  height: 720,
  durationMs: 42_000,
  digest: 'b'.repeat(96),
  posterDigest: 'c'.repeat(96),
  posterMime: 'image/webp',
  ...over,
});

describe('the text of a message', () => {
  it('is trimmed, and at most 4000 characters', () => {
    expect(captionSchema.parse('  hi there  ')).toBe('hi there');
    expect(captionSchema.parse('')).toBe('');
    expect(captionSchema.parse('   ')).toBe(''); // empty text is the caller's call: files may carry it
    expect(captionSchema.parse('x'.repeat(4000))).toHaveLength(4000);
    expect(captionSchema.safeParse('x'.repeat(4001)).success).toBe(false);
    expect(captionSchema.safeParse(42).success).toBe(false);
    expect(captionSchema.safeParse(undefined).success).toBe(false);
  });
});

describe('a photo’s details', () => {
  it('accepts a valid photo, with or without a preview', () => {
    expect(imageDetailsSchema.safeParse(photo()).success).toBe(true);
    expect(imageDetailsSchema.safeParse(photo({ thumbhash: null })).success).toBe(true);
    expect(imageDetailsSchema.safeParse(photo({ thumbhash: undefined })).success).toBe(true);
  });

  it('refuses a bad hash, type, size in pixels or preview', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['bad digest', { digest: 'xyz' }],
      // Files sent before SHA-384 keep their 64-character hash, and are only read: a new one isn't.
      ['SHA-256 digest', { digest: 'a'.repeat(64) }],
      ['uppercase digest', { digest: 'A'.repeat(96) }],
      ['svg', { mimeType: 'image/svg+xml' }],
      ['a video type for a photo', { mimeType: 'video/mp4' }],
      ['no width', { width: 0 }],
      ['absurd height', { height: 16385 }],
      ['fractional width', { width: 10.5 }],
      ['bad preview', { thumbhash: 'not base64!' }],
      ['huge preview', { thumbhash: 'A'.repeat(65) }],
    ];
    for (const [label, over] of cases)
      expect(imageDetailsSchema.safeParse(photo(over)).success, label).toBe(false);
  });

  it('cleans a file name: no slashes or control characters, 120 characters at most', () => {
    expect(imageDetailsSchema.parse(photo({ name: '../../a\u0000b.jpg' })).name).toBe('....ab.jpg');
    expect(imageDetailsSchema.parse(photo({ name: 'a\\b/c.jpg' })).name).toBe('abc.jpg');
    expect(imageDetailsSchema.parse(photo({ name: '  ' })).name).toBe('photo'); // the fallback
    expect(imageDetailsSchema.parse(photo({ name: '' })).name).toBe('photo');
    expect(imageDetailsSchema.parse(photo({ name: 'x'.repeat(200) })).name).toHaveLength(120);
    // One spelling: composed and decomposed é come out the same.
    expect(imageDetailsSchema.parse(photo({ name: 'é.jpg' })).name).toBe('é.jpg');
  });
});

describe('a video’s details', () => {
  it('accepts a valid video', () => {
    expect(videoDetailsSchema.safeParse(video()).success).toBe(true);
    expect(videoDetailsSchema.safeParse(video({ durationMs: 0 })).success).toBe(true);
  });

  it('refuses a missing or bad poster hash, a bad type or an endless duration', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['no poster hash', { posterDigest: null }],
      ['SHA-256 poster digest', { posterDigest: 'c'.repeat(64) }],
      ['poster of a bad type', { posterMime: 'image/png' }],
      ['bad digest', { digest: 'xyz' }],
      ['an image type for a video', { mimeType: 'image/webp' }],
      ['negative duration', { durationMs: -1 }],
      ['over three hours', { durationMs: 3 * 60 * 60 * 1000 + 1 }],
    ];
    for (const [label, over] of cases)
      expect(videoDetailsSchema.safeParse(video(over)).success, label).toBe(false);
    expect(videoDetailsSchema.parse(video({ name: '' })).name).toBe('video');
  });
});

describe('a reaction (step 8)', () => {
  it('is exactly one fully-qualified emoji', () => {
    for (const e of ['a', '❤️❤️', '', '❤', 'x'.repeat(65), '🙂 ', ' 🙂', '❤️a', '\u200d'])
      expect(isEmoji(e), JSON.stringify(e)).toBe(false);
    for (const e of ['❤️', '👍🏽', '👨‍👩‍👧', '🇮🇳', '1️⃣', '🏴󠁧󠁢󠁳󠁣󠁴󠁿']) expect(isEmoji(e), e).toBe(true);
  });
});
