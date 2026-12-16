import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decodeBytes } from '../bytes.js';
import { requireDevice, requireUser, type Context } from '../context.js';
import { fail, parseInput } from '../errors.js';
import { publishToPeer } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { ENVELOPE_BYTES } from './epochs.js';
import { memberIds, requireMember } from './conversations.js';
import { getPeer, peersOfUsers, PEER_ID } from './peers.js';

/**
 * History on a new device (CRYPTO.md §3, message encryption step 11). A device you sign in on
 * wasn't there when older messages were sent, so no epoch key was ever sealed to it and it reads
 * nothing of the past. One of *your own* other online devices that can open an epoch re-wraps that
 * key for the new device and signs the envelope. The server holds no key and can read none of it:
 * it fans the question out to the asking user's own other tabs and passes the signed answer back.
 * The new device trusts an answer only from one of its own trusted devices, and checks the key
 * against the commitment the epoch's original sender signed when it made the epoch, so a lying
 * helper or the server can't substitute a key.
 *
 * Like the media layer, this is live and in memory (peers.ts; one server instance): a helper must
 * be online. With a single browser and a sign-out there is no other device to answer, so that
 * history stays unreadable, exactly as photos behave today.
 */

export interface PendingHistory {
  id: string;
  conversationId: string;
  ownerId: string;
  epoch: number;
  requesterUserId: string;
  requesterPeerId: string;
  requesterDeviceId: string;
  /** peerId → userId of the requester's own other online devices that were asked. */
  candidates: Map<string, string>;
  expiresAt: number;
}

export const HISTORY_TTL_MS = 120_000;
export const HISTORY_SIGNATURE_BYTES = 4627;

// 240 requests / 10 s per user: one page can open many old epochs at once. The same for answers.
export const historyRequestLimiter = new RateLimiter(240, 10_000);
export const historyAnswerLimiter = new RateLimiter(240, 10_000);

const requests = new Map<string, PendingHistory>();

function sweep() {
  const now = Date.now();
  for (const [id, r] of requests) if (r.expiresAt <= now) requests.delete(id);
}
setInterval(sweep, 30_000).unref();

const epochSchema = z.number().int().min(1).max(0xffffffff);

/**
 * Asks this user's own other online devices for the key of one epoch of one chat member. Returns
 * the request id; the answers arrive later as `HistoryOffered` events.
 */
export async function requestHistory(
  ctx: Context,
  conversationId: string,
  ownerId: string,
  epoch: number,
): Promise<string> {
  const userId = requireUser(ctx);
  const { peerId: requesterPeerId, deviceId: requesterDeviceId } = requireDevice(ctx);
  await requireMember(userId, conversationId);
  const owner = String(ownerId);
  if (!(await memberIds(conversationId)).includes(owner))
    throw fail('BAD_USER_INPUT', 'That isn’t a member of this chat', { field: 'ownerId' });
  const n = parseInput(epochSchema, epoch, 'epoch');
  if (!historyRequestLimiter.allow(userId))
    throw fail('RATE_LIMITED', 'Too many history requests. Try again in a moment');
  historyRequestLimiter.hit(userId);

  // Only this user's own other tabs, and only ones with a device key (they must sign the answer).
  const candidates = peersOfUsers([userId]).filter(
    (p) => p.peerId !== requesterPeerId && p.deviceId !== null,
  );
  const requestId = randomUUID();
  requests.set(requestId, {
    id: requestId,
    conversationId,
    ownerId: owner,
    epoch: n,
    requesterUserId: userId,
    requesterPeerId,
    requesterDeviceId,
    candidates: new Map(candidates.map((p) => [p.peerId, p.userId])),
    expiresAt: Date.now() + HISTORY_TTL_MS,
  });
  for (const c of candidates)
    publishToPeer(c, {
      __typename: 'HistoryRequested',
      toPeerId: c.peerId,
      requestId,
      conversationId,
      ownerId: owner,
      epoch: n,
      fromUserId: userId,
      fromPeerId: requesterPeerId,
      fromDeviceId: requesterDeviceId,
    });
  return requestId;
}

const answerSchema = z.object({
  requestId: z.string().uuid(),
  toPeerId: z.string().regex(PEER_ID),
  envelope: z.string(),
  signature: z.string(),
});

/**
 * One of the requester's own devices answers with the epoch key re-wrapped for the asking device,
 * signed by the answering device. The server stamps who answered; the asking device verifies it.
 */
export function sendHistory(ctx: Context, input: unknown): boolean {
  const userId = requireUser(ctx);
  const { peerId: fromPeerId, deviceId: fromDeviceId } = requireDevice(ctx);
  const answer = parseInput(answerSchema, input, 'input');
  if (!historyAnswerLimiter.allow(userId))
    throw fail('RATE_LIMITED', 'Too many answers. Slow down');
  historyAnswerLimiter.hit(userId);

  const request = requests.get(answer.requestId);
  if (!request || request.expiresAt <= Date.now()) {
    if (request) requests.delete(request.id);
    throw fail('FORBIDDEN', 'This history request has ended');
  }
  if (
    request.requesterUserId !== userId ||
    !request.candidates.has(fromPeerId) ||
    answer.toPeerId !== request.requesterPeerId
  )
    throw fail('FORBIDDEN', 'You can’t answer that here');

  // Exact shapes only, like an epoch envelope and its signature.
  decodeBytes(answer.envelope, 'envelope', { exact: ENVELOPE_BYTES }, 'That isn’t a history envelope');
  decodeBytes(
    answer.signature,
    'signature',
    { exact: HISTORY_SIGNATURE_BYTES },
    'That isn’t a history signature',
  );

  const target = getPeer(request.requesterPeerId);
  if (!target) return false;
  publishToPeer(target, {
    __typename: 'HistoryOffered',
    toPeerId: target.peerId,
    requestId: request.id,
    conversationId: request.conversationId,
    ownerId: request.ownerId,
    epoch: request.epoch,
    envelope: answer.envelope,
    signature: answer.signature,
    fromUserId: userId,
    fromPeerId,
    fromDeviceId,
  });
  return true;
}

/** Tests only. */
export function resetHistoryState(): void {
  requests.clear();
  historyRequestLimiter.clear();
  historyAnswerLimiter.clear();
}
