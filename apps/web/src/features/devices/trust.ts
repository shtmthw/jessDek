import { DEVICES, type Device } from '@/lib/gql';
import { call, fromBase64, toBase64 } from './api';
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
 * - A device's KEM key (MLKEM1024-P384, to encrypt to it) is kept only if its signature checks out
 *   against the ML-DSA-87 key already kept for that device (`checkKemKey`), and handed out
 *   (`kemKeyFor`) only while that device is trusted. One with a bad signature is ignored. A device
 *   signs one KEM key only, so a second, different one that it did sign refuses the device for
 *   good, like a changed signing key.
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
/** userId → the server's recipient-device list (`syncDevices`) last brought in for them. */
const synced = new Map<string, string>();
const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;

const emit = () => listeners.forEach((l) => l());
const sameKey = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** `checkKemKey` from @/lib/pqc, passed in so this file loads the suite only when it needs it. */
export type KemCheck = (
  userId: string,
  signingKey: Uint8Array,
  kemKey: Uint8Array,
  signature: Uint8Array,
) => boolean;

/**
 * Applies a listed device's KEM key to its entry, whose signing key is the one already kept for it.
 * Returns true when the device signed a different KEM key from the one kept (the first time only).
 */
function applyKem(entry: KnownDevice, d: Device, check: KemCheck | undefined): boolean {
  if (!check || !d.kemPublicKey || !d.kemSignature) return false;
  let kemKey: Uint8Array;
  let signature: Uint8Array;
  try {
    kemKey = fromBase64(d.kemPublicKey);
    signature = fromBase64(d.kemSignature);
  } catch {
    return false;
  }
  if (entry.kemPublicKey && sameKey(entry.kemPublicKey, kemKey)) return false;
  // Checked against the signing key kept here, never the one listed beside it.
  if (!check(d.userId, entry.publicKey, kemKey, signature)) return false;
  if (!entry.kemPublicKey) {
    entry.kemPublicKey = kemKey;
    return false;
  }
  // It signed a second, different KEM key: refused for good, and the first one is kept.
  const first = !entry.keyChanged;
  entry.keyChanged = true;
  return first;
}

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks && owner ? (locks.request(`jessdek-trust:${owner}`, fn) as Promise<T>) : fn();
}

/** The first time a device is seen gone, remember when: its signatures from later aren't believed. */
function markRemoved(entry: KnownDevice, now: number) {
  if (!entry.removed) entry.removedAt = now;
  entry.removed = true;
}

/**
 * How far past `removedAt` a removed device's signed time may be and still be believed: the sender's
 * clock may run ahead of this one, and a message sent just before the removal may be stamped a little
 * after it. Generous on purpose: it only stops content made well after the removal.
 */
export const REMOVAL_SLACK_MS = 60 * 60_000;

/**
 * Applies one listed device to what's known of its owner. Returns true when a known id came back
 * with a different key (signing key, or a KEM key it signed).
 */
function applyDevice(
  trust: StoredTrust,
  people: Record<string, KnownDevice>,
  d: Device,
  trustNew: boolean,
  now: number,
  ownDeviceId: string | undefined,
  checkKem: KemCheck | undefined,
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
    const fresh: KnownDevice = {
      publicKey: key,
      state: trustNew || self ? 'trusted' : 'pending',
      firstSeen: now,
      createdAt: d.createdAt,
      removed: false,
      keyChanged: false,
    };
    people[d.id] = fresh;
    applyKem(fresh, d, checkKem);
    return false;
  }
  if (!sameKey(entry.publicKey, key)) {
    const first = !entry.keyChanged;
    entry.keyChanged = true;
    return first;
  }
  // A device known here only from a vouch was removed when it was vouched for: the server listing
  // it again can't bring it back for anything new.
  if (entry.vouchedBy) return false;
  entry.removed = false;
  delete entry.removedAt;
  return applyKem(entry, d, checkKem);
}

