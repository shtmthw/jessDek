import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  devicesFor,
  fingerprintFor,
  getDevice,
  isStrict,
  onDeviceChange,
  onTrustChange,
  pendingFor,
  type DeviceEntry,
} from '@/features/devices';
import { onSignOut } from '@/lib/sessionHooks';

/*
 * The screens' view of the trust store (CNSA_PLAN.md §5). The store is plain module state with a
 * change event; these hooks turn it into React state. Every change bumps one counter, and lists
 * are worked out again only when it moves.
 */

let trustVersion = 0;
const subscribeTrust = (cb: () => void) =>
  onTrustChange(() => {
    trustVersion += 1;
    cb();
  });
const readTrustVersion = () => trustVersion;

/** Re-renders whenever any trust decision or device list changes. Returns a counter. */
export const useTrustVersion = () =>
  useSyncExternalStore(subscribeTrust, readTrustVersion, readTrustVersion);

export interface PersonDevices {
  userId: string;
  /** Every active device this browser knows of. */
  all: DeviceEntry[];
  /** Waiting for approval (not those whose key changed). */
  pending: DeviceEntry[];
  /** Listed again with a different key: refused for good, never approvable. */
  changed: DeviceEntry[];
}

/** One person's devices, kept up to date. Empty for someone this browser hasn't looked at yet. */
export function useDevices(userId: string | undefined): PersonDevices {
  const version = useTrustVersion();
  return useMemo(
    () => personDevices(userId ?? ''),
    // `version` is the store's change counter: the lists are read from module state, not props.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, version],
  );
}

function personDevices(userId: string): PersonDevices {
  const all = userId ? devicesFor(userId) : [];
  return {
    userId,
    all,
    pending: userId ? pendingFor(userId) : [],
    changed: all.filter((d) => d.keyChanged),
  };
}

/** Whether "Approve every device myself" is on, kept up to date. */
export const useStrict = (): boolean => useSyncExternalStore(onTrustChange, isStrict, () => false);

// ---- "Not now": hidden until the page is reloaded ------------------------------------------

const dismissed = new Set<string>();
const dismissListeners = new Set<() => void>();
let dismissVersion = 0;
const deviceKey = (d: { userId: string; deviceId: string }) => `${d.userId}/${d.deviceId}`;

/** Hides a device's approval banner for this visit. It comes back when the page is reloaded. */
export function dismissDevice(d: { userId: string; deviceId: string }): void {
  dismissed.add(deviceKey(d));
  dismissVersion += 1;
  dismissListeners.forEach((l) => l());
}
const subscribeDismissed = (cb: () => void) => {
  dismissListeners.add(cb);
  return () => dismissListeners.delete(cb);
};
const readDismissVersion = () => dismissVersion;

onSignOut(() => {
  dismissed.clear();
  dismissVersion += 1;
  dismissListeners.forEach((l) => l());
});

export interface DeviceNotices {
  /** Devices whose key changed, in every chat member's list. Always shown. */
  changed: DeviceEntry[];
  /** Devices waiting for approval that haven't been put off, oldest first. */
  waiting: DeviceEntry[];
}

/** What a chat should tell you about the devices of the people in it. */
export function useDeviceNotices(userIds: readonly string[]): DeviceNotices {
  const version = useTrustVersion();
  const dismissals = useSyncExternalStore(
    subscribeDismissed,
    readDismissVersion,
    readDismissVersion,
  );
  const key = userIds.join('\n');
  return useMemo(() => {
    const ids = key ? key.split('\n') : [];
    const people = ids.map(personDevices);
    const byAge = (a: DeviceEntry, b: DeviceEntry) => a.createdAt.localeCompare(b.createdAt);
    return {
      changed: people.flatMap((p) => p.changed).sort(byAge),
      waiting: people
        .flatMap((p) => p.pending)
        .filter((d) => !dismissed.has(deviceKey(d)))
        .sort(byAge),
    };
    // The counters say the store (or the "not now" list) moved; the lists come from module state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version, dismissals]);
}

/** This browser's own device id, or null while it has no key. */
export function useOwnDeviceId(): string | null {
  return useSyncExternalStore(
    onDeviceChange,
    () => getDevice()?.deviceId ?? null,
    () => null,
  );
}

/** The current time, refreshed now and then, so "added 2 min ago" keeps counting. */
export function useNow(everyMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** A device's code (30 digits in groups of 5), or null while it's being worked out. */
export function useFingerprint(userId: string, deviceId: string): string | null {
  const [code, setCode] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setCode(null);
    fingerprintFor(userId, deviceId).then(
      (c) => live && setCode(c),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [userId, deviceId]);
  return code;
}
