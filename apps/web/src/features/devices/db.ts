import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from 'idb';

/**
 * This browser's device keys and trust decisions (IndexedDB `jessdek-device`), per signed-in user.
 * Wiped on sign-out. Falls back to memory when IndexedDB can't be opened: the device then gets a
 * new key on every page load, which works but asks contacts to approve it each time.
 */
export interface StoredIdentity {
  userId: string;
  deviceId: string;
  /** The ML-DSA-87 seed: all that's needed to rebuild the key pair. Never leaves this browser. */
  seed: Uint8Array;
  publicKey: Uint8Array;
  /**
   * The MLKEM1024-P384 seed (32 bytes), its own, not derived from `seed`: it rebuilds the KEM key
   * pair that other devices encrypt to. Never leaves this browser. The `kem*` fields are missing in
   * records from before KEM keys; such a device makes its KEM key on its next load.
   */
  kemSeed?: Uint8Array;
  kemPublicKey?: Uint8Array;
  /** `signKemKey` (@/lib/pqc): this device's ML-DSA-87 signature over its KEM key. */
  kemSignature?: Uint8Array;
  /** The server has the KEM key. False only while a device from before KEM keys publishes it. */
  kemPublished?: boolean;
}

export type TrustState = 'trusted' | 'pending' | 'rejected';

export interface KnownDevice {
  publicKey: Uint8Array;
  /**
   * Its MLKEM1024-P384 public key, kept only once its signature checked out against `publicKey`
   * (`checkKemKey`). Missing until the device publishes one with a valid signature. It never
   * changes: a different validly signed one marks the device `keyChanged`.
   */
  kemPublicKey?: Uint8Array;
  state: TrustState;
  /** When this browser first saw it (ms). */
  firstSeen: number;
  /** When it was registered, as the server says. */
  createdAt: string;
  /** The server stopped listing it (removed, or signed out). */
  removed: boolean;
  /**
   * When this browser learned it was removed (its own clock, ms). Nothing it signed later than
   * that (give or take `REMOVAL_SLACK_MS`) is believed: its seed may be in someone else's hands.
   * Missing while it's listed, and in records from before this existed.
   */
  removedAt?: number;
  /**
   * The server once listed this device id with a different signing key, or with a different KEM
   * key that the device itself signed. Ids are never reused and a device signs one KEM key only,
   * so neither can happen honestly: the device is refused for good, whatever its state.
   */
  keyChanged: boolean;
  /**
   * Someone here compared its code with its owner and they matched (HARDENING.md §4). A device
   * trusted only because it was there at first look isn't verified. Missing in records from
   * before this existed, which reads as not verified.
   */
  verified?: boolean;
  /**
   * This browser never saw the device: the account's founding device vouched for its key after it
   * was removed (trust.ts `applyVouch`). Such a device is always `removed`.
   */
  vouchedBy?: string;
}

/** One signed-in user's view of everyone's devices: userId → deviceId → what's known. */
export interface StoredTrust {
  owner: string;
  people: Record<string, Record<string, KnownDevice>>;
  /**
   * Approve every device myself: first look at a person trusts nothing, so even the devices they
   * have then wait for approval (HARDENING.md §4). Off unless turned on, per signed-in user.
   */
  strict?: boolean;
}

interface DeviceDB extends DBSchema {
  identity: { key: string; value: StoredIdentity };
  trust: { key: string; value: StoredTrust };
}

interface SeqDB extends DBSchema {
  /** How many messages this device has sent in a chat: `key` is `${userId}/${conversationId}`. */
  seq: { key: string; value: { key: string; n: number } };
}

export const DB_NAME = 'jessdek-device';
/** Message counts live apart, so adding them didn't need a version bump of `jessdek-device`. */
export const SEQ_DB_NAME = 'jessdek-device-seq';
const memory = {
  identity: new Map<string, StoredIdentity>(),
  trust: new Map<string, StoredTrust>(),
  seq: new Map<string, number>(),
};

/**
 * Opens one database, or gives null (memory then) when IndexedDB can't be used. While it's open,
 * another tab's version bump or delete closes it here (`blocking`), and the next call opens it
 * again: without that, a tab left open on old code keeps a newer tab's upgrade waiting for good.
 */