/**
 * Applies the server's list of `userId`'s active devices to `trust` (in place). Returns the ids of
 * known devices whose key the server changed. Without `checkKem`, KEM keys are left as they are
 * (`kemCheckFor` says when one is needed). Exported for tests; the rules are at the top.
 */
export function mergeDevices(
  trust: StoredTrust,
  userId: string,
  devices: Device[],
  now = Date.now(),
  ownDeviceId?: string,
  checkKem?: KemCheck,
): string[] {
  // Strict mode: nothing is trusted unseen, not even at first look.
  const firstSight = trust.people[userId] === undefined && !trust.strict;
  const people = trust.people[userId] ?? {};
  const keyChanges: string[] = [];
  const listed = new Set<string>();
  for (const d of devices) {
    if (d.userId !== userId) continue; // a list can't speak for someone else
    listed.add(d.id);
    if (applyDevice(trust, people, d, firstSight, now, ownDeviceId, checkKem))
      keyChanges.push(d.id);
  }
  for (const [id, entry] of Object.entries(people)) if (!listed.has(id)) markRemoved(entry, now);
  trust.people[userId] = people;
  return keyChanges;
}

/** One device announced live (DeviceAdded): pending, unless its owner was never seen here. */
export function addDevice(
  trust: StoredTrust,
  device: Device,
  now = Date.now(),
  ownDeviceId?: string,
  checkKem?: KemCheck,
) {
  const people = trust.people[device.userId];
  if (!people) return false;
  return applyDevice(trust, people, device, false, now, ownDeviceId, checkKem);
}

/**
 * The KEM-key check, if any of `devices` brings a KEM key this browser doesn't hold for it yet.
 * The suite (and ML-DSA verification) loads only then, not on every refresh.
 */
async function kemCheckFor(devices: Device[]): Promise<KemCheck | undefined> {
  const known = (await store().catch(() => null))?.people ?? {};
  const unheld = devices.some((d) => {
    if (!d.kemPublicKey) return false;
    const held = known[d.userId]?.[d.id]?.kemPublicKey;
    return !held || toBase64(held) !== d.kemPublicKey;
  });
  return unheld ? (await import('@/lib/pqc')).checkKemKey : undefined;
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
  synced.clear();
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
    const checkKem = await kemCheckFor(devices);
    let changes: string[] = [];
    await update((t) => {
      changes = mergeDevices(t, userId, devices, Date.now(), getDevice()?.deviceId, checkKem);
    });
    warn(userId, changes);
  })().finally(() => inflight.delete(userId));
  inflight.set(userId, p);
  return p;
}

/** Whether a known device may be used: approved (or trusted at first look), listed, never changed. */
const usable = (entry: KnownDevice | undefined): entry is KnownDevice =>
  entry !== undefined && entry.state === 'trusted' && !entry.removed && !entry.keyChanged;

/**
 * What this browser knows of `userId`'s device `deviceId`. A device it has never heard of makes it
 * fetch that person's list once.
 */
async function lookup(userId: string, deviceId: string): Promise<KnownDevice | undefined> {
  const entry = (await store()).people[userId]?.[deviceId];
  if (entry) return entry;
  // The first miss for a device id always asks the server; later misses wait out the throttle,
  // so made-up ids can't make this browser fetch on every request.
  const id = `${userId}/${deviceId}`;
  const force = !missed.has(id);
  missed.add(id);
  await refresh(userId, { force }).catch(() => undefined);
  return (await store()).people[userId]?.[deviceId];
}

/**
 * The public key to check `userId`'s device `deviceId` against, if this browser trusts it; null
 * refuses the transfer. A device it has never heard of makes it fetch that person's list once.
 */
export async function keyFor(userId: string, deviceId: string): Promise<Uint8Array | null> {
  const own = getDevice();
  if (own && own.userId === userId && own.deviceId === deviceId) return own.publicKey;
  if (!owner) return null;
  const entry = await lookup(userId, deviceId);
  return usable(entry) ? entry.publicKey : null;
}

