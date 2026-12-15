import type { KeyEnvelope, KeyEpoch } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db.js';
import { decodeBytes as decode } from '../bytes.js';
import { fail, parseInput } from '../errors.js';
import { RateLimiter } from '../rateLimit.js';
import { memberIds, requireMember } from './conversations.js';
import { liveSession, sessionDevice } from './devices.js';

/**
 * Epoch keys (CRYPTO.md §3, message encryption step 3). Each member of a chat sends under one key
 * per chat, shared by all of their trusted devices. One of those devices makes each generation (an
 * *epoch*), seals the key to every recipient device in an *envelope*, and signs an *announcement*
 * listing them. The server keeps all of it and can read none of it: it never has a private key, and
 * never checks a signature. The browsers check everything that matters (apps/web/src/features/
 * messages/epochKeys.ts). The server checks only what it can see:
 *
 * - the creator is the session's own device, stamped here, never named by the request;
 * - the creator's user is a member of the chat, and so is the owner of every recipient device,
 *   each one active and with a KEM key;
 * - the number is the next one for that chat and member (the unique index settles a race between
 *   two of their devices: the loser takes the winner's epoch);
 * - exact sizes: a 4627-byte signature, 1725-byte envelopes, one per listed device, no more;
 * - only members can read an epoch, and each device gets only its own envelope.
 *
 * Envelopes arrive in batches (a request body is at most 64 KiB), and an epoch is *ready* once
 * every listed device has one. Nobody sends under an epoch before that.
 */

export const EPOCH_SIGNATURE_BYTES = 4627;
/** A KEM ciphertext (1665), a nonce (12) and the sealed key (48). */
export const ENVELOPE_BYTES = 1725;
export const MAX_ANNOUNCEMENT_BYTES = 40 * 1024;
export const MAX_EPOCH_RECIPIENTS = 256;
export const ENVELOPES_PER_CALL = 16;

/**
 * How fast a user may make epochs. A new one comes with each change of the devices in a chat, at
 * least weekly, and (when two of their devices trust different devices) on each switch between
 * those two: at most one per message they send in that chat. Two limits, per 10 minutes:
 *
 * - per chat, 60 epochs: one every 10 seconds, for 10 minutes, in one chat. Honest rotation is far
 *   below that; only someone switching devices on nearly every message gets close.
 * - per user, 60 × 256 envelopes (about 26 MB): what an epoch costs to store is its envelopes, so
 *   that's the budget, across all their chats. A chat of two people with a few devices each can
 *   rotate hundreds of times; a full group, 60 times.
 */
export const EPOCHS_PER_CHAT = 60;
export const ENVELOPES_PER_USER = 60 * MAX_EPOCH_RECIPIENTS;
const EPOCH_WINDOW_MS = 10 * 60_000;
export const epochLimiter = new RateLimiter(EPOCHS_PER_CHAT, EPOCH_WINDOW_MS);
export const envelopeLimiter = new RateLimiter(ENVELOPES_PER_USER, EPOCH_WINDOW_MS);

/** Epoch bytes, as base64 of an exact or bounded length. */
const decodeBytes = (raw: unknown, field: string, size: { exact: number } | { max: number }) =>
  decode(raw, field, size, 'That isn’t a valid epoch key');

const numberSchema = z.number().int().min(1).max(0xffffffff);
const idSchema = z.string().min(1).max(64);
const recipientsSchema = z.array(idSchema).min(1).max(MAX_EPOCH_RECIPIENTS);
const envelopesSchema = z
  .array(z.object({ deviceId: idSchema, envelope: z.string() }))
  .min(1)
  .max(ENVELOPES_PER_CALL);

export interface EpochView extends KeyEpoch {
  /** The asking device's own envelope, if it has one. */
  envelope: Uint8Array | null;
  ready: boolean;
}

const view = (epoch: KeyEpoch & { envelopes?: KeyEnvelope[] }): EpochView => {
  const { envelopes, ...rest } = epoch;
  return { ...rest, envelope: envelopes?.[0]?.envelope ?? null, ready: epoch.readyAt !== null };
};

/** The session's own device, which every epoch it makes is stamped with. */
async function requireOwnDevice(userId: string, sessionId: string): Promise<string> {
  const device = await sessionDevice(userId, sessionId);
  if (!device)
    throw fail('FORBIDDEN', 'This browser has no device key yet. Reload the page and try again.');
  return device;
}

