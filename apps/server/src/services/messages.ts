import { z } from 'zod';
import { decodeBytes } from '../bytes.js';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { fail, parseInput } from '../errors.js';
import { publishToUsers } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { messageInclude, type MessageWithSender } from '../types.js';
import { blockedBetween, withoutBlocked } from './blocks.js';
import { memberIds, notifyConversation, requireMember, requestLimiter } from './conversations.js';
import { sessionDevice } from './devices.js';

/**
 * Storing messages (CRYPTO.md §3, message encryption step 5). The body and every attachment's
 * details arrive sealed, and the sender's ML-DSA-87 signature covers all of it. The server keeps
 * them and can read none of it, and never checks a signature: the receiving browsers do. It checks
 * what it can see:
 *
 * - the sender is a member, and the chat's rules allow the message: blocks, message requests (one
 *   message, no files, no reply), rate limits;
 * - the sending device is the session's own, stamped here, never named by the request;
 * - the epoch is this sender's own key for this chat, is ready (every recipient has its envelope),
 *   lists the session's device among its recipients, and is the sender's latest ready one (a retry
 *   of a message already stored under an older one still gets the stored message);
 * - exact shapes: a 4627-byte signature, and sealed parts of 12 nonce bytes, a ciphertext padded
 *   to a multiple of 256 bytes, and a 16-byte tag (so 284 bytes or more, and 28 over a multiple of
 *   256), a body of at most 16 KiB, a file's details at most 4 KiB;
 * - what the server still limits: how many files, their kind, and their sizes (plain, and signed).
 *
 * What it can't check any more (text length, file names, types, hashes) is the receiver's job now:
 * messageRules.ts.
 */

/** A message's id, made by the browser that sends it: `m_` and 16 random bytes in base64url. The
 * last character carries only two bits, so it's one of four: each 16 bytes have exactly one
 * spelling. */
const idSchema = z.string().regex(/^m_[A-Za-z0-9_-]{21}[AQgw]$/, 'Invalid message id');

export const MESSAGE_SIGNATURE_BYTES = 4627;
/** A sealed part is 12 nonce bytes, the ciphertext and a 16-byte tag. */
const SEALED_OVERHEAD = 28;
/** The payload inside is padded to a multiple of this many bytes (apps/web/.../payload.ts). */
const PAD_STEP = 256;
export const MIN_SEALED_BYTES = SEALED_OVERHEAD + PAD_STEP;
export const MAX_SEALED_BODY_BYTES = SEALED_OVERHEAD + 16 * 1024;
export const MAX_SEALED_DETAILS_BYTES = SEALED_OVERHEAD + 4 * 1024;

const sealedLength = (max: number) => ({
  ok: (n: number) => n >= MIN_SEALED_BYTES && n <= max && (n - SEALED_OVERHEAD) % PAD_STEP === 0,
});
export const epochSchema = z.number().int().min(1).max(0xffffffff);
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

const sizeOf = (max: number, what: string) =>
  z
    .number()
    .int()
    .min(1)
    .max(max, `${what} can be up to ${mb(max)} MB`);

/** An attachment as the sender gives it: kind and sizes in the clear, the rest sealed (base64). */
const imageSchema = z.object({
  kind: z.literal('IMAGE'),
  size: sizeOf(config.media.maxImageBytes, 'Photos'),
  // A photo has no poster.
  posterSize: z.null().optional(),
  sealed: z.string(),
});
const videoSchema = z.object({
  kind: z.literal('VIDEO'),
  size: sizeOf(config.media.maxVideoBytes, 'Videos'),
  posterSize: z.number().int().min(1).max(config.media.maxPosterBytes),
  sealed: z.string(),
});
const attachmentsSchema = z
  .array(z.discriminatedUnion('kind', [imageSchema, videoSchema]))
  .max(config.media.maxAttachments, `You can send up to ${config.media.maxAttachments} at a time`);

type AttachmentInput = z.infer<typeof attachmentsSchema>[number];

const toRow = (a: AttachmentInput, position: number) => ({
  position,
  kind: a.kind,
  size: a.size,
  posterSize: a.kind === 'VIDEO' ? a.posterSize : null,
  sealed: decodeBytes(
    a.sealed,
    'attachments',
    sealedLength(MAX_SEALED_DETAILS_BYTES),
    'That isn’t a sealed attachment',
  ),
});