function opener<S extends DBSchema>(
  name: string,
  version: number | undefined,
  upgrade: (d: IDBPDatabase<S>, oldVersion: number) => void,
) {
  let p: Promise<IDBPDatabase<S> | null> | null = null;
  return {
    get(): Promise<IDBPDatabase<S> | null> {
      p ??= openDB<S>(name, version, {
        upgrade,
        blocking(_current, _next, event) {
          (event.target as IDBDatabase).close();
          p = null;
        },
        terminated() {
          p = null;
        },
      }).catch(() => null);
      return p;
    },
    async close(): Promise<void> {
      const d = await p;
      d?.close();
      p = null;
    },
  };
}

/**
 * Both are opened at the version they have (created at 1), never bumped: the code deployed before
 * this has no `blocking` handler, so its tabs would never let an upgrade through, and a new tab
 * would wait without its device key until every old one was closed. `jessdek-device` is at 1, or
 * at 2 in browsers that ran unreleased code with a `seq` store there (now unused). A tab on older
 * code keeps working after a newer one bumps a version, as long as its stores are still there. A
 * future bump can rely on `blocking`.
 */
const device = opener<DeviceDB>(DB_NAME, undefined, (d, oldVersion) => {
  if (oldVersion < 1) {
    d.createObjectStore('identity', { keyPath: 'userId' });
    d.createObjectStore('trust', { keyPath: 'owner' });
  }
});
const seqs = opener<SeqDB>(SEQ_DB_NAME, undefined, (d, oldVersion) => {
  if (oldVersion < 1) d.createObjectStore('seq', { keyPath: 'key' });
});
const db = device.get;

export async function readIdentity(userId: string): Promise<StoredIdentity | undefined> {
  const d = await db();
  return d ? d.get('identity', userId) : memory.identity.get(userId);
}

export async function writeIdentity(value: StoredIdentity): Promise<void> {
  const d = await db();
  if (d) await d.put('identity', value);
  else memory.identity.set(value.userId, value);
}

export async function readTrust(owner: string): Promise<StoredTrust | undefined> {
  const d = await db();
  return d ? d.get('trust', owner) : memory.trust.get(owner);
}

export async function writeTrust(value: StoredTrust): Promise<void> {
  const d = await db();
  if (d) await d.put('trust', value);
  else memory.trust.set(value.owner, value);
}

/**
 * Counts one more message sent from this device in a chat, and returns the count (from 1). One
 * transaction, so two tabs of one browser never get the same number.
 */
export async function bumpSeq(userId: string, conversationId: string): Promise<number> {
  const key = `${userId}/${conversationId}`;
  const d = await seqs.get();
  if (!d) {
    const n = (memory.seq.get(key) ?? 0) + 1;
    memory.seq.set(key, n);
    return n;
  }
  const tx = d.transaction('seq', 'readwrite');
  const n = ((await tx.store.get(key))?.n ?? 0) + 1;
  await tx.store.put({ key, n });
  await tx.done;
  return n;
}

/** Sign-out: this user's key, trust decisions and message counts go. */
export async function forgetUser(userId: string): Promise<void> {
  memory.identity.delete(userId);
  memory.trust.delete(userId);
  for (const key of [...memory.seq.keys()])
    if (key.startsWith(`${userId}/`)) memory.seq.delete(key);
  const [d, s] = await Promise.all([db(), seqs.get()]);
  if (d) {
    const tx = d.transaction(['identity', 'trust'], 'readwrite');
    await Promise.all([
      tx.objectStore('identity').delete(userId),
      tx.objectStore('trust').delete(userId),
      tx.done,
    ]);
  }
  if (s) await s.delete('seq', IDBKeyRange.bound(`${userId}/`, `${userId}/\uffff`));
}

/** Tests only. */
export async function resetDeviceDb(): Promise<void> {
  memory.identity.clear();
  memory.trust.clear();
  memory.seq.clear();
  await Promise.all([device.close(), seqs.close()]);
  await Promise.all([
    deleteDB(DB_NAME).catch(() => undefined),
    deleteDB(SEQ_DB_NAME).catch(() => undefined),
  ]);
}
