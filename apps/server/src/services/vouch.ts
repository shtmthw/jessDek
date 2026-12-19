import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decodeBytes } from '../bytes.js';
import { prisma } from '../db.js';
import { requireDevice, requireUser, type Context } from '../context.js';
import { fail, parseInput } from '../errors.js';
import { publishToPeer } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { DEVICE_KEY_BYTES } from './devices.js';
import { HISTORY_SIGNATURE_BYTES } from './history.js';
import { getPeer, peersOfUsers, PEER_ID } from './peers.js';

/**
 * A removed device's key, vouched for by one of your own devices (CRYPTO.md §3, "Removed devices
 * on a new device"). A browser you sign in on after another of your browsers was removed never saw
 * that browser's key, so nothing it signed (its messages, the epochs it made) can be checked there.
 * One of *your own* other online devices that trusted it signs a statement: "your device D had this
 * key, and I saw it removed at T". The new device believes it only if one of its own trusted,
 * listed devices signed it. The server holds no trust here: it fans the question out to the
 * asking user's own other tabs and passes the signed answer back, exactly like history (history.ts).
 *
 * Only for a device of the asker's own account that has been removed: a listed device is learned
 * from the list, and other people's devices are never vouched for this way.
 */

export interface PendingVouch {
  id: string;
  deviceId: string;
  requesterUserId: string;
  requesterPeerId: string;
  requesterDeviceId: string;
  /** peerId → userId of the requester's own other online devices that were asked. */
  candidates: Map<string, string>;
  expiresAt: number;
}

export const VOUCH_TTL_MS = 120_000;
export const VOUCH_SIGNATURE_BYTES = HISTORY_SIGNATURE_BYTES;

// A page may hold messages from a few removed devices: far fewer than epochs.
export const vouchRequestLimiter = new RateLimiter(60, 10_000);
export const vouchAnswerLimiter = new RateLimiter(60, 10_000);

const requests = new Map<string, PendingVouch>();

function sweep() {
  const now = Date.now();
  for (const [id, r] of requests) if (r.expiresAt <= now) requests.delete(id);
}
setInterval(sweep, 30_000).unref();

const idSchema = z.string().min(1).max(64);

/**
 * Asks this user's own other online devices to vouch for `deviceId`, one of this user's removed
 * devices. Returns the request id; answers arrive as `DeviceVouchOffered` events.
 */
export async function requestDeviceVouch(ctx: Context, deviceId: string): Promise<string> {
  const userId = requireUser(ctx);
  const { peerId: requesterPeerId, deviceId: requesterDeviceId } = requireDevice(ctx);
  const id = parseInput(idSchema, deviceId, 'deviceId');
  if (!vouchRequestLimiter.allow(userId))
    throw fail('RATE_LIMITED', 'Too many requests. Try again in a moment');
  vouchRequestLimiter.hit(userId);
  // The same answer for a device that isn't yours, doesn't exist or is still listed.
  const removed = await prisma.device.findFirst({
    where: { id, userId, removedAt: { not: null } },
    select: { id: true },
  });
  if (!removed)
    throw fail('BAD_USER_INPUT', 'That isn’t one of your removed devices', { field: 'deviceId' });

  const candidates = peersOfUsers([userId]).filter(
    (p) => p.peerId !== requesterPeerId && p.deviceId !== null && p.deviceId !== id,
  );
  const requestId = randomUUID();
  requests.set(requestId, {
    id: requestId,
    deviceId: id,
    requesterUserId: userId,
    requesterPeerId,
    requesterDeviceId,
    candidates: new Map(candidates.map((p) => [p.peerId, p.userId])),
    expiresAt: Date.now() + VOUCH_TTL_MS,
  });
  for (const c of candidates)
    publishToPeer(c, {
      __typename: 'DeviceVouchRequested',
      toPeerId: c.peerId,
      requestId,
      deviceId: id,
      fromUserId: userId,
      fromPeerId: requesterPeerId,
      fromDeviceId: requesterDeviceId,
    });
  return requestId;
}

const answerSchema = z.object({
  requestId: z.string().uuid(),
  toPeerId: z.string().regex(PEER_ID),
  publicKey: z.string(),
  /** When the answering device learned of the removal, by its own clock (ms), as digits. */
  removedAt: z.string().regex(/^(0|[1-9]\d{0,15})$/),
  signature: z.string(),
});

/**
 * One of the requester's own devices answers with the removed device's key and when it saw it
 * removed, signed by the answering device. The server stamps who answered; the asker verifies it.
 */
export function sendDeviceVouch(ctx: Context, input: unknown): boolean {
  const userId = requireUser(ctx);
  const { peerId: fromPeerId, deviceId: fromDeviceId } = requireDevice(ctx);
  const answer = parseInput(answerSchema, input, 'input');
  if (!vouchAnswerLimiter.allow(userId)) throw fail('RATE_LIMITED', 'Too many answers. Slow down');
  vouchAnswerLimiter.hit(userId);

  const request = requests.get(answer.requestId);
  if (!request || request.expiresAt <= Date.now()) {
    if (request) requests.delete(request.id);
    throw fail('FORBIDDEN', 'This request has ended');
  }
  if (
    request.requesterUserId !== userId ||
    !request.candidates.has(fromPeerId) ||
    answer.toPeerId !== request.requesterPeerId
  )
    throw fail('FORBIDDEN', 'You can’t answer that here');

  decodeBytes(
    answer.publicKey,
    'publicKey',
    { exact: DEVICE_KEY_BYTES },
    'That isn’t a device key',
  );
  decodeBytes(
    answer.signature,
    'signature',
    { exact: VOUCH_SIGNATURE_BYTES },
    'That isn’t a signature',
  );

  const target = getPeer(request.requesterPeerId);
  if (!target) return false;
  publishToPeer(target, {
    __typename: 'DeviceVouchOffered',
    toPeerId: target.peerId,
    requestId: request.id,
    deviceId: request.deviceId,
    publicKey: answer.publicKey,
    removedAt: answer.removedAt,
    signature: answer.signature,
    fromUserId: userId,
    fromPeerId,
    fromDeviceId,
  });
  return true;
}

/** Tests only. */
export function resetVouchState(): void {
  requests.clear();
  vouchRequestLimiter.clear();
  vouchAnswerLimiter.clear();
}
