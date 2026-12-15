import { PUBLISH_KEM_KEY, REGISTER_DEVICE, REMOVE_DEVICE } from '@/lib/gql';
import { call, DeviceError, toBase64 } from './api';
import { bumpSeq, forgetUser, readIdentity, writeIdentity, type StoredIdentity } from './db';

/**
 * This browser's device keys (CNSA_PLAN.md phase C1): per signed-in user per browser profile, one
 * ML-DSA-87 key pair, which signs this device's side of every photo and video handshake
 * (media/secure.ts), and one MLKEM1024-P384 key pair for others to encrypt to, its public half
 * signed by the ML-DSA-87 key. Only each pair's 32-byte seed is stored (IndexedDB `jessdek-device`);
 * the public halves and the signature are registered with the server, which tells the people this
 * user chats with.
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

type KemKey = Required<Pick<StoredIdentity, 'kemSeed' | 'kemPublicKey' | 'kemSignature'>>;

/** A new KEM key pair from its own random seed, its public half signed by the device's key. */
async function makeKem(
  userId: string,
  publicKey: Uint8Array,
  signingSecretKey: Uint8Array,
): Promise<KemKey> {
  const { kem, signKemKey } = await import('@/lib/pqc');
  const kemSeed = crypto.getRandomValues(new Uint8Array(kem.lengths.seed!));
  const { publicKey: kemPublicKey } = kem.keygen(kemSeed);
  const kemSignature = signKemKey(userId, publicKey, kemPublicKey, signingSecretKey);
  return { kemSeed, kemPublicKey, kemSignature };
}

/** Makes both key pairs, registers their public halves, and stores the seeds. */
async function create(userId: string): Promise<Identity> {
  const { sign } = await import('@/lib/pqc');
  const seed = crypto.getRandomValues(new Uint8Array(sign.lengths.seed));
  const { publicKey, secretKey } = sign.keygen(seed);
  const kemKey = await makeKem(userId, publicKey, secretKey);
  secretKey.fill(0);
  const { registerDevice } = await call(REGISTER_DEVICE, {
    publicKey: toBase64(publicKey),
    kemPublicKey: toBase64(kemKey.kemPublicKey),
    kemSignature: toBase64(kemKey.kemSignature),
  });
  const identity = { userId, deviceId: registerDevice.id, seed, publicKey, ...kemKey };
  await writeIdentity({ ...identity, kemPublished: true });
  return { ...identity, kemPublished: true };
}

/**
 * A device from before KEM keys gets one: made and stored first, then published. The server keeps
 * the first KEM key a device publishes and takes the same one again without complaint, so a
 * publish cut short is simply tried again on the next load. Never fails: without a KEM key the
 * device still signs, and nothing encrypts to it yet.
 */
async function withKem(stored: Identity): Promise<Identity> {
  let identity = stored;
  try {
    if (!identity.kemSeed || !identity.kemPublicKey || !identity.kemSignature) {
      const { sign } = await import('@/lib/pqc');
      const { secretKey } = sign.keygen(identity.seed);
      const kemKey = await makeKem(identity.userId, identity.publicKey, secretKey);
      secretKey.fill(0);
      identity = { ...identity, ...kemKey, kemPublished: false };
      await writeIdentity(identity);
    }
    if (!identity.kemPublished) {
      await call(PUBLISH_KEM_KEY, {
        id: identity.deviceId,
        kemPublicKey: toBase64(identity.kemPublicKey!),
        kemSignature: toBase64(identity.kemSignature!),
      });
      identity = { ...identity, kemPublished: true };
      await writeIdentity(identity);
    }
  } catch (err) {
    console.warn('[jessDek] This device’s KEM key isn’t published yet:', err);
  }
  return identity;
}

/**
 * The stored keys, or new ones (one tab at a time, so two first tabs don't make two, and a device
 * from before KEM keys makes one KEM key, not one per tab).
 */
const loadOrCreate = (userId: string) =>
  exclusive(`jessdek-device:${userId}`, async () => {
    const stored = await readIdentity(userId);
    return stored ? withKem(stored) : create(userId);
  });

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
 * Signs with this device's key, in the 'message' context: chat messages and the epoch keys they're
 * sealed under (CRYPTO.md §3). Every such signed payload starts with its own label field, so a
 * signature over one kind can't pass for another.
 */
export async function signMessage(message: Uint8Array): Promise<Uint8Array> {
  const identity = current ?? (await active?.ready) ?? null;
  if (!identity) throw new DeviceError('This device has no key', 'NO_DEVICE');
  const { sign } = await import('@/lib/pqc');
  if (current !== identity || !secretKey) secretKey = sign.keygen(identity.seed).secretKey;
  return sign.sign('message', message, secretKey);
}

/**
 * The number of the next message this device sends in a chat, from 1 (kept across reloads, and
 * gone with the device at sign-out). It goes into each sealed body, so a receiver can tell when one
 * from this device never arrived. Asked once per message: a retry reuses the sealed bytes.
 */
export async function nextMessageSeq(conversationId: string): Promise<number> {
  const identity = current ?? (await active?.ready) ?? null;
  if (!identity) throw new DeviceError('This device has no key', 'NO_DEVICE');
  return bumpSeq(identity.userId, conversationId);
}

/**
 * Opens a KEM ciphertext sent to this device's KEM key: the shared secret. The KEM seed stays in
 * this module.
 */
export async function kemDecapsulate(cipherText: Uint8Array): Promise<Uint8Array> {
  const identity = current ?? (await active?.ready) ?? null;
  if (!identity?.kemSeed) throw new DeviceError('This device has no KEM key', 'NO_DEVICE');
  const { kem } = await import('@/lib/pqc');
  // From a copy, so wiping the secret below can never wipe the seed, whatever the library shares.
  const { secretKey: kemSecret } = kem.keygen(identity.kemSeed.slice());
  try {
    return kem.decapsulate(cipherText, kemSecret);
  } finally {
    kemSecret.fill(0);
  }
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