/**
 * The public key to check a *stored* message from `userId`'s device `deviceId` against (CRYPTO.md §3,
 * message encryption step 6). Unlike `keyFor`, a device that was trusted and has since been removed
 * still answers: a contact who signed out has no listed devices, but what they sent while trusted is
 * still theirs, and without this their whole history would stop verifying. It never answers for a
 * device that is pending, rejected, unknown, or whose key changed, and a removed device is never
 * used for anything new (`keyFor` and `kemKeyFor` still refuse it).
 */
export async function historyKeyFor(userId: string, deviceId: string): Promise<Uint8Array | null> {
  const own = getDevice();
  if (own && own.userId === userId && own.deviceId === deviceId) return own.publicKey;
  if (!owner) return null;
  const entry = await lookup(userId, deviceId);
  return entry && entry.state === 'trusted' && !entry.keyChanged ? entry.publicKey : null;
}

/**
 * When this browser learned that `userId`'s device `deviceId` was removed, if it was: what that
 * device signed for a time later than this (plus `REMOVAL_SLACK_MS`) is refused, epochs and
 * messages alike. A removed device's seed may be in someone else's hands, and `historyKeyFor` keeps
 * its key for its history. Undefined for a listed device, this one, or a record from before
 * removal times were kept. Never fetches.
 */
export async function removedSince(userId: string, deviceId: string): Promise<number | undefined> {
  const own = getDevice();
  if (own && own.userId === userId && own.deviceId === deviceId) return undefined;
  if (!owner) return undefined;
  const entry = (await store()).people[userId]?.[deviceId];
  return entry?.removed ? entry.removedAt : undefined;
}

/**
 * Whether `userId`'s device `deviceId` is waiting for this browser's approval: its messages are
 * held back, and shown as soon as it is approved. False for one that is rejected, unknown or whose
 * key changed (those are never shown).
 */
export async function isPending(userId: string, deviceId: string): Promise<boolean> {
  if (!owner) return false;
  const entry = await lookup(userId, deviceId);
  return entry !== undefined && entry.state === 'pending' && !entry.keyChanged;
}

/**
 * Why `historyKeyFor` has no key for a device: it waits for approval here (`pending`); it is one of
 * this account's own devices that this browser never saw and the server no longer lists
 * (`signed-out`: removed before this browser looked); or anything else (`untrusted`: unknown,
 * rejected, key changed). Only for the words on screen: none of it makes a key trusted.
 */
export type Standing = 'pending' | 'signed-out' | 'untrusted';

export async function standingOf(userId: string, deviceId: string): Promise<Standing> {
  if (!owner) return 'untrusted';
  const entry = await lookup(userId, deviceId);
  if (entry) return entry.state === 'pending' && !entry.keyChanged ? 'pending' : 'untrusted';
  return userId === owner ? 'signed-out' : 'untrusted';
}

/**
 * The founding device of `userId`'s account as `trust` sees it: the oldest device the server lists
 * (by when it was registered), among those this browser trusts, never removed or changed. The one
 * device allowed to hand a removed device's key down to a newer one (`applyVouch`). When it is
 * removed, the next oldest takes over, and only what that one knew can be handed down: losing the
 * device that knew a key loses what it signed (the user's decision, 2026-12-19).
 *
 * Only a device this browser already trusts can be the founder, so the server's dates can at most
 * choose among devices trusted here; they can't make an untrusted one a founder.
 */
export function foundingDevice(trust: StoredTrust, userId: string): string | null {
  let best: [string, KnownDevice] | null = null;
  for (const [id, e] of Object.entries(trust.people[userId] ?? {})) {
    if (!usable(e)) continue;
    if (
      !best ||
      e.createdAt < best[1].createdAt ||
      (e.createdAt === best[1].createdAt && id < best[0])
    )
      best = [id, e];
  }
  return best?.[0] ?? null;
}

