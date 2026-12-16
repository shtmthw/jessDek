import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { decodeBytes } from '../bytes.js';
import { prisma } from '../db.js';
import { fail, parseInput } from '../errors.js';
import { publishToUsers } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { messageInclude, type MessageWithSender } from '../types.js';
import { blockedBetween } from './blocks.js';
import { memberIds, requireMember } from './conversations.js';
import { sessionDevice } from './devices.js';
import { epochSchema, MESSAGE_SIGNATURE_BYTES, sameBytes, sendingKey } from './messages.js';

/**
 * Reactions (CRYPTO.md §3, message encryption step 8). The emoji arrives sealed under the reactor's
 * own epoch key for the chat and signed by the reacting device, like a message; the server stores
 * it and can't read it, and never checks the signature (the browsers do, and check the emoji too:
 * `isEmoji` in messageRules.ts is the rule they apply). It checks what it can see:
 *
 * - the reactor is a member, the chat isn't a message request, nobody in a direct chat blocked the
 *   other, and the rate limit;
 * - the reacting device is the session's own, stamped here, never named by the request;
 * - the epoch is the reactor's own key for this chat, ready, sealed to the session's device, and
 *   their latest ready one (`sendingKey`, the same check as for messages: `STALE_EPOCH` otherwise);
 * - exact shapes: a reaction id the browser made (`r_` and 16 random bytes), a 284-byte sealed emoji
 *   (12 nonce bytes, the emoji padded to 256, a 16-byte tag: every emoji looks the same), and a
 *   4627-byte signature.
 *
 * Every change of reaction comes with a new reaction id, so its key is new. The same reaction sent
 * again (a retry) changes nothing; a reaction id already used for anything else is refused.
 * Removing a reaction is a plain delete: it tells the server only what it already knows.
 */

/** `r_` and 16 random bytes in base64url (the last character carries two bits: one spelling). */
const reactionIdSchema = z.string().regex(/^r_[A-Za-z0-9_-]{21}[AQgw]$/, 'Invalid reaction id');

/** 12 nonce bytes, the emoji padded to one 256-byte step, and a 16-byte tag. */
export const SEALED_EMOJI_BYTES = 284;

const reactionSchema = z.object({
  id: reactionIdSchema,
  epoch: epochSchema,
  sealedEmoji: z.string(),
  signature: z.string(),
});

// 40 reaction changes per 10 seconds per user.
export const reactLimiter = new RateLimiter(40, 10_000);

interface Sealed {
  reactionId: string;
  deviceId: string;
  epochId: string;
  sealedEmoji: Uint8Array<ArrayBuffer>;
  signature: Uint8Array<ArrayBuffer>;
}

const sameReaction = (row: Sealed, sent: Sealed) =>
  row.reactionId === sent.reactionId &&
  row.deviceId === sent.deviceId &&
  row.epochId === sent.epochId &&
  sameBytes(row.sealedEmoji, sent.sealedEmoji) &&
  sameBytes(row.signature, sent.signature);

const isUniqueViolation = (err: unknown) =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';

/**
 * Sets (or with `reaction: null`, removes) the caller's one reaction to a message. Reactions are
 * quiet: they never touch unread counts, the chat order or hidden chats.
 */
export async function react(
  userId: string,
  sessionId: string,
  messageId: string,
  reaction: unknown,
): Promise<MessageWithSender> {
  const input = reaction == null ? null : parseInput(reactionSchema, reaction, 'reaction');
  const sealed = input && {
    sealedEmoji: decodeBytes(
      input.sealedEmoji,
      'sealedEmoji',
      { exact: SEALED_EMOJI_BYTES },
      'That isn’t a sealed reaction',
    ),
    signature: decodeBytes(
      input.signature,
      'signature',
      { exact: MESSAGE_SIGNATURE_BYTES },
      'That isn’t a valid signature',
    ),
  };

  const target = await prisma.message.findUnique({
    where: { id: messageId },
    select: {
      conversationId: true,
      senderId: true,
      conversation: {
        select: { type: true, requestState: true, members: { select: { userId: true } } },
      },
    },
  });
  if (!target) throw fail('NOT_FOUND', 'Message not found');
  const { conversationId } = target;
  // Never reveal that a message exists in a chat you're not in.
  try {
    await requireMember(userId, conversationId);
  } catch {
    throw fail('NOT_FOUND', 'Message not found');
  }
  if (target.conversation.requestState)
    throw fail('FORBIDDEN', 'Reactions can wait until the request is accepted');
  if (target.conversation.type === 'DIRECT') {
    const other = target.conversation.members.find((m) => m.userId !== userId);
    if (!other || (await blockedBetween(userId, other.userId)))
      throw fail('FORBIDDEN', 'You can’t message this person');
  }

  let sent: Sealed | null = null;
  if (input && sealed) {
    // The device is the session's own, never one the request names.
    const deviceId = await sessionDevice(userId, sessionId);
    if (!deviceId)
      throw fail('FORBIDDEN', 'This browser has no device key yet. Reload the page and try again.');
    // The reactor's own key for the message's chat (never a chat the request names).
    const key = await sendingKey(userId, conversationId, input.epoch, deviceId);
    sent = { reactionId: input.id, deviceId, epochId: key.id, ...sealed };
  }
  if (!reactLimiter.allow(userId)) throw fail('RATE_LIMITED', 'You’re reacting too fast');
  reactLimiter.hit(userId);

  const where = { messageId_userId: { messageId, userId } };
  let changed = false;
  if (!sent) {
    const removed = await prisma.reaction.deleteMany({ where: { messageId, userId } });
    changed = removed.count > 0;
  } else {
    const current = await prisma.reaction.findUnique({ where });
    if (current?.reactionId === sent.reactionId) {
      // The same reaction again (a retry) changes nothing; anything else under its id is refused.
      if (!sameReaction(current, sent))
        throw fail('CONFLICT', 'This reaction id is already in use', { field: 'id' });
    } else {
      try {
        await prisma.reaction.upsert({
          where,
          create: { messageId, userId, ...sent },
          update: sent,
        });
        changed = true;
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // The reaction id is taken (by another reaction, or by this one, stored a moment ago by a
        // request racing this one): only the second is the same reaction.
        const now = await prisma.reaction.findUnique({ where });
        if (!now || !sameReaction(now, sent))
          throw fail('CONFLICT', 'This reaction id is already in use', { field: 'id' });
      }
    }
  }

  const message = await prisma.message.findUniqueOrThrow({
    where: { id: messageId },
    include: messageInclude,
  });
  if (changed) {
    publishToUsers(await memberIds(conversationId), {
      __typename: 'ReactionChanged',
      conversationId,
      message,
    });
    // Only the reactor's and the author's chat-list line can mention it.
    publishToUsers([userId, target.senderId], {
      __typename: 'ConversationUpdated',
      conversationId,
    });
  }
  return message;
}
