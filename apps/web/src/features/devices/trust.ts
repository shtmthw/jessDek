import { DEVICES, type Device } from '@/lib/gql';
import { call, fromBase64 } from './api';
import { readTrust, writeTrust, type KnownDevice, type StoredTrust, type TrustState } from './db';
import { getDevice } from './identity';

/**
 * Which of other people's devices this browser trusts (CNSA_PLAN.md §4), per signed-in user, in
 * IndexedDB, wiped on sign-out. Photos and videos only go to and come from trusted devices: the
 * transfer handshake is signed by both devices, and checked against the keys kept here.
 *
 * - The first time this browser sees a person, their devices at that moment become trusted (there
 *   is nothing to compare against yet; comparing fingerprints is how to check them). Unless this
 *   user turned on strict mode (`setStrict`): then those wait for approval too.
 * - A device whose code was compared and matched is `verified` (`verify`); one trusted only
 *   because it was there at first look isn't.
 * - A device that appears after that is pending until someone approves it here.
 * - A known device id that comes back with a different key is refused for good, whatever its state:
 *   ids are never reused, so that can't happen honestly. Its old key is kept, never the new one.
 * - Your own other devices follow the same rules. This device is always trusted.
 *
 * C2 builds the screens on `devicesFor`, `pendingFor`, `approve`, `reject`, `fingerprintFor` and
 * `onTrustChange`.
 */
export type { KnownDevice, TrustState } from './db';

export interface DeviceEntry extends KnownDevice {
  userId: string;
  deviceId: string;
}

/** How often one person's list may be fetched again when a lookup misses. */
export const REFRESH_MIN_MS = 10_000;

let owner: string | null = null;
let data: StoredTrust | null = null;
let loading: Promise<StoredTrust> | null = null;
let fetchDevices: (userId: string) => Promise<Device[]> = async (userId) =>
  (await call(DEVICES, { userId })).devices;
const inflight = new Map<string, Promise<void>>();
const fetchedAt = new Map<string, number>();
const missed = new Set<string>();
const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;

const emit = () => listeners.forEach((l) => l());
const sameKey = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks && owner ? (locks.request(`jessdek-trust:${owner}`, fn) as Promise<T>) : fn();
}

/**
 * Applies one listed device to what's known of its owner. Returns true when a known id came back
 * with a different key.
 */
function applyDevice(
  trust: StoredTrust,
  people: Record<string, KnownDevice>,
  d: Device,
  trustNew: boolean,
  now: number,
  ownDeviceId: string | undefined,
): boolean {
  let key: Uint8Array;
  try {
    key = fromBase64(d.publicKey);
  } catch {
    return false;
  }
  const entry = people[d.id];
  if (!entry) {
    const self = d.userId === trust.owner && d.id === ownDeviceId;
    people[d.id] = {
      publicKey: key,
      state: trustNew || self ? 'trusted' : 'pending',
      firstSeen: now,
      createdAt: d.createdAt,
      removed: false,
      keyChanged: false,
    };
    return false;
  }
  if (!sameKey(entry.publicKey, key)) {
    const first = !entry.keyChanged;
    entry.keyChanged = true;
    return first;
  }
  entry.removed = false;
  return false;
}

/**
 * Applies the server's list of `userId`'s active devices to `trust` (in place). Returns the ids of
 * known devices whose key the server changed. Exported for tests; the rules are at the top.
 */
export function mergeDevices(
  trust: StoredTrust,
  userId: string,
  devices: Device[],
  now = Date.now(),
  ownDeviceId?: string,
): string[] {
  // Strict mode: nothing is trusted unseen, not even at first look.
  const firstSight = trust.people[userId] === undefined && !trust.strict;
  const people = trust.people[userId] ?? {};
  const keyChanges: string[] = [];
  const listed = new Set<string>();
  for (const d of devices) {
    if (d.userId !== userId) continue; // a list can't speak for someone else
    listed.add(d.id);
    if (applyDevice(trust, people, d, firstSight, now, ownDeviceId)) keyChanges.push(d.id);
  }
  for (const [id, entry] of Object.entries(people)) if (!listed.has(id)) entry.removed = true;
  trust.people[userId] = people;
  return keyChanges;
}

