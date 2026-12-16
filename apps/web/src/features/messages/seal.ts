import {
  encodeFields,
  kdf,
  messageAad,
  messageCipher,
  sign,
  uint32,
  type MessageField,
} from '@/lib/pqc';
import {
  decodeAttachment,
  decodeBody,
  encodeAttachment,
  encodeBody,
  type AttachmentDetails,
  type BodyPayload,
} from './payload';

/**
 * Sealing and signing one message, and checking and opening it (CRYPTO.md §3, message encryption
 * step 4). The cryptography only: the epoch key comes from epochs.ts, the sender's key from the
 * trust store, and the signer from identity.ts.
 *
 * - **The message key** K = `kdf('message', E, encodeFields('jessdek/v1/message-key', chat,
 *   sender, epoch, message id))`: one per message, because ids are unique. Each AES-256-GCM call
 *   also gets 12 fresh random nonce bytes (the key is shared by the sender's devices, so never a
 *   counter). Either alone keeps (key, nonce) pairs from repeating; having both costs nothing.
 * - **Every part is sealed with its AAD** (`messageAad`): the body as field 'body' at position 0,
 *   each attachment's details as 'attachment' at its position. Sealed = nonce ‖ ciphertext ‖ tag.
 * - **The signature** (ML-DSA-87, the sending device, 'message' context) covers everything the
 *   server stores about the message except its time: chat, id, sender, device, epoch, reply link,
 *   the sealed body and, per attachment, its kind, size, poster size and sealed details. A shared
 *   key alone would let any member forge another member's messages; the signature doesn't.
 * - **Opening checks the signature first** (3 ms, and forgeries stop early), against the key the
 *   trust store holds for the sending device, then opens each part under the AAD rebuilt from the
 *   place the receiver checked.
 */

const KEY_LABEL = 'jessdek/v1/message-key';
const SIGNED_LABEL = 'jessdek/v1/message-signed';
const NONCE_BYTES = 12;

/** Where a message belongs: every part of its AAD but the field and position. */
export interface MessageWhere {
  conversationId: string;
  messageId: string;
  senderId: string;
  deviceId: string;
  epoch: number;
}

/** An attachment as the server stores it: kind and sizes plain (and signed), the rest sealed. */
export interface SealedAttachment {
  kind: 'IMAGE' | 'VIDEO';
  size: number;
  posterSize: number | null;
  sealed: Uint8Array;
}

export interface SealedMessage {
  replyToId: string | null;
  sealedBody: Uint8Array;
  attachments: SealedAttachment[];
  signature: Uint8Array;
}

export interface OpenedMessage {
  body: BodyPayload;
  attachments: (Omit<SealedAttachment, 'sealed'> & AttachmentDetails)[];
}

/** Why a stored message can't be shown. */
export type OpenFailure = 'UNTRUSTED' | 'SIGNATURE' | 'OPEN' | 'MALFORMED';
export class OpenError extends Error {
  constructor(readonly code: OpenFailure) {
    super(`Message refused: ${code}`);
    this.name = 'OpenError';
  }
}

export const messageKey = (epochKey: Uint8Array, where: MessageWhere): Uint8Array =>
  kdf(
    'message',
    epochKey,
    encodeFields(
      KEY_LABEL,
      where.conversationId,
      where.senderId,
      uint32(where.epoch, 'epoch'),
      where.messageId,
    ),
  );

const aad = (where: MessageWhere, field: MessageField, position: number) =>
  messageAad({ ...where, field, position });

/** Seals one part under `key` and its AAD: nonce ‖ ciphertext ‖ tag. (Reactions use it too.) */
export async function sealPart(
  key: Uint8Array,
  where: MessageWhere,
  field: MessageField,
  position: number,
  plain: Uint8Array,
): Promise<Uint8Array> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const sealed = await (await messageCipher(key)).seal(nonce, plain, aad(where, field, position));
  const out = new Uint8Array(NONCE_BYTES + sealed.length);
  out.set(nonce);
  out.set(sealed, NONCE_BYTES);
  return out;
}