const nextNumber = async (conversationId: string, userId: string): Promise<number> => {
  const last = await prisma.keyEpoch.findFirst({
    where: { conversationId, userId },
    orderBy: { number: 'desc' },
    select: { number: true },
  });
  return (last?.number ?? 0) + 1;
};

const notNext = (next: number) =>
  fail('CONFLICT', 'That isn’t the next epoch', { field: 'number', next });

/**
 * A new epoch of the session user's key for a chat, made by this session's device. Its envelopes
 * follow with `addKeyEnvelopes`.
 */
export async function createKeyEpoch(
  userId: string,
  sessionId: string,
  conversationId: string,
  number: unknown,
  announcement: unknown,
  signature: unknown,
  recipientDeviceIds: unknown,
): Promise<EpochView> {
  const creatorDeviceId = await requireOwnDevice(userId, sessionId);
  await requireMember(userId, String(conversationId));
  const n = parseInput(numberSchema, number, 'number');
  const signed = decodeBytes(announcement, 'announcement', { max: MAX_ANNOUNCEMENT_BYTES });
  const sig = decodeBytes(signature, 'signature', { exact: EPOCH_SIGNATURE_BYTES });
  const ids = parseInput(recipientsSchema, recipientDeviceIds, 'recipientDeviceIds');
  if (new Set(ids).size !== ids.length)
    throw fail('BAD_USER_INPUT', 'A device can be a recipient only once', {
      field: 'recipientDeviceIds',
    });
  const chatKey = `${userId}/${conversationId}`;
  if (!epochLimiter.allow(chatKey) || !envelopeLimiter.allow(userId, ids.length))
    throw fail('RATE_LIMITED', 'Too many new keys for now. Try again in a few minutes');

  // Every recipient: an active device, with a KEM key, of someone in this chat.
  const members = await memberIds(conversationId);
  const found = await prisma.device.count({
    where: {
      id: { in: ids },
      userId: { in: members },
      removedAt: null,
      kemPublicKey: { not: null },
      session: liveSession(),
    },
  });
  if (found !== ids.length)
    throw fail('BAD_USER_INPUT', 'A recipient isn’t a device of anyone in this chat', {
      field: 'recipientDeviceIds',
    });

  const next = await nextNumber(conversationId, userId);
  if (n !== next) throw notNext(next);
  let epoch: KeyEpoch;
  try {
    epoch = await prisma.keyEpoch.create({
      data: {
        conversationId,
        userId,
        number: n,
        creatorDeviceId,
        announcement: signed,
        signature: sig,
        recipientDeviceIds: ids,
      },
    });
  } catch (err) {
    // Another of this user's devices (or tabs) took the number first.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
      throw notNext(await nextNumber(conversationId, userId));
    throw err;
  }
  epochLimiter.hit(chatKey);
  envelopeLimiter.hit(userId, ids.length);
  return view(epoch);
}

/**
 * Envelopes for an epoch this session's device made, a batch at a time, each for a device it
 * listed. The same envelope again changes nothing (a batch that was cut short, retried); a different
 * one for a device that has one is refused. The epoch is ready once every listed device has one.
 */
