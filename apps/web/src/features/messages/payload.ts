import { encodeFields } from '@/lib/pqc';

/**
 * What a message's parts hold before they're sealed (CRYPTO.md §3, message encryption step 4): a
 * format byte, then the fields, length-prefixed, then zeros up to the next multiple of 256 bytes.
 * The user's decision (2026-12-16): the server sees only which 256-byte step a part falls in, so
 * "ok" and a full sentence look the same. The length prefixes say where the fields end, so the
 * padding strips safely, and anything after them must be zeros. The format byte lets a later change
 * of payload be read beside this one without a migration.
 *
 * A body holds the text, the sender's clock and this device's count of its messages in the chat.
 * An attachment's details hold everything the server no longer sees about the file (its kind and
 * size stay plain, for the server's limits, and are signed).
 */

export const PAYLOAD_VERSION = 1;
export const PAD_TO = 256;

const DECIMAL = /^(0|[1-9]\d{0,15})$/;

/** A format byte, the fields, and zeros to the next multiple of 256. */
export function encodePadded(fields: string[]): Uint8Array {
  const encoded = encodeFields(...fields);
  const out = new Uint8Array(Math.ceil((1 + encoded.length) / PAD_TO) * PAD_TO); // zeros: padding
  out[0] = PAYLOAD_VERSION;
  out.set(encoded, 1);
  return out;
}

/**
 * Exactly `count` fields back, strictly: a known version, a whole number of steps, valid UTF-8, and
 * nothing but zeros after the fields. Throws otherwise.
 */
export function decodePadded(bytes: Uint8Array, count: number): string[] {
  if (bytes.length === 0 || bytes.length % PAD_TO !== 0) throw new RangeError('Malformed payload');
  if (bytes[0] !== PAYLOAD_VERSION) throw new RangeError('Unknown payload version');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // ignoreBOM: a leading U+FEFF is part of the text, kept as sealed (the default drops it).
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const fields: string[] = [];
  let at = 1;
  for (let i = 0; i < count; i++) {
    if (bytes.length - at < 4) throw new RangeError('Malformed payload');
    const length = view.getUint32(at);
    at += 4;
    if (length > bytes.length - at) throw new RangeError('Malformed payload');
    fields.push(decoder.decode(bytes.subarray(at, at + length)));
    at += length;
  }
  for (; at < bytes.length; at++) if (bytes[at] !== 0) throw new RangeError('Malformed payload');
  return fields;
}

const count = (n: number, what: string, min = 0) => {
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError(`Invalid ${what}`);
  return String(n);
};
const parseCount = (s: string, min = 0) => {
  if (!DECIMAL.test(s) || Number(s) < min) throw new RangeError('Malformed payload');
  return Number(s);
};
const optional = (s: string) => (s === '' ? null : s);

export interface BodyPayload {
  text: string;
  /** The sender's clock (ms). A hint only: the server's time orders messages. */
  sentAt: number;
  /** This device's count of its own messages in this chat, from 1: a gap means one went missing. */
  seq: number;
}

export const encodeBody = (b: BodyPayload): Uint8Array =>
  encodePadded([b.text, count(b.sentAt, 'time'), count(b.seq, 'sequence number', 1)]);

export function decodeBody(bytes: Uint8Array): BodyPayload {
  const [text, sentAt, seq] = decodePadded(bytes, 3) as [string, string, string];
  return { text, sentAt: parseCount(sentAt), seq: parseCount(seq, 1) };
}

/**
 * A file's details, as the receiver will check them (the same rules the server used to apply).
 * Empty strings stand for what a kind doesn't have (a photo has no duration or poster).
 */
export interface AttachmentDetails {
  mimeType: string;
  name: string;
  width: number;
  height: number;
  durationMs: number | null;
  digest: string;
  thumbhash: string | null;
  posterDigest: string | null;
  posterMime: string | null;
}

export const encodeAttachment = (a: AttachmentDetails): Uint8Array =>
  encodePadded([
    a.mimeType,
    a.name,
    count(a.width, 'width'),
    count(a.height, 'height'),
    a.durationMs === null ? '' : count(a.durationMs, 'duration'),
    a.digest,
    a.thumbhash ?? '',
    a.posterDigest ?? '',
    a.posterMime ?? '',
  ]);

export function decodeAttachment(bytes: Uint8Array): AttachmentDetails {
  const [mimeType, name, width, height, durationMs, digest, thumbhash, posterDigest, posterMime] =
    decodePadded(bytes, 9) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
  return {
    mimeType,
    name,
    width: parseCount(width),
    height: parseCount(height),
    durationMs: durationMs === '' ? null : parseCount(durationMs),
    digest,
    thumbhash: optional(thumbhash),
    posterDigest: optional(posterDigest),
    posterMime: optional(posterMime),
  };
}

/**
 * A reaction's payload (step 8): the emoji alone, padded like every other part, so every emoji
 * seals to the same 284 bytes (12 nonce + 256 + 16 tag) and the server can't tell 👍 from 👨‍👩‍👧‍👦.
 * An emoji is at most 64 UTF-16 units (rules.ts), at most 192 bytes of UTF-8, so it always fits in
 * one step; the receiver refuses anything longer than one.
 */
export const encodeReaction = (emoji: string): Uint8Array => {
  const out = encodePadded([emoji]);
  if (out.length !== PAD_TO) throw new RangeError('Invalid emoji');
  return out;
};

export function decodeReaction(bytes: Uint8Array): string {
  if (bytes.length !== PAD_TO) throw new RangeError('Malformed payload');
  return decodePadded(bytes, 1)[0]!;
}
