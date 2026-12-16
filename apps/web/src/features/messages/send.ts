import { DeviceError, toBase64 } from '@/features/devices/api';
import { getDevice, nextMessageSeq, signMessage } from '@/features/devices';
import { toSealable, type PreparedAttachment } from '@/features/media/prepare';
import type { AttachmentInput } from '@/lib/gql';
import { onSignOut } from '@/lib/sessionHooks';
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
 *
 * **Except under a key that's been replaced (step 7).** Every attempt first brings this user's key
 * for the chat up to date (someone left since the last try, say: a new epoch is made then). The
 * server takes a message only under the sender's latest ready key, so kept bytes under an older one
 * are refused (`STALE_EPOCH`) unless the first try was stored; only then is the message sealed again,
 * under the newer key, with the same id, time and number. A new key gives a new message key, so no
 * (key, nonce) pair repeats, and a message sealed before someone was removed never goes out under
 * the key they hold.
 */

export interface SealedFields {
  epoch: number;
  sealedBody: string;
  signature: string;
  attachments?: AttachmentInput[];
}

interface Kept {
  fields: SealedFields;
  /** The server refused `fields.epoch` as no longer this user's latest: seal again, newer. */
  stale?: boolean;
  /** What it says, to show as sent without opening it again. */
  text: string;
  sentAt: number;
  seq: number;
  files: Omit<ShownFile, 'id'>[];
}
const kept = new Map<string, Kept>();
/**
 * A message's time and number, taken before its first sealing: a sealing that fails (and its retry)
 * keeps them, so a failure never leaves a gap in this device's numbers that reads as a lost message.
 */
const reserved = new Map<string, { sentAt: number; seq: number }>();
// The plaintext of unsent messages never outlives the account that wrote it.
onSignOut(() => {
  kept.clear();
  reserved.clear();
});

export interface Outgoing {
  /** `newMessageId()`: the same one for every attempt. */
  id: string;
  conversationId: string;
  text: string;
  replyToId: string | null;
  files: PreparedAttachment[];
}

export async function sealOutgoing(m: Outgoing): Promise<SealedFields> {
  const device = getDevice();
  if (!device) throw new DeviceError('This device has no key', 'NO_DEVICE');
  const done = kept.get(m.id);
  const epoch = await sendingEpoch(m.conversationId, {
    after: done?.stale ? done.fields.epoch : 0,
  });
  if (done && !done.stale) return done.fields;
  const where: MessageWhere = {
    conversationId: m.conversationId,
    messageId: m.id,
    senderId: device.userId,
    deviceId: device.deviceId,
    epoch: epoch.epoch,
  };
  const text = m.text.trim();
  // Sealed again (a replaced key): still the same message, so the same time and number.
  let slot = done ?? reserved.get(m.id);
  if (!slot) {
    slot = { sentAt: Date.now(), seq: await nextMessageSeq(m.conversationId) };
    reserved.set(m.id, slot);
  }
  const { sentAt, seq } = slot;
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

/** The server's answer to a message under a key that's no longer the sender's latest. */
export const isStaleEpoch = (err: unknown): boolean =>
  (
    err as { graphQLErrors?: { extensions?: Record<string, unknown> }[] } | null
  )?.graphQLErrors?.some((e) => e.extensions?.reason === 'STALE_EPOCH') ?? false;

const RESEALS = 2;

/**
 * Seals `m` (once, see above) and sends it with `send`, the `sendMessage` call. If the server says
 * the key it went under has been replaced, it stored nothing: the message is sealed again under the
 * newer key and sent once more (at most twice: two of this user's devices may be trading keys).
 */
export async function sendSealed<T>(
  m: Outgoing,
  send: (fields: SealedFields) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const fields = await sealOutgoing(m);
    try {
      return await send(fields);
    } catch (err) {
      const own = kept.get(m.id);
      if (!isStaleEpoch(err) || !own || attempt >= RESEALS) throw err;
      own.stale = true;
    }
  }
}

/** Drops the kept bytes of a message that won't be sent any more (discarded, or sent and shown). */
export const forgetSealed = (id: string): void => {
  kept.delete(id);
  reserved.delete(id);
};
