import { wsRequest } from '@/features/media/wsRequest';
import {
  REQUEST_DEVICE_VOUCH,
  SEND_DEVICE_VOUCH,
  type DeviceVouchOfferedEvent,
  type DeviceVouchRequestedEvent,
} from '@/lib/gql';
import { onSignOut } from '@/lib/sessionHooks';
import { fromBase64, toBase64 } from './api';
import { getDevice, signMessage } from './identity';
import { adoptVouched, handDown, keyFor, standingOf } from './trust';

/**
 * A removed device's key, handed down by the account's founding device (CRYPTO.md §3, "Removed
 * devices on a new device").
 *
 * A browser you sign in on after another of your browsers was removed never saw that browser's
 * key, so nothing it signed (its messages, the epochs it made, which your other devices may have
 * sent under) can be checked there. Your founding device (`foundingDevice`: the oldest one still
 * signed in that this browser trusts) still holds that key, and hands it down: it signs a
 * *vouch*, "this account's device D had key K, and I saw it removed at T", for this one device.
 *
 * The new browser takes a vouch only when the device that signed it is, by its own trust store,
 * trusted, listed and the account's founding device, the signature checks out against the key it
 * keeps for that device (never one sent beside it), and the device vouched for is one it never
 * saw. It then keeps that key as trusted **and removed** (`applyVouch`): good for what was signed
 * before T (plus `REMOVAL_SLACK_MS`), never for anything new. The server only routes the question
 * and the answer between your own tabs (`apps/server/src/services/vouch.ts`); it can't make a key
 * trusted, and the founding device has to be online, as for history (step 11).
 */

/** How long a new device waits for its founding device to answer. */
export const VOUCH_WAIT_MS = 4000;
/** After no answer, how long before the same device is asked about again. */
export const VOUCH_RETRY_MS = 60_000;

const VOUCH_LABEL = 'jessdek/v1/device-vouch';
const KEY_BYTES = 2592;
const SIGNATURE_BYTES = 4627;
const TIME = /^(0|[1-9]\d{0,15})$/;

/** The bytes a founding device signs (in the 'message' context, under its own label). */
export async function vouchStatement(v: {
  userId: string;
  deviceId: string;
  publicKey: Uint8Array;
  removedAt: number;
  voucherDeviceId: string;
  requesterDeviceId: string;
}): Promise<Uint8Array> {
  const { encodeFields } = await import('@/lib/pqc');
  return encodeFields(
    VOUCH_LABEL,
    v.userId,
    v.deviceId,
    v.publicKey,
    String(v.removedAt),
    v.voucherDeviceId,
    v.requesterDeviceId,
  );
}

interface Waiting {
  deviceId: string;
  resolve: (key: Uint8Array | null) => void;
  timer: ReturnType<typeof setTimeout>;
}
/** requestId → the question it answers. */
const waiting = new Map<string, Waiting>();
/** `${userId}/${deviceId}` → the one question asked about it (several messages share it). */
const asked = new Map<string, Promise<Uint8Array | null>>();
const timers = new Set<ReturnType<typeof setTimeout>>();

onSignOut(() => {
  for (const w of waiting.values()) {
    clearTimeout(w.timer);
    w.resolve(null);
  }
  waiting.clear();
  asked.clear();
  timers.forEach(clearTimeout);
  timers.clear();
});

/**
 * The key of this account's device `deviceId`, handed down by the founding device, if this
 * browser never saw that device and the founding device answers in time. Null otherwise: for
 * someone else's device, a device known here (trusted, pending or refused), or no answer. Once
 * taken, the key is in the trust store, and `historyKeyFor` answers for it from then on.
 */
export function vouchedKeyFor(userId: string, deviceId: string): Promise<Uint8Array | null> {
  const own = getDevice();
  if (!own || own.userId !== userId || own.deviceId === deviceId) return Promise.resolve(null);
  const id = `${userId}/${deviceId}`;
  const known = asked.get(id);
  if (known) return known;
  const p = ask(userId, deviceId).then((key) => {
    if (!key) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (asked.get(id) === p) asked.delete(id);
      }, VOUCH_RETRY_MS);
      timers.add(timer);
    }
    return key;
  });
  asked.set(id, p);
  return p;
}