/**
 * Applies a vouch (devices/vouch.ts) to `trust`, in place: `voucherId` says this account's device
 * `deviceId`, which this browser never saw, had `publicKey` and was removed at `removedAt`. The
 * caller has checked the voucher's signature against the key kept here. Taken only when all hold:
 *
 * - it is about `trust.owner`'s own account, and `voucherId` is that account's founding device
 *   here (`foundingDevice`): trusted, listed, never changed;
 * - `deviceId` is unknown here (a known device is never overwritten, whatever its state), and no
 *   device here holds `publicKey` already (a key is registered once);
 * - `removedAt` isn't further ahead of this browser's clock than `REMOVAL_SLACK_MS` (and is
 *   kept as now at the latest).
 *
 * The device is then kept as trusted **and removed**: `historyKeyFor` answers for what it signed
 * before `removedAt` (plus `REMOVAL_SLACK_MS`), and nothing new ever goes to or comes from it
 * (`keyFor`, `kemKeyFor` and `kemKeysOf` refuse removed devices). Returns whether it was taken.
 */
export function applyVouch(
  trust: StoredTrust,
  voucherId: string,
  deviceId: string,
  publicKey: Uint8Array,
  removedAt: number,
  now = Date.now(),
): boolean {
  const people = trust.people[trust.owner];
  if (!people || foundingDevice(trust, trust.owner) !== voucherId || voucherId === deviceId)
    return false;
  if (people[deviceId] || Object.values(people).some((e) => sameKey(e.publicKey, publicKey)))
    return false;
  // The founding device's clock may run a little ahead of this one: within the slack, the time is
  // taken as now (never later); further ahead, the vouch isn't believed.
  if (!Number.isSafeInteger(removedAt) || removedAt < 0 || removedAt > now + REMOVAL_SLACK_MS)
    return false;
  people[deviceId] = {
    publicKey,
    state: 'trusted',
    firstSeen: now,
    createdAt: '',
    removed: true,
    removedAt: Math.min(removedAt, now),
    keyChanged: false,
    vouchedBy: voucherId,
  };
  return true;
}

/** `applyVouch`, saved. The founding device is checked again on the latest copy. */
export async function adoptVouched(
  voucherId: string,
  deviceId: string,
  publicKey: Uint8Array,
  removedAt: number,
): Promise<boolean> {
  let taken = false;
  await update((t) => {
    taken = applyVouch(t, voucherId, deviceId, publicKey, removedAt);
  });
  return taken;
}

/**
 * What this browser can vouch for, if it is the founding device of its own account (its own view):
 * a removed device of this account that it trusted, never changed, with a removal time. Null
 * otherwise. Never fetches.
 */
export async function handDown(
  deviceId: string,
): Promise<{ publicKey: Uint8Array; removedAt: number } | null> {
  const own = getDevice();
  if (!owner || !own || own.userId !== owner || deviceId === own.deviceId) return null;
  const trust = await store();
  if (foundingDevice(trust, owner) !== own.deviceId) return null;
  const e = trust.people[owner]?.[deviceId];
  if (!e || e.state !== 'trusted' || e.keyChanged || !e.removed || e.removedAt === undefined)
    return null;
  return { publicKey: e.publicKey, removedAt: e.removedAt };
}

/** Whether `deviceId` is this account's founding device as this browser sees it now. */
export async function isFoundingDevice(deviceId: string): Promise<boolean> {
  if (!owner) return false;
  return foundingDevice(await store(), owner) === deviceId;
}

/**
 * The KEM key to encrypt to `userId`'s device `deviceId`: only one whose signature checked out
 * against the signing key kept for that device, and only while that device is trusted (the same
 * rule as `keyFor`). Null otherwise, or while the device hasn't published one: a trusted device
 * without one makes this browser look at that person's list again (throttled).
 */
export async function kemKeyFor(userId: string, deviceId: string): Promise<Uint8Array | null> {
  const own = getDevice();
  if (own && own.userId === userId && own.deviceId === deviceId) return own.kemPublicKey ?? null;
  if (!owner) return null;
  let entry = await lookup(userId, deviceId);
  if (usable(entry) && !entry.kemPublicKey) {
    await refresh(userId).catch(() => undefined);
    entry = (await store()).people[userId]?.[deviceId];
  }
  return usable(entry) ? (entry.kemPublicKey ?? null) : null;
}