export async function addKeyEnvelopes(
  userId: string,
  sessionId: string,
  epochId: unknown,
  envelopes: unknown,
): Promise<EpochView> {
  const creatorDeviceId = await requireOwnDevice(userId, sessionId);
  const epoch = await prisma.keyEpoch.findFirst({
    where: { id: String(epochId), userId, creatorDeviceId },
  });
  if (!epoch) throw fail('NOT_FOUND', 'That epoch isn’t this device’s');
  await requireMember(userId, epoch.conversationId);
  const list = parseInput(envelopesSchema, envelopes, 'envelopes').map((e) => ({
    deviceId: e.deviceId,
    envelope: decodeBytes(e.envelope, 'envelope', { exact: ENVELOPE_BYTES }),
  }));
  const listed = new Set(epoch.recipientDeviceIds);
  if (new Set(list.map((e) => e.deviceId)).size !== list.length)
    throw fail('BAD_USER_INPUT', 'One envelope per device', { field: 'envelopes' });
  if (!list.every((e) => listed.has(e.deviceId)))
    throw fail('BAD_USER_INPUT', 'That device isn’t a recipient of this epoch', {
      field: 'envelopes',
    });

  await prisma.keyEnvelope.createMany({
    data: list.map((e) => ({ epochId: epoch.id, ...e })),
    skipDuplicates: true,
  });
  // Read back what's stored: a skipped row must be this very envelope, or it was someone else's.
  const stored = await prisma.keyEnvelope.findMany({
    where: { epochId: epoch.id, deviceId: { in: list.map((e) => e.deviceId) } },
  });
  const byDevice = new Map(stored.map((s) => [s.deviceId, s.envelope]));
  if (!list.every((e) => Buffer.from(byDevice.get(e.deviceId) ?? []).equals(e.envelope)))
    throw fail('CONFLICT', 'That device already has another envelope in this epoch', {
      field: 'envelopes',
    });

  const count = await prisma.keyEnvelope.count({ where: { epochId: epoch.id } });
  if (count === listed.size)
    await prisma.keyEpoch.updateMany({
      where: { id: epoch.id, readyAt: null },
      data: { readyAt: new Date() },
    });
  return keyEpochFor(userId, sessionId, epoch.id);
}

/** An epoch with only the asking session's device's envelope (none if it has no device). */
async function keyEpochFor(userId: string, sessionId: string, id: string): Promise<EpochView> {
  const device = (await sessionDevice(userId, sessionId)) ?? '';
  const epoch = await prisma.keyEpoch.findUniqueOrThrow({
    where: { id },
    include: { envelopes: { where: { deviceId: device } } },
  });
  return view(epoch);
}

/** One member's epoch, for anyone in the chat: the announcement, and this device's envelope. */
export async function keyEpoch(
  userId: string,
  sessionId: string,
  conversationId: string,
  ownerId: string,
  number: unknown,
): Promise<EpochView | null> {
  await requireMember(userId, String(conversationId));
  const n = parseInput(numberSchema, number, 'number');
  const epoch = await prisma.keyEpoch.findUnique({
    where: {
      conversationId_userId_number: { conversationId, userId: String(ownerId), number: n },
    },
    select: { id: true },
  });
  return epoch ? keyEpochFor(userId, sessionId, epoch.id) : null;
}

/**
 * The session user's own key for a chat, as a browser needs it to send (message encryption step 7):
 * the latest ready epoch, how many messages are stored under it, the next epoch's number, and who
 * is in the chat now. The browser seals a new epoch to these members' devices, never to a member
 * list it had cached: someone who left or was removed a moment ago is already gone from this one.
 *
 * `devices` lists, per member, the ids of their devices that could be recipients right now (the
 * very rule `createKeyEpoch` checks). Only ids: the browser fetches someone's keys only when their
 * list differs from what it holds, so a send in a steady chat fetches nobody's devices, and a device
 * added or removed is seen on the next send. The server can lie here as it could in `devices`; the
 * browser still seals only to keys it holds and trusts.
 */
export async function myKeyEpoch(
  userId: string,
  sessionId: string,
  conversationId: string,
): Promise<{
  latest: EpochView | null;
  next: number;
  sent: number;
  members: string[];
  devices: { userId: string; deviceIds: string[] }[];
}> {
  await requireMember(userId, String(conversationId));
  const members = await memberIds(conversationId);
  const usable = await prisma.device.findMany({
    where: {
      userId: { in: members },
      removedAt: null,
      kemPublicKey: { not: null },
      session: liveSession(),
    },
    select: { id: true, userId: true },
    orderBy: { id: 'asc' },
  });
  const latest = await prisma.keyEpoch.findFirst({
    where: { conversationId, userId, readyAt: { not: null } },
    orderBy: { number: 'desc' },
    select: { id: true },
  });
  return {
    latest: latest ? await keyEpochFor(userId, sessionId, latest.id) : null,
    sent: latest ? await prisma.message.count({ where: { epochId: latest.id } }) : 0,
    next: await nextNumber(conversationId, userId),
    members,
    devices: members.map((id) => ({
      userId: id,
      deviceIds: usable.filter((d) => d.userId === id).map((d) => d.id),
    })),
  };
}

/** Tests only. */
export function resetEpochState(): void {
  epochLimiter.clear();
  envelopeLimiter.clear();
}
