import {
  decodeFields,
  encodeFields,
  kdf,
  kem,
  messageCipher,
  sign,
  transcriptHash,
  uint32,
} from '@/lib/pqc';
import { EpochError } from './epochErrors';

export { EpochError, type EpochFailure } from './epochErrors';

/**
 * Epoch keys and their envelopes (CRYPTO.md §3): the cryptography only, no network or storage
 * (epochs.ts does that).
 *
 * Each member of a chat sends under one key for that chat, E: 32 random bytes, shared by all of
 * that member's trusted devices (the user's decision, 2026-12-16: not one key per device). One of
 * their devices makes it and seals it to every recipient device, their own included, each in an
 * *envelope*: a KEM ciphertext to that device's MLKEM1024-P384 key, then E under AES-256-GCM with a
 * key derived from the shared secret and the envelope's binding (the chat, the owner, the epoch,
 * the device that made it and the recipient). The device that made it signs one *announcement*
 * with its ML-DSA-87 key, in the 'message' context: the epoch's place, a commitment to E and, for
 * each recipient device, the SHA-384 hash of its envelope.
 *
 * A receiver believes an epoch only when the announcement's signature checks out against the key
 * its own trust store holds for the device that made it (never one sent beside it), the
 * announcement names exactly the place it asked for, it lists this device with the hash of the
 * envelope it got, the envelope opens, and E matches the commitment. The commitment means every
 * member gets the same E for an epoch: AES-GCM isn't key-committing, so without it a dishonest
 * sender could give two members different keys and one ciphertext two meanings.
 */

/** Which chat, whose key, which generation of it, and which of the owner's devices made it. */
export interface EpochPlace {
  conversationId: string;
  /** The member whose key it is: every message they send in this epoch is sealed under it. */
  ownerId: string;
  /** The generation: 1, 2, 3… per chat and owner. */
  epoch: number;
  creatorDeviceId: string;
}

/** A device to seal E to: its KEM key as the trust store gave it (trusted, signature checked). */
export interface Recipient {
  userId: string;
  deviceId: string;
  kemPublicKey: Uint8Array;
}

export interface AnnouncedRecipient {
  userId: string;
  deviceId: string;
  /** SHA-384 of its envelope. */
  envelopeHash: Uint8Array;
}

export interface Announcement extends EpochPlace {
  /** When it was made, by the making device's clock (ms). */
  issuedAt: number;
  commitment: Uint8Array;
  recipients: AnnouncedRecipient[];
}

export interface SealedEnvelope {
  userId: string;
  deviceId: string;
  envelope: Uint8Array;
}

export interface NewEpoch {
  key: Uint8Array;
  announcement: Uint8Array;
  signature: Uint8Array;
  envelopes: SealedEnvelope[];
  recipients: AnnouncedRecipient[];
}

export const EPOCH_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CIPHERTEXT_BYTES = kem.lengths.cipherText!;
/** A KEM ciphertext, a nonce and E sealed: 1665 + 12 + 48 = 1725 bytes. */
export const ENVELOPE_BYTES = CIPHERTEXT_BYTES + NONCE_BYTES + EPOCH_KEY_BYTES + TAG_BYTES;
const HASH_BYTES = 48;
/** Recipient devices one epoch can have (the server holds the same limit). */
export const MAX_RECIPIENTS = 256;

// Every payload signed in the 'message' context starts with its own label, so a signature over an
// announcement can never pass for one over a message, and the other way round. The same goes for
// every kdf('message', …) input below.
const ANNOUNCEMENT_LABEL = 'jessdek/v1/message-epoch';
const ENVELOPE_LABEL = 'jessdek/v1/message-envelope';
const COMMITMENT_LABEL = 'jessdek/v1/message-epoch-commit';
/** A history envelope (step 11): an epoch key re-wrapped by one of the owner's own devices. */
const HISTORY_LABEL = 'jessdek/v1/message-history';
const HISTORY_SIGNED_LABEL = 'jessdek/v1/message-history-signed';

const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const samePlace = (a: EpochPlace, b: EpochPlace) =>
  a.conversationId === b.conversationId &&
  a.ownerId === b.ownerId &&
  a.epoch === b.epoch &&
  a.creatorDeviceId === b.creatorDeviceId;

function requirePlace(place: EpochPlace) {
  const { conversationId, ownerId, creatorDeviceId } = place;
  if (![conversationId, ownerId, creatorDeviceId].every(Boolean))
    throw new TypeError('An epoch needs its whole place');
  if (place.epoch < 1) throw new RangeError('Epochs count from 1');
  uint32(place.epoch, 'epoch');
}

