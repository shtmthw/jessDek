import { onSignOut } from '@/lib/sessionHooks';
import type { HandshakeAuth, Party } from '@/features/media/secure';
import { forgetDevice, getDevice, signMedia, startDevice } from './identity';
import { keyFor, refresh, startTrust, stopTrust } from './trust';

/**
 * Device keys (CNSA_PLAN.md phase C1): this browser's signing key and KEM key (identity.ts), and
 * which of other people's devices it trusts (trust.ts). Photos and videos move only between trusted
 * devices, over a handshake both of them sign (media/secure.ts). A device's KEM key is believed
 * only with its signature from that device's signing key (`kemKeyFor`).
 */
export {
  deviceIdForConnection,
  getDevice,
  kemDecapsulate,
  nextMessageSeq,
  onConnectionAck,
  onDeviceChange,
  retireDevice,
  signMessage,
} from './identity';
export {
  approve,
  devicesFor,
  fingerprintFor,
  historyKeyFor,
  isPending,
  isStrict,
  isTrusted,
  kemKeyFor,
  kemKeysOf,
  syncDevices,
  removedSince,
  REMOVAL_SLACK_MS,
  keyFor,
  onDeviceAdded,
  onDeviceRemoved,
  onDeviceUpdated,
  onTrustChange,
  pendingFor,
  refresh as refreshDevices,
  reject,
  setStrict,
  standingOf,
  verify,
  type DeviceEntry,
  type Standing,
  type TrustState,
} from './trust';

let started: string | null = null;

/** After sign-in, before the live connection opens. Safe to call on every render. */
export function startDevices(userId: string): void {
  startTrust(userId);
  const ready = startDevice(userId);
  if (started === userId) return;
  started = userId;
  // Right after sign-in, not on the first message: the suite and the worker that checks and opens
  // messages load now, so the first chat doesn't wait for them (CRYPTO.md §3, step 6).
  void import('@/features/messages/open').then(
    (m) => m.preload(),
    () => undefined,
  );
  // This browser sees its own account first, now: the devices you have at sign-in are trusted,
  // and one you add later (another browser signing in) is pending here until you approve it.
  void ready.then((device) => (device ? refresh(userId) : undefined)).catch(() => undefined);
}

/** This device as one end of a transfer, or null while it has no key. */
export function ownParty(): Party | null {
  const d = getDevice();
  return d ? { userId: d.userId, deviceId: d.deviceId } : null;
}

/** What the media handshake needs from the device keys, for one transfer. */
export function mediaAuth(
  requestId: string,
  requester: Party,
  holder: Party,
  role: 'requester' | 'holder',
): HandshakeAuth {
  const other = role === 'requester' ? holder : requester;
  return {
    requestId,
    requester,
    holder,
    sign: signMedia,
    peerKey: () => keyFor(other.userId, other.deviceId),
  };
}

// Sign-out: Settings removes the device on the server first (retireDevice); this always forgets it
// here, and the trust decisions with it, even when the session had already expired.
onSignOut(async () => {
  started = null;
  stopTrust();
  await forgetDevice();
});