/** Opens one part sealed by `sealPart`; throws `OpenError('OPEN')` if it doesn't open there. */
export async function openPart(
  key: Uint8Array,
  where: MessageWhere,
  field: MessageField,
  position: number,
  sealed: Uint8Array,
): Promise<Uint8Array> {
  if (sealed.length < NONCE_BYTES + 16) throw new OpenError('OPEN');
  try {
    return await (
      await messageCipher(key)
    ).open(
      sealed.subarray(0, NONCE_BYTES),
      sealed.subarray(NONCE_BYTES),
      aad(where, field, position),
    );
  } catch {
    throw new OpenError('OPEN');
  }
}

/** The bytes the sending device signs. */
export const signedBytes = (where: MessageWhere, m: Omit<SealedMessage, 'signature'>) =>
  encodeFields(
    SIGNED_LABEL,
    where.conversationId,
    where.messageId,
    where.senderId,
    where.deviceId,
    uint32(where.epoch, 'epoch'),
    m.replyToId ?? '',
    m.sealedBody,
    encodeFields(
      ...m.attachments.flatMap((a) => [
        a.kind,
        String(a.size),
        a.posterSize === null ? '' : String(a.posterSize),
        a.sealed,
      ]),
    ),
  );

/**
 * Seals a message's body and each attachment's details under the epoch key, and signs it all
 * (`signer`: identity.ts's `signMessage`).
 */
export async function sealMessage(
  where: MessageWhere,
  epochKey: Uint8Array,
  message: {
    body: BodyPayload;
    replyToId: string | null;
    attachments: (Omit<SealedAttachment, 'sealed'> & AttachmentDetails)[];
  },
  signer: (payload: Uint8Array) => Promise<Uint8Array>,
): Promise<SealedMessage> {
  const key = messageKey(epochKey, where);
  try {
    const sealedBody = await sealPart(key, where, 'body', 0, encodeBody(message.body));
    const attachments = await Promise.all(
      message.attachments.map(async (a, i) => ({
        kind: a.kind,
        size: a.size,
        posterSize: a.posterSize,
        sealed: await sealPart(key, where, 'attachment', i, encodeAttachment(a)),
      })),
    );
    const unsigned = { replyToId: message.replyToId, sealedBody, attachments };
    return { ...unsigned, signature: await signer(signedBytes(where, unsigned)) };
  } finally {
    key.fill(0);
  }
}

/**
 * The first two checks of opening a stored message, on their own so a forgery is stopped before
 * anything is fetched or decrypted for it: the sending device is trusted (`senderKey` is the trust
 * store's key for it, null when it isn't) and the signature checks out against that key, over the
 * `where` the receiver checked. Throws an `OpenError` naming the check that failed.
 */
export function verifyMessage(
  where: MessageWhere,
  stored: SealedMessage,
  senderKey: Uint8Array | null,
): void {
  if (!senderKey) throw new OpenError('UNTRUSTED');
  if (!sign.verify('message', stored.signature, signedBytes(where, stored), senderKey))
    throw new OpenError('SIGNATURE');
}

/**
 * Opens a message `verifyMessage` has accepted. `where` is the place the receiver checked (the chat
 * it asked for, the row's id, sender and device, the epoch `epochKey` belongs to), never bytes that
 * came with the message. Throws `OpenError('OPEN')` when a part doesn't open under that place and
 * `OpenError('MALFORMED')` when it opens to something that isn't a message.
 */
export async function openVerified(
  where: MessageWhere,
  stored: SealedMessage,
  epochKey: Uint8Array,
): Promise<OpenedMessage> {
  const key = messageKey(epochKey, where);
  try {
    const body = await openPart(key, where, 'body', 0, stored.sealedBody);
    const parts = await Promise.all(
      stored.attachments.map((a, i) => openPart(key, where, 'attachment', i, a.sealed)),
    );
    try {
      return {
        body: decodeBody(body),
        attachments: stored.attachments.map((a, i) => ({
          kind: a.kind,
          size: a.size,
          posterSize: a.posterSize,
          ...decodeAttachment(parts[i]!),
        })),
      };
    } catch {
      throw new OpenError('MALFORMED');
    }
  } finally {
    key.fill(0);
  }
}

/**
 * Checks and opens a stored message in one go: `verifyMessage`, then `openVerified`. Throws an
 * `OpenError` naming the first check that failed.
 */
export async function openMessage(
  where: MessageWhere,
  stored: SealedMessage,
  senderKey: Uint8Array | null,
  epochKey: Uint8Array,
): Promise<OpenedMessage> {
  verifyMessage(where, stored, senderKey);
  return openVerified(where, stored, epochKey);
}
