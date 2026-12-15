import { fail } from './errors.js';

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Base64 that round-trips exactly (one spelling per value), of an exact length, a bounded one, or
 * a length `ok` accepts. Anything else is refused as `message`, naming `field`. The server stores
 * bytes it can't read (epoch keys, sealed messages), so it holds each to its exact shape.
 */
export function decodeBytes(
  raw: unknown,
  field: string,
  size: { exact: number } | { max: number } | { ok: (length: number) => boolean },
  message: string,
): Uint8Array<ArrayBuffer> {
  const text = typeof raw === 'string' ? raw : '';
  const bytes = BASE64.test(text) ? Buffer.from(text, 'base64') : null;
  const fits =
    bytes !== null &&
    ('exact' in size
      ? bytes.length === size.exact
      : 'max' in size
        ? bytes.length >= 1 && bytes.length <= size.max
        : size.ok(bytes.length));
  if (!fits || bytes.toString('base64') !== text) throw fail('BAD_USER_INPUT', message, { field });
  return new Uint8Array(bytes);
}