/** One device announced live (DeviceAdded): pending, unless its owner was never seen here. */
export function addDevice(
  trust: StoredTrust,
  device: Device,
  now = Date.now(),
  ownDeviceId?: string,
) {
  const people = trust.people[device.userId];
  if (!people) return false;
  return applyDevice(trust, people, device, false, now, ownDeviceId);
}

function warn(userId: string, ids: string[]) {
  for (const id of ids)
    console.warn(
      `[jessDek] The server listed ${userId}'s device ${id} with a different key. It is refused.`,
    );
}

/** Reads the latest copy, applies `fn`, and saves it (one tab at a time). */
async function update(fn: (trust: StoredTrust) => void): Promise<void> {
  const me = owner;
  if (!me) return;
  await exclusive(async () => {
    const fresh = (await readTrust(me)) ?? (await store());
    if (owner !== me) return;
    fn(fresh);
    data = fresh;
    await writeTrust(fresh);
  });
  if (owner !== me) return;
  channel?.postMessage({ owner: me });
  emit();
}

function store(): Promise<StoredTrust> {
  if (data) return Promise.resolve(data);
  if (!owner) return Promise.reject(new Error('Not signed in'));
  const me = owner;
  loading ??= readTrust(me).then((stored) => {
    const value = stored ?? { owner: me, people: {} };
    if (owner === me) data = value;
    return value;
  });
  return loading;
}

/** After sign-in: this user's trust decisions. Safe to call on every render. */
export function startTrust(userId: string): void {
  if (owner === userId) return;
  stopTrust();
  owner = userId;
  void store();
  if (typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel('jessdek-trust');
    // Another tab changed something: read it again.
    channel.onmessage = (e: MessageEvent<{ owner?: string }>) => {
      if (e.data?.owner !== owner) return;
      data = null;
      loading = null;
      void store().then(emit);
    };
  }
}

/** Sign-out (the stored copy is deleted with the device key). */
export function stopTrust(): void {
  owner = null;
  data = null;
  loading = null;
  inflight.clear();
  fetchedAt.clear();
  missed.clear();
  channel?.close();
  channel = null;
  emit();
}

/** Fetches someone's active devices and applies them. Several calls at once share one fetch. */
export function refresh(userId: string, { force = false } = {}): Promise<void> {
  const running = inflight.get(userId);
  if (running) return running;
  if (!force && Date.now() - (fetchedAt.get(userId) ?? 0) < REFRESH_MIN_MS)
    return Promise.resolve();
  const p = (async () => {
    const devices = await fetchDevices(userId);
    fetchedAt.set(userId, Date.now());
    let changes: string[] = [];
    await update((t) => {
      changes = mergeDevices(t, userId, devices, Date.now(), getDevice()?.deviceId);
    });
    warn(userId, changes);
  })().finally(() => inflight.delete(userId));
  inflight.set(userId, p);
  return p;
}

/**
 * The public key to check `userId`'s device `deviceId` against, if this browser trusts it; null
 * refuses the transfer. A device it has never heard of makes it fetch that person's list once.
 */
export async function keyFor(userId: string, deviceId: string): Promise<Uint8Array | null> {
  const own = getDevice();
  if (own && own.userId === userId && own.deviceId === deviceId) return own.publicKey;
  if (!owner) return null;
  let entry = (await store()).people[userId]?.[deviceId];
  if (!entry) {
    // The first miss for a device id always asks the server; later misses wait out the throttle,
    // so made-up ids can't make this browser fetch on every request.
    const id = `${userId}/${deviceId}`;
    const force = !missed.has(id);
    missed.add(id);
    await refresh(userId, { force }).catch(() => undefined);
    entry = (await store()).people[userId]?.[deviceId];
  }
  return entry && entry.state === 'trusted' && !entry.removed && !entry.keyChanged
    ? entry.publicKey
    : null;
}

