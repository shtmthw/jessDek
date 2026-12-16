import { describe, expect, it } from 'vitest';
import type { AttachmentDetails } from './payload';
import { checkAttachment, checkBody, checkEmoji, RulesError } from './rules';

/** The cases of apps/server/test/messageRules.test.ts, which these rules were ported from. */

const photo = (over: Partial<AttachmentDetails> = {}): AttachmentDetails => ({
  mimeType: 'image/webp',
  name: 'beach.webp',
  width: 1600,
  height: 900,
  durationMs: null,
  digest: 'a'.repeat(96),
  thumbhash: 'YJqGPQw7sFlslqhFafSE+Q6oJ1h2iHB2Rw==',
  posterDigest: null,
  posterMime: null,
  ...over,
});
const video = (over: Partial<AttachmentDetails> = {}): AttachmentDetails => ({
  mimeType: 'video/mp4',
  name: 'clip.mp4',
  width: 1280,
  height: 720,
  durationMs: 42_000,
  digest: 'b'.repeat(96),
  thumbhash: null,
  posterDigest: 'c'.repeat(96),
  posterMime: 'image/webp',
  ...over,
});
const body = (text: string) => ({ text, sentAt: 1, seq: 1 });

describe('the text of a message', () => {
  it('is trimmed, and at most 4000 characters', () => {
    expect(checkBody(body('  hi there  ')).text).toBe('hi there');
    expect(checkBody(body('')).text).toBe('');
    expect(checkBody(body('   ')).text).toBe(''); // empty text is the caller's call: files may carry it
    expect(checkBody(body('x'.repeat(4000))).text).toHaveLength(4000);
    expect(() => checkBody(body('x'.repeat(4001)))).toThrow(RulesError);
  });
});

describe('a photo’s details', () => {
  it('accepts a valid photo, with or without a preview', () => {
    expect(() => checkAttachment('IMAGE', photo())).not.toThrow();
    expect(() => checkAttachment('IMAGE', photo({ thumbhash: null }))).not.toThrow();
  });

  it('refuses a bad hash, type, size in pixels or preview', () => {
    const cases: Array<[string, Partial<AttachmentDetails>]> = [
      ['bad digest', { digest: 'xyz' }],
      ['SHA-256 digest', { digest: 'a'.repeat(64) }],
      ['uppercase digest', { digest: 'A'.repeat(96) }],
      ['svg', { mimeType: 'image/svg+xml' }],
      ['a video type for a photo', { mimeType: 'video/mp4' }],
      ['no width', { width: 0 }],
      ['absurd height', { height: 16385 }],
      ['fractional width', { width: 10.5 }],
      ['bad preview', { thumbhash: 'not base64!' }],
      ['huge preview', { thumbhash: 'A'.repeat(65) }],
      // The server dropped what a kind doesn't have; here it is refused, since a sender never makes it.
      ['a duration on a photo', { durationMs: 1000 }],
      ['a poster on a photo', { posterDigest: 'c'.repeat(96), posterMime: 'image/webp' }],
    ];
    for (const [label, over] of cases)
      expect(() => checkAttachment('IMAGE', photo(over)), label).toThrow(RulesError);
  });

  it('cleans a file name: no slashes or control characters, 120 characters at most', () => {
    const name = (n: string) => checkAttachment('IMAGE', photo({ name: n })).name;
    expect(name('../../a\u0000b.jpg')).toBe('....ab.jpg');
    expect(name('a\\b/c.jpg')).toBe('abc.jpg');
    expect(name('  ')).toBe('photo'); // the fallback
    expect(name('')).toBe('photo');
    expect(name('x'.repeat(200))).toHaveLength(120);
    // One spelling: composed and decomposed é come out the same.
    expect(name('é.jpg')).toBe('é.jpg');
  });
});

describe('a video’s details', () => {
  it('accepts a valid video', () => {
    expect(() => checkAttachment('VIDEO', video())).not.toThrow();
    expect(() => checkAttachment('VIDEO', video({ durationMs: 0 }))).not.toThrow();
  });

  it('refuses a missing or bad poster hash, a bad type or an endless duration', () => {
    const cases: Array<[string, Partial<AttachmentDetails>]> = [
      ['no poster hash', { posterDigest: null }],
      ['SHA-256 poster digest', { posterDigest: 'c'.repeat(64) }],
      ['no poster type', { posterMime: null }],
      ['poster of a bad type', { posterMime: 'image/png' }],
      ['bad digest', { digest: 'xyz' }],
      ['an image type for a video', { mimeType: 'image/webp' }],
      ['no duration', { durationMs: null }],
      ['negative duration', { durationMs: -1 }],
      ['over three hours', { durationMs: 3 * 60 * 60 * 1000 + 1 }],
    ];
    for (const [label, over] of cases)
      expect(() => checkAttachment('VIDEO', video(over)), label).toThrow(RulesError);
    expect(checkAttachment('VIDEO', video({ name: '' })).name).toBe('video');
  });
});

describe('a reaction (step 8)', () => {
  it('is exactly one fully-qualified emoji', () => {
    for (const e of ['a', '❤️❤️', '', '❤', 'x'.repeat(65), '🙂 ', ' 🙂', '❤️a', '\u200d'])
      expect(() => checkEmoji(e), JSON.stringify(e)).toThrow(RulesError);
    for (const e of ['❤️', '👍🏽', '👨‍👩‍👧', '🇮🇳', '1️⃣', '🏴󠁧󠁢󠁳󠁣󠁴󠁿']) expect(checkEmoji(e), e).toBe(e);
  });
});
