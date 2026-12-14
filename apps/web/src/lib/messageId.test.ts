import { afterEach, describe, expect, it, vi } from 'vitest';
import { newMessageId } from './messageId';

/** Has `getRandomValues` fill its array with `fill(i)`. */
const randomIs = (fill: (i: number) => number) =>
  vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
    const bytes = array as unknown as Uint8Array;
    bytes.forEach((_, i) => (bytes[i] = fill(i)));
    return array;
  });

describe('newMessageId', () => {
  afterEach(() => vi.restoreAllMocks());

  it('is m_ and all 16 random bytes in unpadded base64url', () => {
    const random = randomIs((i) => i);
    expect(newMessageId()).toBe('m_AAECAwQFBgcICQoLDA0ODw');
    expect(random.mock.calls[0]![0]).toHaveLength(16);
    // The two characters base64url swaps.
    randomIs(() => 0xff);
    expect(newMessageId()).toBe('m______________________w');
    randomIs(() => 0xfb);
    expect(newMessageId()).toBe('m_-_v7-_v7-_v7-_v7-_v7-w');
  });

  it('always has the format the server accepts, and never repeats', () => {
    const ids = Array.from({ length: 2000 }, newMessageId);
    // The server's own check (apps/server/src/services/messages.ts).
    for (const id of ids) expect(id).toMatch(/^m_[A-Za-z0-9_-]{21}[AQgw]$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