/** Whether a transfer with that device may go ahead (the same rule as `keyFor`). */
export const isTrusted = async (userId: string, deviceId: string) =>
  (await keyFor(userId, deviceId)) !== null;

/** Live: a device was registered by someone whose devices this browser already knows. */
export async function onDeviceAdded(device: Device): Promise<void> {
  if (!owner) return;
  // Someone not seen yet stays unseen: their first look will trust whatever they have then.
  if (!(await store()).people[device.userId]) return;
  let changed = false;
  await update((t) => {
    changed = addDevice(t, device, Date.now(), getDevice()?.deviceId);
  });
  if (changed) warn(device.userId, [device.id]);
}

export async function onDeviceRemoved(userId: string, deviceId: string): Promise<void> {
  if (!owner || !(await store()).people[userId]?.[deviceId]) return;
  await update((t) => {
    const entry = t.people[userId]?.[deviceId];
    if (entry) entry.removed = true;
  });
}

async function decide(
  userId: string,
  deviceId: string,
  state: TrustState,
  verified?: boolean,
): Promise<boolean> {
  let ok = false;
  await update((t) => {
    const entry = t.people[userId]?.[deviceId];
    // A device whose key changed can't be approved: there's no honest way to get there.
    if (!entry || (state === 'trusted' && entry.keyChanged)) return;
    entry.state = state;
    if (state !== 'trusted') entry.verified = false;
    else if (verified) entry.verified = true;
    ok = true;
  });
  return ok;
}

/** Trust this device: photos and videos go to and come from it. False if it can't be approved. */
export const approve = (userId: string, deviceId: string) => decide(userId, deviceId, 'trusted');
/**
 * Its code was compared with its owner's and they matched: trusted and marked verified. False if
 * it can't be approved (its key changed).
 */
export const verify = (userId: string, deviceId: string) =>
  decide(userId, deviceId, 'trusted', true);
/** Never trust this device (until approved after all). */
export const reject = (userId: string, deviceId: string) => decide(userId, deviceId, 'rejected');

/** Whether this user turned on strict mode (approve every device myself). */
export const isStrict = (): boolean => data?.strict === true;

/**
 * Strict mode on or off. It changes only what happens at the first look at someone from now on:
 * devices already trusted stay trusted.
 */
export async function setStrict(on: boolean): Promise<void> {
  await update((t) => {
    t.strict = on;
  });
}

/** Someone's active devices as this browser knows them, oldest first. */
export function devicesFor(userId: string): DeviceEntry[] {
  const people = data?.people[userId] ?? {};
  return Object.entries(people)
    .filter(([, e]) => !e.removed)
    .map(([deviceId, e]) => ({ ...e, userId, deviceId }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Devices waiting for approval (not those whose key changed: those are refused outright). */
export const pendingFor = (userId: string): DeviceEntry[] =>
  devicesFor(userId).filter((d) => d.state === 'pending' && !d.keyChanged);

/** A device's 30-digit fingerprint (`fingerprint` in @/lib/pqc), to compare with its owner. */
export async function fingerprintFor(userId: string, deviceId: string): Promise<string | null> {
  const own = getDevice();
  const key =
    own && own.userId === userId && own.deviceId === deviceId
      ? own.publicKey
      : (await store().catch(() => null))?.people[userId]?.[deviceId]?.publicKey;
  if (!key) return null;
  const { fingerprint } = await import('@/lib/pqc');
  return fingerprint(userId, deviceId, key);
}

export function onTrustChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Tests only. */
export function setDeviceFetcher(fn: typeof fetchDevices): void {
  fetchDevices = fn;
}
