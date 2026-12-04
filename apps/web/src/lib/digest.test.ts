import { bytesToHex } from '@noble/hashes/utils.js';
import { digestAlgorithm, fileHash, legacyFileHash, newHasher } from './digest';

const bytes = new TextEncoder().encode('a photo, or a video');

describe('file digests', () => {
  it('names the algorithm from the length of a lowercase hex digest', () => {
    expect(digestAlgorithm('a'.repeat(96))).toBe('SHA-384');
    expect(digestAlgorithm('a'.repeat(64))).toBe('SHA-256');
    expect(digestAlgorithm(bytesToHex(fileHash(bytes)))).toBe('SHA-384');
    expect(digestAlgorithm(bytesToHex(legacyFileHash(bytes)))).toBe('SHA-256');
  });

  it('refuses anything else', () => {
    for (const odd of [
      '',
      'a'.repeat(63),
      'a'.repeat(65),
      'a'.repeat(95),
      'a'.repeat(97),
      'a'.repeat(128), // SHA-512 length
      'A'.repeat(96), // not lowercase
      'g'.repeat(64), // not hex
      `${'a'.repeat(95)} `,
    ]) {
      expect(digestAlgorithm(odd), JSON.stringify(odd)).toBeNull();
    }
  });

  it('hashes with SHA-384, checked against WebCrypto', async () => {
    const expected = new Uint8Array(await crypto.subtle.digest('SHA-384', bytes as BufferSource));
    expect(fileHash(bytes)).toEqual(expected);
    const h = newHasher('SHA-384');
    h.update(bytes.subarray(0, 5));
    h.update(bytes.subarray(5));
    expect(h.digest()).toEqual(expected);
  });

  it('keeps SHA-256 for files sent before, checked against WebCrypto', async () => {
    const expected = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
    expect(legacyFileHash(bytes)).toEqual(expected);
    expect(newHasher('SHA-256').update(bytes).digest()).toEqual(expected);
  });
});
