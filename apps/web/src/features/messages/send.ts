import { DeviceError, toBase64 } from '@/features/devices/api';
import { getDevice, nextMessageSeq, signMessage } from '@/features/devices';
import { toSealable, type PreparedAttachment } from '@/features/media/prepare';
import type { AttachmentInput } from '@/lib/gql';
import { sendingEpoch } from './epochs';
import { remember, type Openable, type ShownFile } from './open';
import { sealMessage, type MessageWhere } from './seal';

/**
 * Sealing a message to send (CRYPTO.md §3, message encryption step 6): this user's key for the chat
 * (epochs.ts), the sealed body and files and the device's signature (seal.ts), in the shape
 * `sendMessage` takes. Nothing leaves the browser as anything but ciphertext.
 *
 * **A message is sealed once.** The sealed bytes are kept under the message's id, and a retry sends
 * those same bytes, never a second sealing: the server then answers with the stored message if the
 * first try arrived (it compares the bytes), and no (key, nonce) pair is used twice.
 */

export interface SealedFields {
  epoch: number;
  sealedBody: string;
  signature: string;
  attachments?: AttachmentInput[];
}

interface Kept {
  fields: SealedFields;
  /** What it says, to show as sent without opening it again. */
  text: string;
  sentAt: number;
  seq: number;
  files: Omit<ShownFile, 'id'>[];
}
const kept = new Map<string, Kept>();

export interface Outgoing {
  /** `newMessageId()`: the same one for every attempt. */
  id: string;
  conversationId: string;
  /** The chat's members (this user among them or not). */
  memberIds: string[];
  text: string;
  replyToId: string | null;
  files: PreparedAttachment[];
}

export async function sealOutgoing(m: Outgoing): Promise<SealedFields> {
  const done = kept.get(m.id);
  if (done) return done.fields;
  const device = getDevice();
  if (!device) throw new DeviceError('This device has no key', 'NO_DEVICE');
  const epoch = await sendingEpoch(m.conversationId, m.memberIds);
  const where: MessageWhere = {
    conversationId: m.conversationId,
    messageId: m.id,
    senderId: device.userId,
    deviceId: device.deviceId,
    epoch: epoch.epoch,
  };
  const text = m.text.trim();
  const sentAt = Date.now();
  const seq = await nextMessageSeq(m.conversationId);
  const files = m.files.map(toSealable);
  const sealed = await sealMessage(
    where,
    epoch.key,
    { body: { text, sentAt, seq }, replyToId: m.replyToId, attachments: files },
    signMessage,
  );
  const fields: SealedFields = {
    epoch: epoch.epoch,
    sealedBody: toBase64(sealed.sealedBody),
    signature: toBase64(sealed.signature),
    attachments: sealed.attachments.length
      ? sealed.attachments.map((a) => ({
          kind: a.kind,
          size: a.size,
          posterSize: a.posterSize,
          sealed: toBase64(a.sealed),
        }))
      : undefined,
  };
  kept.set(m.id, {
    fields,
    text,
    sentAt,
    seq,
    files: files.map(({ posterSize, ...f }) => ({ ...f, posterSize })),
  });
  return fields;
}

/**
 * The server stored it: remember what it says, so it shows at once and isn't opened again (this
 * browser made it, so there is nothing to check). Call with the stored message the server returned.
 */
export function sentAs(conversationId: string, stored: Openable): void {
  const own = kept.get(stored.id);
  // Only what this browser sealed: a message stored under this id with other bytes isn't ours.
  if (
    !own ||
    stored.sealedBody !== own.fields.sealedBody ||
    stored.signature !== own.fields.signature ||
    stored.attachments.length !== own.files.length
  )
    return;
  remember(conversationId, stored, {
    ok: true,
    text: own.text,
    sentAt: own.sentAt,
    seq: own.seq,
    files: own.files.map((f, i) => ({ ...f, id: stored.attachments[i]!.id })),
  });
}

/** Drops the kept bytes of a message that won't be sent any more (discarded, or sent and shown). */
export const forgetSealed = (id: string): void => void kept.delete(id);
