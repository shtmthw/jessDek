import { REGISTER_DEVICE, REMOVE_DEVICE } from '@/lib/gql';
import { call, DeviceError, toBase64 } from './api';
import { forgetUser, readIdentity, writeIdentity, type StoredIdentity } from './db';

/**
 * This browser's device key (CNSA_PLAN.md phase C1): one ML-DSA-87 key pair per signed-in user per
 * browser profile. Only its 32-byte seed is stored (IndexedDB `jessdek-device`); the public half is
 * registered with the server, which tells the people this user chats with. The key signs this
 * device's side of every photo and video handshake (media/secure.ts).
 *
 * Browsers don't offer ML-DSA in WebCrypto yet, so the seed can't be a non-extractable key: a script
 * injected into the page could read it (and could read the chats anyway).
 *
 * The suite (@/lib/pqc) is loaded only to make a key or to sign, never for the first paint.
 */
export type Identity = StoredIdentity;

const reconnectedFor = new Set<string>();
let active: { userId: string; ready: Promise<Identity | null> } | null = null;
let current: Identity | null = null;
let secretKey: Uint8Array | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Runs `fn` alone across this browser's tabs (where the Web Locks API exists). */
function exclusive<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? (locks.request(name, fn) as Promise<T>) : fn();
}

/** Makes a key pair, registers its public half, and stores the seed. */
async function create(userId: string): Promise<Identity> {
  const { sign } = await import('@/lib/pqc');
  const seed = crypto.getRandomValues(new Uint8Array(sign.lengths.seed));
  const { publicKey } = sign.keygen(seed);
  const { registerDevice } = await call(REGISTER_DEVICE, { publicKey: toBase64(publicKey) });
  const identity = { userId, deviceId: registerDevice.id, seed, publicKey };
  await writeIdentity(identity);
  return identity;
}

/** The stored key, or a new one (one tab at a time, so two first tabs don't make two). */
const loadOrCreate = (userId: string) =>
  exclusive(`jessdek-device:${userId}`, async () => (await readIdentity(userId)) ?? create(userId));

function settle(userId: string, ready: Promise<Identity | null>): Promise<Identity | null> {
  const guarded = ready.then(
    (identity) => {
      if (active?.userId === userId) {
        current = identity;
        secretKey = null;
        emit();
      }
      return identity;
    },
    () => null,
  );
  active = { userId, ready: guarded };
  return guarded;
}

/**
 * After sign-in: this browser's device for `userId`, loaded or made and registered. Safe to call
 * on every render; resolves null if it couldn't be set up (photos and videos then stay off).
 */
export function startDevice(userId: string): Promise<Identity | null> {
  if (active?.userId === userId) return active.ready;
  current = null;
  secretKey = null;
  return settle(userId, loadOrCreate(userId));
}

/** The device, once ready (null before, or when there is none). */
export const getDevice = (): Identity | null => current;

export function onDeviceChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * For the WebSocket's connectionParams: the device id, waiting briefly for a first-time setup. A
 * connection without one still works for chat; it just can't send or receive photos and videos.
 */
export async function deviceIdForConnection(waitMs = 5000): Promise<string | undefined> {
  if (!active) return undefined;
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), waitMs));
  return (await Promise.race([active.ready, timeout]))?.deviceId;
}

/**
 * The server's answer to the WebSocket's connection: `{ device: 'ok' | 'unknown' | 'none' }`.
 * 'unknown' means this key was removed (from Settings on another device, say), so make a new one.
 * Resolves true when the connection should be made again to carry the (new) device id.
 */
export async function onConnectionAck(payload: unknown): Promise<boolean> {
  const status = (payload as { device?: unknown } | null | undefined)?.device;
  const a = active;
  if (!a) return false;
  // Once per device at most, so a server that keeps refusing can't make the socket loop.
  const once = (identity: Identity | null) => {
    if (!identity || reconnectedFor.has(identity.deviceId)) return false;
    reconnectedFor.add(identity.deviceId);
    return true;
  };
  if (status === 'none') return once(await a.ready); // it connected before the device was ready
  if (status !== 'unknown') return false;
  const old = await a.ready;
  if (!old || active !== a) return false;
  const replaced = exclusive(`jessdek-device:${a.userId}`, async () => {
    const stored = await readIdentity(a.userId);
    // Another tab may already have replaced it.
    if (stored && stored.deviceId !== old.deviceId) return stored;
    await forgetUser(a.userId);
    return create(a.userId);
  });
  return once(await settle(a.userId, replaced));
}

/** Signs with this device's key, in the 'media' context (the transfer handshake). */
export async function signMedia(message: Uint8Array): Promise<Uint8Array> {
  const identity = current ?? (await active?.ready) ?? null;
  if (!identity) throw new DeviceError('This device has no key', 'NO_DEVICE');
  const { sign } = await import('@/lib/pqc');
  if (current !== identity || !secretKey) secretKey = sign.keygen(identity.seed).secretKey;
  return sign.sign('media', message, secretKey);
}

/**
 * Sign-out, while the session is still valid: removes this device on the server (its key is then
 * refused everywhere), then forgets it here. Best effort on the server side; the local copy always
 * goes.
 */
export async function retireDevice(): Promise<void> {
  const a = active;
  if (!a) return;
  const identity = await a.ready;
  if (identity) await call(REMOVE_DEVICE, { id: identity.deviceId }).catch(() => undefined);
  await forgetDevice();
}

/** Forgets this user's device and trust decisions on this browser (the sign-out hook). */
export async function forgetDevice(): Promise<void> {
  const a = active;
  active = null;
  current = null;
  secretKey?.fill(0);
  secretKey = null;
  emit();
  if (a) await forgetUser(a.userId);
}