/** What E commits to: tied to its chat, owner and epoch, so it can't be shown for another. */
export const epochCommitment = (key: Uint8Array, place: EpochPlace): Uint8Array =>
  kdf(
    'message',
    key,
    encodeFields(
      COMMITMENT_LABEL,
      place.conversationId,
      place.ownerId,
      uint32(place.epoch, 'epoch'),
    ),
  );

/**
 * An envelope's binding: its AAD, and (with the KEM ciphertext) the input that ties its wrapping key
 * to it. An envelope moved to another device, epoch, owner, chat or maker doesn't open.
 */
export const envelopeBinding = (place: EpochPlace, userId: string, deviceId: string) =>
  encodeFields(
    ENVELOPE_LABEL,
    place.conversationId,
    place.ownerId,
    uint32(place.epoch, 'epoch'),
    place.creatorDeviceId,
    userId,
    deviceId,
  );

const wrapKey = (sharedSecret: Uint8Array, binding: Uint8Array, cipherText: Uint8Array) =>
  kdf('message', sharedSecret, transcriptHash(binding, cipherText));

/** E sealed to one device: KEM ciphertext ‖ nonce ‖ sealed E. */
export async function sealEnvelope(
  place: EpochPlace,
  to: Recipient,
  key: Uint8Array,
): Promise<Uint8Array> {
  const binding = envelopeBinding(place, to.userId, to.deviceId);
  const { cipherText, sharedSecret } = kem.encapsulate(to.kemPublicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const aead = await messageCipher(wrapKey(sharedSecret, binding, cipherText));
  sharedSecret.fill(0);
  const sealed = await aead.seal(nonce, key, binding);
  const out = new Uint8Array(ENVELOPE_BYTES);
  out.set(cipherText, 0);
  out.set(nonce, CIPHERTEXT_BYTES);
  out.set(sealed, CIPHERTEXT_BYTES + NONCE_BYTES);
  return out;
}

/**
 * E from an envelope sealed to this device. `decapsulate` is the device's own (identity.ts), so the
 * KEM seed never comes here. Throws when it doesn't open.
 */
export async function openEnvelope(
  place: EpochPlace,
  me: { userId: string; deviceId: string },
  envelope: Uint8Array,
  decapsulate: (cipherText: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (envelope.length !== ENVELOPE_BYTES) throw new EpochError('ENVELOPE');
  const binding = envelopeBinding(place, me.userId, me.deviceId);
  const cipherText = envelope.subarray(0, CIPHERTEXT_BYTES);
  const nonce = envelope.subarray(CIPHERTEXT_BYTES, CIPHERTEXT_BYTES + NONCE_BYTES);
  const sealed = envelope.subarray(CIPHERTEXT_BYTES + NONCE_BYTES);
  const sharedSecret = await decapsulate(cipherText);
  const aead = await messageCipher(wrapKey(sharedSecret, binding, cipherText));
  sharedSecret.fill(0);
  const key = await aead.open(nonce, sealed, binding);
  if (key.length !== EPOCH_KEY_BYTES) throw new EpochError('ENVELOPE');
  return key;
}

/** The announcement's bytes: what the making device signs. */
export function encodeAnnouncement(a: Announcement): Uint8Array {
  requirePlace(a);
  if (!Number.isSafeInteger(a.issuedAt) || a.issuedAt < 0) throw new RangeError('Invalid time');
  return encodeFields(
    ANNOUNCEMENT_LABEL,
    a.conversationId,
    a.ownerId,
    uint32(a.epoch, 'epoch'),
    a.creatorDeviceId,
    String(a.issuedAt),
    a.commitment,
    encodeFields(...a.recipients.flatMap((r) => [r.userId, r.deviceId, r.envelopeHash])),
  );
}

/** Strict: anything that isn't exactly what `encodeAnnouncement` makes is MALFORMED. */
export function decodeAnnouncement(bytes: Uint8Array): Announcement {
  try {
    const [label, conversationId, ownerId, epoch, creatorDeviceId, issuedAt, commitment, list] =
      decodeFields(bytes, 8) as [Uint8Array, ...Uint8Array[]];
    if (text(label) !== ANNOUNCEMENT_LABEL || epoch!.length !== 4) throw new Error();
    const time = text(issuedAt!);
    if (!/^(0|[1-9]\d{0,15})$/.test(time)) throw new Error();
    const fields = decodeFields(list!);
    if (fields.length % 3 !== 0 || fields.length / 3 > MAX_RECIPIENTS) throw new Error();
    const recipients: AnnouncedRecipient[] = [];
    for (let i = 0; i < fields.length; i += 3) {
      if (fields[i + 2]!.length !== HASH_BYTES) throw new Error();
      recipients.push({
        userId: text(fields[i]!),
        deviceId: text(fields[i + 1]!),
        envelopeHash: fields[i + 2]!,
      });
    }
    const a: Announcement = {
      conversationId: text(conversationId!),
      ownerId: text(ownerId!),
      epoch: new DataView(epoch!.buffer, epoch!.byteOffset).getUint32(0),
      creatorDeviceId: text(creatorDeviceId!),
      issuedAt: Number(time),
      commitment: commitment!,
      recipients,
    };
    // A device is listed once, so "this device's entry" means one thing.
    if (new Set(recipients.map((r) => r.deviceId)).size !== recipients.length) throw new Error();
    // One encoding only: what decodes must encode back to the very same bytes.
    if (!same(encodeAnnouncement(a), bytes)) throw new Error();
    return a;
  } catch {
    throw new EpochError('MALFORMED');
  }
}

/**
 * A new epoch: a fresh E, sealed to every recipient, and the announcement signed by this device
 * (`signer` is identity.ts's `signMessage`, so the seed never comes here). The recipients must be
 * this device's own view of who may read: members' trusted devices with KEM keys, its own included.
 */
export async function makeEpoch(
  place: EpochPlace,
  recipients: Recipient[],
  signer: (payload: Uint8Array) => Promise<Uint8Array>,
  issuedAt = Date.now(),
): Promise<NewEpoch> {
  requirePlace(place);
  if (recipients.length === 0 || recipients.length > MAX_RECIPIENTS)
    throw new RangeError('An epoch needs between 1 and 256 recipients');
  if (new Set(recipients.map((r) => r.deviceId)).size !== recipients.length)
    throw new RangeError('A device can be a recipient only once');
  const key = crypto.getRandomValues(new Uint8Array(EPOCH_KEY_BYTES));
  const envelopes = await Promise.all(
    recipients.map(async (r) => ({
      userId: r.userId,
      deviceId: r.deviceId,
      envelope: await sealEnvelope(place, r, key),
    })),
  );
  const listed = envelopes.map((e) => ({
    userId: e.userId,
    deviceId: e.deviceId,
    envelopeHash: transcriptHash(e.envelope),
  }));
  const announcement = encodeAnnouncement({
    ...place,
    issuedAt,
    commitment: epochCommitment(key, place),
    recipients: listed,
  });
  return {
    key,
    announcement,
    signature: await signer(announcement),
    envelopes,
    recipients: listed,
  };
}

/** An epoch as the server hands it to this device. */
export interface StoredEpoch {
  announcement: Uint8Array;
  signature: Uint8Array;
  /** This device's envelope; null when the server has none for it. */
  envelope: Uint8Array | null;
}

/**
 * E for `expected`, checked in this order: the maker is trusted here (`makerKey`, from the trust
 * store's `keyFor`, never from the server's answer), the signature, the place, this device's entry
 * and envelope, then the commitment. Throws an `EpochError` naming the first check that failed.
 */
export async function openEpoch(
  expected: EpochPlace,
  stored: StoredEpoch,
  makerKey: Uint8Array | null,
  me: { userId: string; deviceId: string },
  decapsulate: (cipherText: Uint8Array) => Promise<Uint8Array>,
): Promise<{ key: Uint8Array; announcement: Announcement }> {
  const announcement = verifyAnnouncement(expected, stored, makerKey);
  const mine = announcement.recipients.find(
    (r) => r.userId === me.userId && r.deviceId === me.deviceId,
  );
  if (!mine || !stored.envelope) throw new EpochError('NO_ENVELOPE');
  if (!same(mine.envelopeHash, transcriptHash(stored.envelope))) throw new EpochError('ENVELOPE');
  let key: Uint8Array;
  try {
    key = await openEnvelope(expected, me, stored.envelope, decapsulate);
  } catch {
    throw new EpochError('ENVELOPE');
  }
  if (!same(epochCommitment(key, expected), announcement.commitment))
    throw new EpochError('COMMITMENT');
  return { key, announcement };
}

/**
 * The announcement, checked against the maker's key and the place asked for, without needing an
 * envelope. `openEpoch` uses it first; the history path (step 11) uses it too, since a new device
 * has no envelope but must still get a genuine announcement to check a re-wrapped key against.
 */
export function verifyAnnouncement(
  expected: EpochPlace,
  stored: Pick<StoredEpoch, 'announcement' | 'signature'>,
  makerKey: Uint8Array | null,
): Announcement {
  requirePlace(expected);
  if (!makerKey) throw new EpochError('UNTRUSTED');
  if (!sign.verify('message', stored.signature, stored.announcement, makerKey))
    throw new EpochError('SIGNATURE');
  const announcement = decodeAnnouncement(stored.announcement);
  if (!samePlace(announcement, expected)) throw new EpochError('PLACE');
  return announcement;
}

/**
 * A history envelope's binding (step 11): its AAD, and (with the KEM ciphertext) the input that ties
 * its wrapping key to the epoch's place, the device that re-wrapped it, and the recipient. An
 * envelope moved to another chat, owner, epoch, maker, answerer or device doesn't open.
 */
export const historyBinding = (
  place: EpochPlace,
  helperDeviceId: string,
  userId: string,
  deviceId: string,
) =>
  encodeFields(
    HISTORY_LABEL,
    place.conversationId,
    place.ownerId,
    uint32(place.epoch, 'epoch'),
    place.creatorDeviceId,
    helperDeviceId,
    userId,
    deviceId,
  );

/** The bytes the answering device signs for a history envelope. */
const historySigned = (binding: Uint8Array, envelope: Uint8Array) =>
  encodeFields(HISTORY_SIGNED_LABEL, binding, envelope);

/**
 * An epoch key E, re-wrapped for one of the owner's own devices that wasn't a recipient (step 11),
 * and the answering device's signature over it. `signer` is identity.ts's `signMessage`, so the
 * seed never comes here.
 */
export async function sealHistoryEnvelope(
  place: EpochPlace,
  helperDeviceId: string,
  to: { userId: string; deviceId: string; kemPublicKey: Uint8Array },
  key: Uint8Array,
  signer: (payload: Uint8Array) => Promise<Uint8Array>,
): Promise<{ envelope: Uint8Array; signature: Uint8Array }> {
  requirePlace(place);
  const binding = historyBinding(place, helperDeviceId, to.userId, to.deviceId);
  const { cipherText, sharedSecret } = kem.encapsulate(to.kemPublicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const aead = await messageCipher(wrapKey(sharedSecret, binding, cipherText));
  sharedSecret.fill(0);
  const sealed = await aead.seal(nonce, key, binding);
  const envelope = new Uint8Array(ENVELOPE_BYTES);
  envelope.set(cipherText, 0);
  envelope.set(nonce, CIPHERTEXT_BYTES);
  envelope.set(sealed, CIPHERTEXT_BYTES + NONCE_BYTES);
  return { envelope, signature: await signer(historySigned(binding, envelope)) };
}

/**
 * E from a history envelope (step 11), checked against the answering device's key (one of this
 * account's own trusted devices, from the trust store's `historyKeyFor`, never a key sent beside
 * it). The caller still checks E against the announcement's commitment (`matchesCommitment`), so a
 * lying answerer can't substitute a key.
 */
export async function openHistoryEnvelope(
  place: EpochPlace,
  helperDeviceId: string,
  me: { userId: string; deviceId: string },
  envelope: Uint8Array,
  signature: Uint8Array,
  helperKey: Uint8Array | null,
  decapsulate: (cipherText: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  requirePlace(place);
  if (!helperKey) throw new EpochError('UNTRUSTED');
  const binding = historyBinding(place, helperDeviceId, me.userId, me.deviceId);
  if (!sign.verify('message', signature, historySigned(binding, envelope), helperKey))
    throw new EpochError('SIGNATURE');
  if (envelope.length !== ENVELOPE_BYTES) throw new EpochError('ENVELOPE');
  const cipherText = envelope.subarray(0, CIPHERTEXT_BYTES);
  const nonce = envelope.subarray(CIPHERTEXT_BYTES, CIPHERTEXT_BYTES + NONCE_BYTES);
  const sealed = envelope.subarray(CIPHERTEXT_BYTES + NONCE_BYTES);
  const sharedSecret = await decapsulate(cipherText);
  const aead = await messageCipher(wrapKey(sharedSecret, binding, cipherText));
  sharedSecret.fill(0);
  const key = await aead.open(nonce, sealed, binding);
  if (key.length !== EPOCH_KEY_BYTES) throw new EpochError('ENVELOPE');
  return key;
}

/** Whether `key` is the epoch key the maker committed to in this announcement (step 11's check). */
export const matchesCommitment = (
  key: Uint8Array,
  place: EpochPlace,
  announcement: Announcement,
): boolean => same(epochCommitment(key, place), announcement.commitment);