export const sameBytes = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

// 30 messages per 10 seconds per user; typing pings are cheaper but still bounded.
export const sendLimiter = new RateLimiter(30, 10_000);
export const typingLimiter = new RateLimiter(20, 10_000);

export interface MessagePage {
  messages: MessageWithSender[];
  hasMore: boolean;
}

export async function listMessages(
  userId: string,
  conversationId: string,
  before: string | null | undefined,
  limit: number | null | undefined,
): Promise<MessagePage> {
  await requireMember(userId, conversationId);
  const take = Math.min(Math.max(limit ?? 30, 1), 100);

  let cursorWhere = {};
  if (before) {
    const anchor = await prisma.message.findFirst({ where: { id: before, conversationId } });
    if (!anchor) throw fail('BAD_USER_INPUT', 'Unknown cursor');
    cursorWhere = {
      OR: [
        { createdAt: { lt: anchor.createdAt } },
        { createdAt: anchor.createdAt, id: { lt: anchor.id } },
      ],
    };
  }

  const rows = await prisma.message.findMany({
    where: { conversationId, ...cursorWhere },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: take + 1,
    include: messageInclude,
  });
  const hasMore = rows.length > take;
  // Newest page first from the DB, returned oldest → newest for rendering.
  return { messages: rows.slice(0, take).reverse(), hasMore };
}

/**
 * The message that holds an attachment, for a member of its chat: a device asked for a file it
 * hasn't opened the chat of yet reads the file's sealed details from it (the server no longer has
 * the file's hash). A missing attachment and a non-member look identical, so ids can't be probed.
 */
export async function messageOfAttachment(
  userId: string,
  attachmentId: string,
): Promise<MessageWithSender> {
  const attachment = await prisma.attachment.findUnique({
    where: { id: String(attachmentId) },
    select: { message: { select: { id: true, conversationId: true } } },
  });
  if (!attachment) throw fail('NOT_FOUND', 'Conversation not found');
  await requireMember(userId, attachment.message.conversationId);
  return prisma.message.findUniqueOrThrow({
    where: { id: attachment.message.id },
    include: messageInclude,
  });
}

/** What the sender chose: if all of this matches, a second send is the same message again. */
interface Sent {
  conversationId: string;
  senderId: string;
  senderDeviceId: string;
  /** The epoch's number. */
  epoch: number;
  sealedBody: Uint8Array;
  signature: Uint8Array;
  replyToId: string | null;
  attachments: ReturnType<typeof toRow>[];
}

/**
 * The message already stored under `id`, when `sent` is that same message again: a retry after a lost
 * answer, a double tap. Null when the id is free. Any other use of a taken id is refused, always in
 * the same words: they don't tell whose message has it, or in which chat. "The same" means the same
 * sealed bytes and signature, under the same epoch and device, and the same files and reply link.
 */
async function alreadySent(id: string, sent: Sent): Promise<MessageWithSender | null> {
  const stored = await prisma.message.findUnique({ where: { id }, include: messageInclude });
  if (!stored) return null;
  const same =
    stored.conversationId === sent.conversationId &&
    // The device names the sender (a device has one user), so this can't differ on its own: kept so a
    // stored message is never another person's, and left without a canary (nothing could catch it).
    stored.senderId === sent.senderId &&
    stored.senderDeviceId === sent.senderDeviceId &&
    stored.epoch.number === sent.epoch &&
    sameBytes(stored.sealedBody, sent.sealedBody) &&
    sameBytes(stored.signature, sent.signature) &&
    stored.replyToId === sent.replyToId &&
    stored.attachments.length === sent.attachments.length &&
    sent.attachments.every((row, i) => {
      const file = stored.attachments[i]!;
      return (
        file.kind === row.kind &&
        file.size === row.size &&
        file.posterSize === row.posterSize &&
        sameBytes(file.sealed, row.sealed)
      );
    });
  if (!same) throw fail('CONFLICT', 'This message id is already in use', { field: 'id' });
  return stored;
}

