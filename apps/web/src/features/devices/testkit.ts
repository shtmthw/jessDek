import { act } from '@testing-library/react';
import { vi } from 'vitest';
import type { DeviceEntry } from './trust';

/**
 * A stand-in for `@/features/devices` in component tests:
 *
 *   vi.mock('@/features/devices', async () => await import('./testkit'));
 *
 * It holds a list of devices, answers the same calls the real trust store does (with the same
 * rules for approve and reject), and tells subscribers when anything changes. `fake` is how a test
 * sets the scene and looks at what the screens asked for.
 */
const trustListeners = new Set<() => void>();
const deviceListeners = new Set<() => void>();
let devices: DeviceEntry[] = [];
let own: { userId: string; deviceId: string } | null = { userId: 'me', deviceId: 'mine' };
let strict = false;

// In act(), so a change made from outside a test's own calls doesn't warn about unwrapped updates.
const emitTrust = () => act(() => trustListeners.forEach((l) => l()));

/** A device as the trust store holds it. */
export function entry(over: Partial<DeviceEntry> & Pick<DeviceEntry, 'userId' | 'deviceId'>) {
  return {
    publicKey: new Uint8Array(2592).fill(1),
    state: 'trusted',
    firstSeen: 0,
    createdAt: '2026-12-05T10:00:00.000Z',
    removed: false,
    keyChanged: false,
    ...over,
  } satisfies DeviceEntry as DeviceEntry;
}

export const fake = {
  reset() {
    devices = [];
    own = { userId: 'me', deviceId: 'mine' };
    strict = false;
    approve.mockClear();
    verify.mockClear();
    reject.mockClear();
    setStrict.mockClear();
    refreshDevices.mockClear();
  },
  set(next: DeviceEntry[]) {
    devices = next;
    emitTrust();
  },
  add(d: DeviceEntry) {
    fake.set([...devices, d]);
  },
  /** Another tab, or a refresh, changed a device. */
  patch(userId: string, deviceId: string, over: Partial<DeviceEntry>) {
    fake.set(
      devices.map((d) => (d.userId === userId && d.deviceId === deviceId ? { ...d, ...over } : d)),
    );
  },
  setOwn(next: { userId: string; deviceId: string } | null) {
    own = next;
    act(() => deviceListeners.forEach((l) => l()));
  },
  get devices() {
    return devices;
  },
};

/** A made-up but stable code for a device: six groups of five digits. */
export const codeOf = (userId: string, deviceId: string): string => {
  let h = 7;
  for (const c of `${userId}/${deviceId}`) h = (h * 31 + c.charCodeAt(0)) % 99_991;
  return Array.from({ length: 6 }, (_, i) =>
    String((h * (i + 3) * 1013) % 100_000).padStart(5, '0'),
  ).join(' ');
};

const byAge = (a: DeviceEntry, b: DeviceEntry) => a.createdAt.localeCompare(b.createdAt);

export const devicesFor = (userId: string): DeviceEntry[] =>
  devices.filter((d) => d.userId === userId && !d.removed).sort(byAge);
export const pendingFor = (userId: string): DeviceEntry[] =>
  devicesFor(userId).filter((d) => d.state === 'pending' && !d.keyChanged);

function decide(
  userId: string,
  deviceId: string,
  state: DeviceEntry['state'],
  verified?: boolean,
): boolean {
  const d = devices.find((x) => x.userId === userId && x.deviceId === deviceId);
  if (!d || (state === 'trusted' && d.keyChanged)) return false;
  fake.patch(userId, deviceId, {
    state,
    verified: state !== 'trusted' ? false : verified ? true : d.verified,
  });
  return true;
}
export const approve = vi.fn(async (userId: string, deviceId: string) =>
  decide(userId, deviceId, 'trusted'),
);
export const verify = vi.fn(async (userId: string, deviceId: string) =>
  decide(userId, deviceId, 'trusted', true),
);
export const isStrict = () => strict;
export const setStrict = vi.fn(async (on: boolean) => {
  strict = on;
  emitTrust();
});
export const reject = vi.fn(async (userId: string, deviceId: string) =>
  decide(userId, deviceId, 'rejected'),
);
export const refreshDevices = vi.fn(async (_userId: string, _opts?: { force?: boolean }) => {});
export const fingerprintFor = async (userId: string, deviceId: string) =>
  devices.some((d) => d.userId === userId && d.deviceId === deviceId) ||
  (own?.userId === userId && own.deviceId === deviceId)
    ? codeOf(userId, deviceId)
    : null;

export const onTrustChange = (fn: () => void) => {
  trustListeners.add(fn);
  return () => trustListeners.delete(fn);
};
export const onDeviceChange = (fn: () => void) => {
  deviceListeners.add(fn);
  return () => deviceListeners.delete(fn);
};
export const getDevice = () =>
  own ? { ...own, seed: new Uint8Array(32), publicKey: new Uint8Array(2592) } : null;
