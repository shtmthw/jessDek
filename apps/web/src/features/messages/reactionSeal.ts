import { encodeFields, kdf, sign, uint32 } from '@/lib/pqc';
import { decodeReaction, encodeReaction } from './payload';
import { OpenError, openPart, sealPart, type MessageWhere } from './seal';

/**
 * Sealing and signing one reaction, and checking and opening it (CRYPTO.md §3, message encryption
 * step 8). Reactions follow the rules messages do; the cryptography only is here (the epoch key
 * comes from epochs.ts, the reactor's key from the trust store, the signer from identity.ts).
 *
 * - **The reaction key** = `kdf('message', E, encodeFields('jessdek/v1/reaction-key', chat,
 *   reactor, epoch, message id, reaction id))`, under the reactor's own epoch key for the chat. The
 *   browser makes a new random reaction id for every change of reaction, so no two reactions share a
 *   key; the 12 random nonce bytes would keep (key, nonce) pairs apart on their own as well.
 * - **The AAD** is `messageAad` with field `reaction`: the chat, the message reacted to, the reactor
 *   and their device, the epoch. The reaction id is bound by the key and the signature.
 * - **The signature** (the reactor's device, ML-DSA-87, `'message'` context) is over
 *   `encodeFields('jessdek/v1/reaction-signed', chat, message id, reaction id, reactor, device,
 *   epoch, sealed emoji)`: everything the server stores about the reaction but its time.
 * - **The payload** is the emoji padded to 256 bytes (payload.ts), so every sealed reaction is 284
 *   bytes. Labels: every payload signed or derived in the `'message'` context starts with its own,
 *   so a reaction's key or signature can never pass for a message's, or the other way round.
 */

const KEY_LABEL = 'jessdek/v1/reaction-key';
const SIGNED_LABEL = 'jessdek/v1/reaction-signed';

/** Where a reaction belongs, all of it checked by the receiver (never read from the reaction). */
export interface ReactionWhere {
  conversationId: string;
  /** The message reacted to. */
  messageId: string;
  /** Made by the reactor's browser, new for every change of reaction (`r_` + 16 random bytes). */
  reactionId: string;
  /** Who reacted, and which of their devices sealed and signed it. */
  reactorId: string;
  deviceId: string;
  /** The reactor's epoch for this chat that it's sealed under. */
  epoch: number;
}

export interface SealedReaction {
  sealedEmoji: Uint8Array;
  signature: Uint8Array;
}

function whole(where: ReactionWhere): ReactionWhere {
  const { conversationId, messageId, reactionId, reactorId, deviceId } = where;
  if (![conversationId, messageId, reactionId, reactorId, deviceId].every(Boolean))
    throw new TypeError('A reaction needs its whole place');
  return where;
}

/** The place in `messageAad` terms: field `reaction` of the message reacted to, by the reactor. */
const aadPlace = (w: ReactionWhere): MessageWhere => ({
  conversationId: w.conversationId,
  messageId: w.messageId,
  senderId: w.reactorId,
  deviceId: w.deviceId,
  epoch: w.epoch,
});

export const reactionKey = (epochKey: Uint8Array, where: ReactionWhere): Uint8Array => {
  const w = whole(where);
  return kdf(
    'message',
    epochKey,
    encodeFields(
      KEY_LABEL,
      w.conversationId,
      w.reactorId,
      uint32(w.epoch, 'epoch'),
      w.messageId,
      w.reactionId,
    ),
  );
};

/** The bytes the reactor's device signs. */
export const reactionSignedBytes = (where: ReactionWhere, sealedEmoji: Uint8Array) => {
  const w = whole(where);
  return encodeFields(
    SIGNED_LABEL,
    w.conversationId,
    w.messageId,
    w.reactionId,
    w.reactorId,
    w.deviceId,
    uint32(w.epoch, 'epoch'),
    sealedEmoji,
  );
};

/** Seals an emoji under the reactor's epoch key and signs it (`signer`: identity.ts's `signMessage`). */
export async function sealReaction(
  where: ReactionWhere,
  epochKey: Uint8Array,
  emoji: string,
  signer: (payload: Uint8Array) => Promise<Uint8Array>,
): Promise<SealedReaction> {
  const key = reactionKey(epochKey, where);
  try {
    const sealedEmoji = await sealPart(key, aadPlace(where), 'reaction', 0, encodeReaction(emoji));
    return { sealedEmoji, signature: await signer(reactionSignedBytes(where, sealedEmoji)) };
  } finally {
    key.fill(0);
  }
}

/**
 * The first two checks, before any key is fetched for it: the reactor's device is trusted here
 * (`reactorKey` is the trust store's key for it, null when it isn't) and its signature is right for
 * the place the receiver checked. Throws an `OpenError` naming the check that failed.
 */
export function verifyReaction(
  where: ReactionWhere,
  stored: SealedReaction,
  reactorKey: Uint8Array | null,
): void {
  if (!reactorKey) throw new OpenError('UNTRUSTED');
  if (
    !sign.verify(
      'message',
      stored.signature,
      reactionSignedBytes(where, stored.sealedEmoji),
      reactorKey,
    )
  )
    throw new OpenError('SIGNATURE');
}

/**
 * Opens a reaction `verifyReaction` accepted, under the place the receiver checked. Throws
 * `OpenError('OPEN')` if it doesn't open there and `OpenError('MALFORMED')` if what's inside isn't
 * one padded field. Whether that field is an emoji is the receiver's rules' call (rules.ts).
 */
export async function openVerifiedReaction(
  where: ReactionWhere,
  stored: SealedReaction,
  epochKey: Uint8Array,
): Promise<string> {
  const key = reactionKey(epochKey, where);
  try {
    const plain = await openPart(key, aadPlace(where), 'reaction', 0, stored.sealedEmoji);
    try {
      return decodeReaction(plain);
    } catch {
      throw new OpenError('MALFORMED');
    }
  } finally {
    key.fill(0);
  }
}