async function ask(userId: string, deviceId: string): Promise<Uint8Array | null> {
  // Only a device this browser never saw and the server no longer lists.
  if ((await standingOf(userId, deviceId)) !== 'signed-out') return null;
  let requestId: string;
  try {
    ({ requestDeviceVouch: requestId } = await wsRequest(REQUEST_DEVICE_VOUCH, { deviceId }));
  } catch {
    return null; // no live connection, or the server refused: the message reads as signed out
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waiting.delete(requestId);
      resolve(null);
    }, VOUCH_WAIT_MS);
    waiting.set(requestId, { deviceId, resolve, timer });
  });
}

const decode = (b64: string, length: number): Uint8Array | null => {
  try {
    const bytes = fromBase64(b64);
    return bytes.length === length ? bytes : null;
  } catch {
    return null;
  }
};

/**
 * A `DeviceVouchOffered` event: an answer to a question of ours. Taken only if it checks out (the
 * top of this file); a bad answer is ignored, and the question stays open until it times out.
 */
export async function onDeviceVouchOffered(event: DeviceVouchOfferedEvent): Promise<void> {
  const w = waiting.get(event.requestId);
  if (!w) return;
  const own = getDevice();
  if (
    !own ||
    event.fromUserId !== own.userId ||
    event.deviceId !== w.deviceId ||
    event.fromDeviceId === own.deviceId ||
    event.fromDeviceId === w.deviceId
  )
    return;
  // The answering device's key as this browser keeps it: trusted, listed, never changed.
  const voucherKey = await keyFor(own.userId, event.fromDeviceId);
  const publicKey = decode(event.publicKey, KEY_BYTES);
  const signature = decode(event.signature, SIGNATURE_BYTES);
  if (!voucherKey || !publicKey || !signature || !TIME.test(event.removedAt)) return;
  const removedAt = Number(event.removedAt);
  const statement = await vouchStatement({
    userId: own.userId,
    deviceId: w.deviceId,
    publicKey,
    removedAt,
    voucherDeviceId: event.fromDeviceId,
    requesterDeviceId: own.deviceId,
  });
  const { sign } = await import('@/lib/pqc');
  if (!sign.verify('message', signature, statement, voucherKey)) return;
  // Only the founding device, and only for a device unknown here: checked on the saved copy.
  if (!(await adoptVouched(event.fromDeviceId, w.deviceId, publicKey, removedAt))) return;
  if (waiting.get(event.requestId) !== w) return;
  clearTimeout(w.timer);
  waiting.delete(event.requestId);
  w.resolve(publicKey);
}

/**
 * A `DeviceVouchRequested` event: one of our own other devices asks about a removed device it
 * never saw. Answered only by the founding device, only to one of our own trusted devices, and
 * only for a removed device this browser trusted (`handDown`).
 */
export async function onDeviceVouchRequested(event: DeviceVouchRequestedEvent): Promise<void> {
  const own = getDevice();
  if (
    !own ||
    event.fromUserId !== own.userId ||
    event.fromDeviceId === own.deviceId ||
    event.deviceId === own.deviceId ||
    event.deviceId === event.fromDeviceId
  )
    return;
  if (!(await keyFor(own.userId, event.fromDeviceId))) return; // not one we trust (yet)
  const held = await handDown(event.deviceId);
  if (!held) return;
  const signature = await signMessage(
    await vouchStatement({
      userId: own.userId,
      deviceId: event.deviceId,
      publicKey: held.publicKey,
      removedAt: held.removedAt,
      voucherDeviceId: own.deviceId,
      requesterDeviceId: event.fromDeviceId,
    }),
  );
  await wsRequest(SEND_DEVICE_VOUCH, {
    input: {
      requestId: event.requestId,
      toPeerId: event.fromPeerId,
      publicKey: toBase64(held.publicKey),
      removedAt: String(held.removedAt),
      signature: toBase64(signature),
    },
  }).catch(() => undefined);
}
