import { z } from 'zod';
import { config } from '../config.js';
import { prisma } from '../db.js';
import { fail, parseInput } from '../errors.js';
import { publishToUsers } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { messageInclude, type MessageWithSender } from '../types.js';
import { blockedBetween, withoutBlocked } from './blocks.js';
import { memberIds, notifyConversation, requireMember, requestLimiter } from './conversations.js';

/**
 * A message's id, made by the browser that sends it: `m_` and 16 random bytes in base64url. The last
 * character carries only two bits, so it's one of four: each 16 bytes have exactly one spelling.
 */
const idSchema = z.string().regex(/^m_[A-Za-z0-9_-]{21}[AQgw]$/, 'Invalid message id');

const captionSchema = z
  .string({ required_error: 'Write a message first' })
  .transform((s) => s.trim())
  .pipe(z.string().max(4000, 'Messages can be up to 4000 characters'));

// New files are hashed with SHA-384 (96 hex characters). Older rows keep their 64-character SHA-256
// hash and are only read, never accepted here.
const DIGEST = /^[0-9a-f]{96}$/;
const THUMBHASH = /^[A-Za-z0-9+/]{1,64}={0,2}$/;
const dim = z.number().int().min(1).max(16384);
const fileName = (fallback: string) =>
  z.string().transform(
    (s) =>
      s
        .normalize('NFC')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f/\\]/g, '')
        .trim()
        .slice(0, 120) || fallback,
  );
const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

const imageSchema = z.object({
  kind: z.literal('IMAGE'),
  mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']),
  name: fileName('photo'),
  size: z
    .number()
    .int()
    .min(1)
    .max(config.media.maxImageBytes, `Photos can be up to ${mb(config.media.maxImageBytes)} MB`),
  width: dim,
  height: dim,
  digest: z.string().regex(DIGEST, 'Invalid file hash'),
  thumbhash: z.string().regex(THUMBHASH).nullish(),
});
const videoSchema = z.object({
  kind: z.literal('VIDEO'),
  mimeType: z.enum(['video/mp4', 'video/webm', 'video/quicktime']),
  name: fileName('video'),
  size: z
    .number()
    .int()
    .min(1)
    .max(config.media.maxVideoBytes, `Videos can be up to ${mb(config.media.maxVideoBytes)} MB`),
  width: dim,
  height: dim,
  durationMs: z
    .number()
    .int()
    .min(0)
    .max(3 * 60 * 60 * 1000),
  digest: z.string().regex(DIGEST, 'Invalid file hash'),
  thumbhash: z.string().regex(THUMBHASH).nullish(),
  posterDigest: z.string().regex(DIGEST, 'Invalid poster hash'),
  posterSize: z.number().int().min(1).max(config.media.maxPosterBytes),
  posterMime: z.enum(['image/jpeg', 'image/webp']),
});
const attachmentsSchema = z
  .array(z.discriminatedUnion('kind', [imageSchema, videoSchema]))
  .max(config.media.maxAttachments, `You can send up to ${config.media.maxAttachments} at a time`);

type AttachmentInput = z.infer<typeof attachmentsSchema>[number];

const toRow = (a: AttachmentInput, position: number) => ({
  position,
  kind: a.kind,
  mimeType: a.mimeType,
  name: a.name,
  size: a.size,
  width: a.width,
  height: a.height,
  digest: a.digest,
  thumbhash: a.thumbhash ?? null,
  durationMs: a.kind === 'VIDEO' ? a.durationMs : null,
  posterDigest: a.kind === 'VIDEO' ? a.posterDigest : null,
  posterSize: a.kind === 'VIDEO' ? a.posterSize : null,
  posterMime: a.kind === 'VIDEO' ? a.posterMime : null,
});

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

/** What the sender chose: if all of this matches, a second send is the same message again. */
interface Sent {
  conversationId: string;
  senderId: string;
  body: string;
  replyToId: string | null;
  attachments: ReturnType<typeof toRow>[];
}

/**
 * The message already stored under `id`, when `sent` is that same message again: a retry after a lost
 * answer, a double tap. Null when the id is free. Any other use of a taken id is refused, always in
 * the same words: they don't tell whose message has it, or in which chat.
 */
async function alreadySent(id: string, sent: Sent): Promise<MessageWithSender | null> {
  const stored = await prisma.message.findUnique({ where: { id }, include: messageInclude });
  if (!stored) return null;
  const same =
    stored.conversationId === sent.conversationId &&
    stored.senderId === sent.senderId &&
    stored.body === sent.body &&
    stored.replyToId === sent.replyToId &&
    stored.attachments.length === sent.attachments.length &&
    sent.attachments.every((row, i) =>
      Object.entries(row).every(([k, v]) => stored.attachments[i]![k as keyof typeof row] === v),
    );
  if (!same) throw fail('CONFLICT', 'This message id is already in use', { field: 'id' });
  return stored;
}

export async function sendMessage(
  userId: string,
  messageId: unknown,
  conversationId: string,
  body: unknown,
  attachments?: unknown,
  replyToId?: string | null,
): Promise<MessageWithSender> {
  const id = parseInput(idSchema, messageId, 'id');
  const text = parseInput(captionSchema, body);
  const list = parseInput(attachmentsSchema, attachments ?? [], 'attachments');
  if (!text && list.length === 0) throw fail('BAD_USER_INPUT', 'Write a message first');
  if (list.length && !config.media.enabled)
    throw fail('FORBIDDEN', 'Photos and videos are turned off on this server');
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
    body: text,
    replyToId: replyToId || null,
    attachments: list.map(toRow),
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
    if (!text) throw fail('BAD_USER_INPUT', 'Write a message first');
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
      data: { ...sent, id, createdAt: now, attachments: { create: sent.attachments } },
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