/**
 * Every device of `userId` this browser would encrypt to (chat messages' epoch keys, CRYPTO.md §3):
 * trusted, listed, never changed, and with a KEM key whose signature checked out. This device
 * counts when it's `userId`'s. Looks at their list first (throttled), so the answer is current,
 * unless `fetch: false` (the caller brought it up to date with `syncDevices`).
 */
export async function kemKeysOf(
  userId: string,
  { fetch = true }: { fetch?: boolean } = {},
): Promise<{ deviceId: string; kemPublicKey: Uint8Array }[]> {
  if (!owner) return [];
  if (fetch) await refresh(userId).catch(() => undefined);
  const own = getDevice();
  const out = new Map<string, Uint8Array>();
  for (const [deviceId, entry] of Object.entries((await store()).people[userId] ?? {}))
    if (usable(entry) && entry.kemPublicKey) out.set(deviceId, entry.kemPublicKey);
  // Not until the server has it: it refuses a recipient without one.
  if (own?.userId === userId && own.kemPublicKey && own.kemPublished)
    out.set(own.deviceId, own.kemPublicKey);
  return [...out].map(([deviceId, kemPublicKey]) => ({ deviceId, kemPublicKey }));
}

/**
 * Brings this browser's view of some people's devices up to date before a send, from the server's
 * list of their devices that could be recipients now (ids only, from `myKeyEpoch`). Someone is
 * fetched only when that list names a device this browser doesn't hold a KEM key for, or leaves out
 * one it still counts: a send in a steady chat fetches nobody, and a device added or removed
 * anywhere is seen on the very next send, with no throttle. A list that still differs after a
 * fetch (a KEM key whose signature failed, say) isn't fetched again until it changes.
 */
export async function syncDevices(lists: { userId: string; deviceIds: string[] }[]): Promise<void> {
  if (!owner) return;
  const ownId = getDevice()?.deviceId;
  const people = (await store()).people;
  await Promise.all(
    lists.map(async ({ userId, deviceIds }) => {
      const listed = deviceIds
        .filter((id) => id !== ownId)
        .sort()
        .join(',');
      if (synced.get(userId) === listed) return;
      const known = people[userId];
      const held = Object.entries(known ?? {})
        .filter(([id, e]) => id !== ownId && !e.removed && e.kemPublicKey)
        .map(([id]) => id)
        .sort()
        .join(',');
      if (!known || held !== listed) {
        try {
          await refresh(userId, { force: true });
        } catch {
          return; // not marked synced: the next send asks again
        }
      }
      synced.set(userId, listed);
    }),
  );
}

/** Whether a transfer with that device may go ahead (the same rule as `keyFor`). */
export const isTrusted = async (userId: string, deviceId: string) =>
  (await keyFor(userId, deviceId)) !== null;

/**
 * Live: a device was registered by someone whose devices this browser already knows (DeviceAdded),
 * or one of theirs published its KEM key (DeviceUpdated: the same merge, which can only add a KEM
 * key whose signature checks out).
 */
export async function onDeviceAdded(device: Device): Promise<void> {
  if (!owner) return;
  // Someone not seen yet stays unseen: their first look will trust whatever they have then.
  if (!(await store()).people[device.userId]) return;
  const checkKem = await kemCheckFor([device]);
  let changed = false;
  await update((t) => {
    changed = addDevice(t, device, Date.now(), getDevice()?.deviceId, checkKem);
  });
  if (changed) warn(device.userId, [device.id]);
}
export const onDeviceUpdated = onDeviceAdded;

export async function onDeviceRemoved(userId: string, deviceId: string): Promise<void> {
  if (!owner || !(await store()).people[userId]?.[deviceId]) return;
  await update((t) => {
    const entry = t.people[userId]?.[deviceId];
    if (entry) markRemoved(entry, Date.now());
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