/**
 * The key a member may send under in a chat right now (messages, and reactions since step 8): their
 * own epoch `epoch` for this chat, made by one of their devices, with every envelope in (ready),
 * sealed to `deviceId` (the session's own) too, and their latest ready one. Looked up by the session
 * user, so nobody names another member's key. Throws otherwise; an older key than the latest is
 * `CONFLICT` with reason `STALE_EPOCH`, and the browser seals again under the newer one.
 */
export async function sendingKey(
  userId: string,
  conversationId: string,
  epoch: number,
  deviceId: string,
): Promise<{ id: string }> {
  const key = await prisma.keyEpoch.findUnique({
    where: { conversationId_userId_number: { conversationId, userId, number: epoch } },
    select: { id: true, readyAt: true, recipientDeviceIds: true },
  });
  if (!key) throw fail('BAD_USER_INPUT', 'That isn’t your key for this chat', { field: 'epoch' });
  if (!key.readyAt) throw fail('BAD_USER_INPUT', 'That key isn’t ready yet', { field: 'epoch' });
  if (!key.recipientDeviceIds.includes(deviceId))
    throw fail('BAD_USER_INPUT', 'This browser doesn’t have that key', { field: 'epoch' });
  // Only the sender's latest ready key (step 7): once a newer one is ready (someone left, a device
  // was removed, the old one ran out), nothing more goes under the old one, which a removed device
  // may hold. The sending browser seals the message again under the newer key, under the same id.
  const newer = await prisma.keyEpoch.findFirst({
    where: { conversationId, userId, number: { gt: epoch }, readyAt: { not: null } },
    select: { id: true },
  });
  if (newer)
    throw fail('CONFLICT', 'There’s a newer key for this chat. Try again', {
      field: 'epoch',
      reason: 'STALE_EPOCH',
    });
  return { id: key.id };
}

