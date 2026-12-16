import { DeviceError, toBase64 } from '@/features/devices/api';
import { getDevice, signMessage } from '@/features/devices';
import { newReactionId } from '@/lib/messageId';
import { onSignOut } from '@/lib/sessionHooks';
import { sendingEpoch } from './epochs';
import { rememberReaction, type OpenableReaction } from './open';
import { sealReaction, type ReactionWhere } from './reactionSeal';
import { isStaleEpoch } from './send';

/**
 * Sealing a reaction to send (CRYPTO.md §3, message encryption step 8): this user's current key for
 * the chat (`sendingEpoch`, so every rotation rule of step 7 applies: someone who left, or a device
 * that was removed, never gets a key a new reaction goes under), a new reaction id, the emoji sealed
 * and signed (reactionSeal.ts), in the shape `react` takes. Nothing leaves the browser as an emoji.
 *
 * If the server says the key it went under was replaced (`STALE_EPOCH`), it stored nothing: the
 * reaction is sealed again under the newer key (same reaction id: the new key makes a new reaction
 * key, so nothing repeats), at most twice. Removing a reaction isn't sealed: it is a plain delete.
 */

export interface SealedReactionFields {
  id: string;
  epoch: number;
  sealedEmoji: string;
  signature: string;
}

/** Reaction id → what this browser sealed and what it says, until the server has answered. */
const kept = new Map<string, { fields: SealedReactionFields; emoji: string }>();
onSignOut(() => kept.clear());

async function seal(
  conversationId: string,
  messageId: string,
  reactionId: string,
  emoji: string,
  after: number,
): Promise<SealedReactionFields> {
  const device = getDevice();
  if (!device) throw new DeviceError('This device has no key', 'NO_DEVICE');
  const epoch = await sendingEpoch(conversationId, { after });
  const where: ReactionWhere = {
    conversationId,
    messageId,
    reactionId,
    reactorId: device.userId,
    deviceId: device.deviceId,
    epoch: epoch.epoch,
  };
  const sealed = await sealReaction(where, epoch.key, emoji, signMessage);
  const fields: SealedReactionFields = {
    id: reactionId,
    epoch: epoch.epoch,
    sealedEmoji: toBase64(sealed.sealedEmoji),
    signature: toBase64(sealed.signature),
  };
  kept.set(reactionId, { fields, emoji });
  return fields;
}

const RESEALS = 2;

/**
 * Seals `emoji` as this user's reaction to `messageId` (a new reaction id) and sends it with `send`,
 * the `react` call. Resolves with what `send` returned; then call `reactionSentAs` with the stored
 * reaction from that answer.
 */
export async function sendReaction<T>(
  conversationId: string,
  messageId: string,
  emoji: string,
  send: (fields: SealedReactionFields) => Promise<T>,
): Promise<T> {
  const id = newReactionId();
  let after = 0;
  try {
    for (let attempt = 0; ; attempt++) {
      const fields = await seal(conversationId, messageId, id, emoji, after);
      try {
        return await send(fields);
      } catch (err) {
        if (!isStaleEpoch(err) || attempt >= RESEALS) throw err;
        after = fields.epoch;
      }
    }
  } catch (err) {
    kept.delete(id);
    throw err;
  }
}

/**
 * The server stored it: remember its emoji, so it shows at once and isn't opened again (this
 * browser sealed it, so there is nothing to check). Only for exactly the bytes this browser made.
 */
export function reactionSentAs(
  conversationId: string,
  messageId: string,
  stored: OpenableReaction,
): void {
  const own = kept.get(stored.id);
  kept.delete(stored.id);
  const device = getDevice();
  if (
    !own ||
    !device ||
    stored.user.id !== device.userId ||
    stored.deviceId !== device.deviceId ||
    stored.epoch !== own.fields.epoch ||
    stored.sealedEmoji !== own.fields.sealedEmoji ||
    stored.signature !== own.fields.signature
  )
    return;
  rememberReaction(conversationId, messageId, stored, own.emoji);
}
