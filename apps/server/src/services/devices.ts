import type { Device } from '@prisma/client';
import { Prisma } from '@prisma/client';
import { prisma } from '../db.js';
import { fail } from '../errors.js';
import { publishToUsers } from '../pubsub.js';
import { RateLimiter } from '../rateLimit.js';
import { closeRelaysOf } from '../relay.js';
import { peersOfUsers } from './peers.js';

/**
 * Device keys (CNSA_PLAN.md phase C1). Every signed-in browser has an ML-DSA-87 key pair; the
 * server keeps only the public half and says which devices belong to whom. It never needs or checks
 * a signature: the browsers sign each transfer's handshake and check each other's signatures
 * against the keys listed here, and each person decides which of a contact's devices to trust. A
 * key registered under someone else's account gains nothing, because the user and device ids are
 * inside everything that's signed.
 */

/** ML-DSA-87 public keys are exactly this long. */
export const DEVICE_KEY_BYTES = 2592;
/** Active devices per account. Sign-out removes a device, so honest lists stay short. */
export const MAX_DEVICES = 20;
/** Closes a removed device's live sockets; the browser reconnects and registers a new key. */
export const DEVICE_REMOVED_CLOSE = 4410;

// 10 registrations per user per hour: each one asks every contact to approve a device.
export const registerLimiter = new RateLimiter(10, 60 * 60 * 1000);

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeKey(raw: unknown): Uint8Array<ArrayBuffer> {
  const text = typeof raw === 'string' ? raw.trim() : '';
  const bytes = BASE64.test(text) ? Buffer.from(text, 'base64') : null;
  // Round-trips exactly, so there's one encoding per key and no ignored characters.
  if (!bytes || bytes.length !== DEVICE_KEY_BYTES || bytes.toString('base64') !== text)
    throw fail('BAD_USER_INPUT', 'That isn’t a device key', { field: 'publicKey' });
  return new Uint8Array(bytes);
}

/**
 * Everyone who should hear about this user's devices: the user, and anyone they share a
 * conversation (a message request included) or a group invite with.
 */
export async function deviceAudience(userId: string): Promise<string[]> {
  const [members, invitedTo, invitedBy] = await Promise.all([
    prisma.conversationMember.findMany({
      where: { conversation: { members: { some: { userId } } } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    // Groups this user is invited to: their members. And people invited to this user's groups.
    prisma.conversationMember.findMany({
      where: { conversation: { invites: { some: { userId, state: 'PENDING' } } } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.groupInvite.findMany({
      where: { state: 'PENDING', conversation: { members: { some: { userId } } } },
      select: { userId: true },
      distinct: ['userId'],
    }),
  ]);
  return [...new Set([userId, ...[...members, ...invitedTo, ...invitedBy].map((r) => r.userId)])];
}

/** Whether `viewerId` may list `userId`'s devices (CNSA_PLAN.md §4). */
async function canSee(viewerId: string, userId: string): Promise<boolean> {
  if (viewerId === userId) return true;
  const shared = await prisma.conversation.findFirst({
    where: {
      OR: [
        { AND: [{ members: { some: { userId: viewerId } } }, { members: { some: { userId } } }] },
        {
          AND: [
            { members: { some: { userId: viewerId } } },
            { invites: { some: { userId, state: 'PENDING' } } },
          ],
        },
        {
          AND: [
            { members: { some: { userId } } },
            { invites: { some: { userId: viewerId, state: 'PENDING' } } },
          ],
        },
      ],
    },
    select: { id: true },
  });
  return shared !== null;
}

const active = (userId: string) =>
  prisma.device.findMany({ where: { userId, removedAt: null }, orderBy: { createdAt: 'asc' } });

export async function registerDevice(userId: string, publicKey: unknown): Promise<Device> {
  const key = decodeKey(publicKey);
  if (!registerLimiter.allow(userId))
    throw fail('RATE_LIMITED', 'Too many new devices. Try again later');
  registerLimiter.hit(userId);
  if ((await prisma.device.count({ where: { userId, removedAt: null } })) >= MAX_DEVICES)
    throw fail('FORBIDDEN', 'You have too many devices. Remove one in Settings first');
  let device: Device;
  try {
    device = await prisma.device.create({ data: { userId, publicKey: key } });
  } catch (err) {
    // A key is only ever registered once, by anyone, even after it's removed.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
      throw fail('CONFLICT', 'That device key is already registered', { field: 'publicKey' });
    throw err;
  }
  publishToUsers(await deviceAudience(userId), { __typename: 'DeviceAdded', device });
  return device;
}

/** Your own devices only. Returns false when there was nothing (active) to remove. */
export async function removeDevice(userId: string, deviceId: string): Promise<boolean> {
  const { count } = await prisma.device.updateMany({
    where: { id: String(deviceId), userId, removedAt: null },
    data: { removedAt: new Date() },
  });
  if (count === 0) return false;
  // Its live connections stop speaking for it straight away.
  for (const peer of peersOfUsers([userId])) {
    if (peer.deviceId !== deviceId) continue;
    closeRelaysOf(peer.peerId);
    try {
      peer.socket.close(DEVICE_REMOVED_CLOSE, 'Device removed');
    } catch {
      /* already closed */
    }
  }
  publishToUsers(await deviceAudience(userId), {
    __typename: 'DeviceRemoved',
    userId,
    deviceId: String(deviceId),
  });
  return true;
}

export const myDevices = (userId: string) => active(userId);

/** Someone's active devices. Empty, not an error, when you can't see them (ids can't be probed). */
export async function devicesOf(viewerId: string, userId: string): Promise<Device[]> {
  return (await canSee(viewerId, String(userId))) ? active(String(userId)) : [];
}

/**
 * For a new live connection: the device, if it's this user's and not removed. Marks it seen.
 */
export async function deviceForConnection(
  deviceId: unknown,
  userId: string,
): Promise<string | null> {
  if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 64) return null;
  const { count } = await prisma.device.updateMany({
    where: { id: deviceId, userId, removedAt: null },
    data: { lastSeenAt: new Date() },
  });
  return count === 1 ? deviceId : null;
}

/** Tests only. */
export function resetDeviceState(): void {
  registerLimiter.clear();
}