export async function sendMessage(
  userId: string,
  sessionId: string,
  messageId: unknown,
  conversationId: string,
  epochNumber: unknown,
  sealedBody: unknown,
  signature: unknown,
  attachments?: unknown,
  replyToId?: string | null,
): Promise<MessageWithSender> {
  const id = parseInput(idSchema, messageId, 'id');
  const epoch = parseInput(epochSchema, epochNumber, 'epoch');
  const list = parseInput(attachmentsSchema, attachments ?? [], 'attachments').map(toRow);
  const body = decodeBytes(
    sealedBody,
    'sealedBody',
    sealedLength(MAX_SEALED_BODY_BYTES),
    'That isn’t a sealed message',
  );
  const sig = decodeBytes(
    signature,
    'signature',
    { exact: MESSAGE_SIGNATURE_BYTES },
    'That isn’t a valid signature',
  );
  if (list.length && !config.media.enabled)
    throw fail('FORBIDDEN', 'Photos and videos are turned off on this server');
  // The device is the session's own, never one the request names.
  const deviceId = await sessionDevice(userId, sessionId);
  if (!deviceId)
    throw fail('FORBIDDEN', 'This browser has no device key yet. Reload the page and try again.');
  await requireMember(userId, conversationId);
  const conversation = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: {
      type: true,
      requestState: true,
      requestedById: true,
      requestSentAt: true,
      members: {
        select: { userId: true, hiddenAt: true, user: { select: { displayName: true } } },
      },
    },
  });
  const sent: Sent = {
    conversationId,
    senderId: userId,
    senderDeviceId: deviceId,
    epoch,
    sealedBody: body,
    signature: sig,
    replyToId: replyToId || null,
    attachments: list,
  };
  // Before the rules below: the first send passed them, and may have changed what they'd say now (a
  // message request is one message). Read after the conversation, so a send that finished in between
  // is seen here. Nothing is stored, counted or announced a second time.
  const stored = await alreadySent(id, sent);
  if (stored) return stored;

  const other = conversation.members.find((m) => m.userId !== userId);
  if (conversation.type === 'DIRECT') {
    if (!other || (await blockedBetween(userId, other.userId)))
      throw fail('FORBIDDEN', 'You can’t message this person');
  }
  // A message request: the person who started it sends one message, text only, then waits.
  const request = conversation.requestState !== null;
  if (request) {
    const name = other?.user.displayName.split(' ')[0] ?? 'They';
    if (conversation.requestState === 'DECLINED')
      throw fail(
        'FORBIDDEN',
        conversation.requestedById === userId
          ? `${name} declined your message request`
          : 'You declined this message request',
      );
    if (conversation.requestedById !== userId)
      throw fail('FORBIDDEN', 'Accept the request to reply');
    if (conversation.requestSentAt)
      throw fail('FORBIDDEN', `You can send one message until ${name} accepts`);
    if (list.length)
      throw fail('BAD_USER_INPUT', `Photos and videos can wait until ${name} accepts`, {
        field: 'attachments',
      });
    if (replyToId) throw fail('BAD_USER_INPUT', 'Message requests can’t be replies');
    if (!requestLimiter.allow(userId))
      throw fail('RATE_LIMITED', 'You’ve reached out to a lot of people. Try again later');
  }
  if (replyToId) {
    const original = await prisma.message.findUnique({
      where: { id: replyToId },
      select: { conversationId: true },
    });
    if (original?.conversationId !== conversationId)
      throw fail('BAD_USER_INPUT', 'You can only reply to a message in this chat', {
        field: 'replyToId',
      });
  }
  // The sender's own key for this chat, ready, sealed to this device, and their latest.
  const key = await sendingKey(userId, conversationId, epoch, deviceId);
  if (!sendLimiter.allow(userId)) throw fail('RATE_LIMITED', 'You’re sending messages too fast');
  sendLimiter.hit(userId);

  const now = new Date();
  const storing = prisma.$transaction(async (tx) => {
    if (request) {
      // The one-message rule, atomically: of two sends racing (two tabs, a double tap), only the
      // one that marks the request as sent gets through.
      const claimed = await tx.conversation.updateMany({
        where: {
          id: conversationId,
          requestState: 'PENDING',
          requestedById: userId,
          requestSentAt: null,
        },
        data: { requestSentAt: now },
      });
      if (claimed.count === 0) throw fail('FORBIDDEN', 'You’ve already sent your request');
    }
    const created = await tx.message.create({
      data: {
        id,
        conversationId,
        senderId: userId,
        senderDeviceId: deviceId,
        epochId: key.id,
        createdAt: now,
        replyToId: sent.replyToId,
        sealedBody: body,
        signature: sig,
        attachments: { create: list },
      },
      include: messageInclude,
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now } });
    await tx.conversationMember.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { lastReadAt: now },
    });
    // Something new: anyone who had removed this chat from their list gets it back.
    await tx.conversationMember.updateMany({
      where: { conversationId, hiddenAt: { not: null } },
      data: { hiddenAt: null },
    });
    return created;
  });
  let message: MessageWithSender;
  try {
    message = await storing;
  } catch (err) {
    // Two sends of one id at once: the id is the primary key, so only one was stored. The other ends
    // up here, and gets the stored message too (or the refusal, if it wasn't the same message).
    const winner = await alreadySent(id, sent);
    if (winner) return winner;
    throw err;
  }
  if (request) requestLimiter.hit(userId);
  const unhidden = conversation.members.filter((m) => m.hiddenAt).map((m) => m.userId);
  // The request just reached its recipient: their list learns about the chat before the message,
  // and the sender's tabs learn it's sent (their composer locks).
  const told = new Set([
    ...unhidden,
    ...(request ? [userId, ...(other ? [other.userId] : [])] : []),
  ]);
  if (told.size) notifyConversation(told, conversationId);

  publishToUsers(await memberIds(conversationId), {
    __typename: 'MessageAdded',
    conversationId,
    message,
  });
  return message;
}

export async function setTyping(userId: string, conversationId: string): Promise<boolean> {
  await requireMember(userId, conversationId);
  // Nobody sees typing in a message request (it would reach the recipient before the request).
  const { requestState } = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
    select: { requestState: true },
  });
  if (requestState) return false;
  if (!typingLimiter.allow(userId)) return false;
  typingLimiter.hit(userId);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  // Typing never crosses a block, in either direction.
  const others = await withoutBlocked(
    userId,
    (await memberIds(conversationId)).filter((id) => id !== userId),
  );
  publishToUsers(others, { __typename: 'TypingStarted', conversationId, user });
  return true;
}
