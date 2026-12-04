import {
  deleteDB,
  openDB,
  type DBSchema,
  type IDBPDatabase,
  type IDBPTransaction,
  type StoreNames,
} from 'idb';
import { useSyncExternalStore } from 'react';
import { toast } from 'sonner';

/**
 * Photos and videos kept on this device, by digest (lib/digest.ts), each tagged with the conversations it belongs
 * to. A device only ever serves a file into a conversation it is tagged with (MEDIA_PLAN.md S6).
 *
 * Backed by IndexedDB (one per browser profile, wiped on sign-out), with an in-memory index for
 * synchronous rendering checks, memory "holds" for sends in flight, and one object URL per file.
 * Falls back to memory only when IndexedDB isn't available (media then lasts for the tab session).
 */
export interface MediaRecord {
  digest: string;
  blob: Blob;
  mime: string;
  size: number;
  conversationIds: string[];
  origin: 'sent' | 'received';
  savedAt: number;
  /** A video's poster frame (not counted as a photo in usage). */
  poster?: boolean;
}

interface MediaDB extends DBSchema {
  files: { key: string; value: MediaRecord; indexes: { byConversation: string } };
}

const DB_NAME = 'realtime-media';
/**
 * 1: store `blobs`, records keyed by `sha256`.
 * 2: store `files`, records keyed by `digest` (CNSA_PLAN.md phase B: new files hash with SHA-384,
 *    and field names no longer name an algorithm). Version 1's records are copied across.
 */
export const DB_VERSION = 2;
const CHANNEL = 'realtime-media';

type Message =
  | { type: 'put'; digest: string; conversationIds: string[] }
  | { type: 'delete'; digest: string }
  | { type: 'clear' };

// ---- state ----------------------------------------------------------------------------------

/** digest → conversation ids, for everything in IndexedDB (or the memory fallback). */
const index = new Map<string, Set<string>>();
/** Sends in flight: servable before IndexedDB has them. */
const holds = new Map<string, { blob: Blob; conversationIds: Set<string>; poster: boolean }>();
/** Used only when IndexedDB can't be opened. */
const fallback = new Map<string, MediaRecord>();
const urls = new Map<string, string>();
const urlLoads = new Map<string, Promise<string>>();
const listeners = new Set<() => void>();

let dbPromise: Promise<IDBPDatabase<MediaDB> | null> | null = null;
let indexLoad: Promise<void> | null = null;
let askedPersist = false;
let channel: BroadcastChannel | null = null;

let version = 0;
const emit = () => {
  version += 1;
  listeners.forEach((l) => l());
};

/** Re-renders when anything on this device is added or removed (for `has()` checks while drawing). */
export const useStoreVersion = (): number =>
  useSyncExternalStore(
    onStoreChange,
    () => version,
    () => 0,
  );

export function onStoreChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function db(): Promise<IDBPDatabase<MediaDB> | null> {
  dbPromise ??= (async () => {
    if (typeof indexedDB === 'undefined') return null;
    try {
      return await openDB<MediaDB>(DB_NAME, DB_VERSION, {
        upgrade(database, oldVersion, _newVersion, transaction) {
          upgradeDatabase(database, oldVersion, transaction);
        },
        // Another tab is deleting the database (sign-out): let it.
        blocking(_current, _next, event) {
          (event.target as IDBDatabase).close();
          dbPromise = null;
        },
        terminated() {
          dbPromise = null;
        },
      });
    } catch {
      return null;
    }
  })();
  return dbPromise;
}

/**
 * Creates version 2's store and, when upgrading from version 1, moves every record across: the
 * `sha256` field becomes `digest`, and the old `blobs` store is deleted. All of it runs inside the
 * version-change transaction, so it either completes in full or (on any error, or if the page closes
 * halfway) the database stays at version 1 exactly as it was, and the next load tries again.
 */
export function upgradeDatabase(
  database: IDBPDatabase<MediaDB>,
  oldVersion: number,
  transaction: IDBPTransaction<MediaDB, StoreNames<MediaDB>[], 'versionchange'>,
): void {
  const files = database.createObjectStore('files', { keyPath: 'digest' });
  files.createIndex('byConversation', 'conversationIds', { multiEntry: true });
  if (oldVersion < 1) return;

  // The version-1 store isn't part of the current schema, so it is reached untyped.
  const legacy = database as unknown as IDBPDatabase<unknown>;
  const old = (
    transaction as unknown as IDBPTransaction<unknown, string[], 'versionchange'>
  ).objectStore('blobs');
  void (async () => {
    try {
      // One record at a time: a library of videos is never held in memory at once.
      let cursor = await old.openCursor();
      while (cursor) {
        const { sha256, ...rest } = cursor.value as { sha256: string } & Omit<
          MediaRecord,
          'digest'
        >;
        await files.put({ ...rest, digest: sha256 } as MediaRecord);
        cursor = await cursor.continue();
      }
      legacy.deleteObjectStore('blobs');
    } catch {
      // Aborting rolls everything back, so version 1 is left untouched. (The transaction's `done`
      // promise rejects on an abort; nobody else is waiting on it.)
      transaction.done.catch(() => undefined);
      try {
        transaction.abort();
      } catch {
        /* it has already finished or aborted */
      }
    }
  })();
}

function broadcast(message: Message) {
  try {
    channel?.postMessage(message);
  } catch {
    /* the channel was closed */
  }
}

function listenToOtherTabs() {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (e: MessageEvent<Message>) => {
    const m = e.data;
    // A tab still running the version before SHA-384 sends `sha`, not `digest`: nothing to apply.
    if ((m.type === 'put' || m.type === 'delete') && typeof m.digest !== 'string') return;
    if (m.type === 'put') index.set(m.digest, new Set(m.conversationIds));
    else if (m.type === 'delete') {
      index.delete(m.digest);
      dropUrl(m.digest);
    } else if (m.type === 'clear') {
      index.clear();
      holds.clear();
      for (const digest of [...urls.keys()]) dropUrl(digest);
    }
    emit();
  };
}

function dropUrl(digest: string) {
  if (holds.has(digest)) return; // still shown from the in-flight send
  const url = urls.get(digest);
  if (url) URL.revokeObjectURL(url);
  urls.delete(digest);
  urlLoads.delete(digest);
}

// ---- reading --------------------------------------------------------------------------------

/** Loads the index of what this device holds. Every holder check awaits it. */
export function loadIndex(): Promise<void> {
  listenToOtherTabs();
  indexLoad ??= (async () => {
    const database = await db();
    if (!database) return;
    try {
      let cursor = await database.transaction('files').store.openCursor();
      while (cursor) {
        index.set(cursor.value.digest, new Set(cursor.value.conversationIds));
        cursor = await cursor.continue();
      }
    } catch {
      /* unreadable database: start empty */
    }
    emit();
  })();
  return indexLoad;
}

const tagged = (ids: Set<string> | undefined, conversationId?: string) =>
  Boolean(ids) && (conversationId === undefined || ids!.has(conversationId));

/** Synchronous, for rendering. With a conversation id: only if tagged with that conversation. */
export function has(digest: string, conversationId?: string): boolean {
  return (
    tagged(index.get(digest), conversationId) ||
    tagged(holds.get(digest)?.conversationIds, conversationId)
  );
}

/** Like `has`, but also asks IndexedDB (another tab may have just written it). */
export async function hasAsync(digest: string, conversationId?: string): Promise<boolean> {
  await loadIndex();
  if (has(digest, conversationId)) return true;
  const record = await readRecord(digest);
  if (!record) return false;
  index.set(digest, new Set(record.conversationIds));
  return tagged(index.get(digest), conversationId);
}

async function readRecord(digest: string): Promise<MediaRecord | undefined> {
  const database = await db();
  if (!database) return fallback.get(digest);
  try {
    return await database.get('files', digest);
  } catch {
    return undefined;
  }
}

/** The bytes: an in-flight send first, then IndexedDB. */
export async function get(digest: string): Promise<Blob | undefined> {
  const held = holds.get(digest);
  if (held) return held.blob;
  return (await readRecord(digest))?.blob;
}

/** A cached object URL for the session (one per file, so every tile shares it). */
export function urlFor(digest: string): Promise<string> {
  const cached = urls.get(digest);
  if (cached) return Promise.resolve(cached);
  let pending = urlLoads.get(digest);
  if (!pending) {
    pending = get(digest).then((blob) => {
      urlLoads.delete(digest);
      if (!blob) throw new Error('Not on this device');
      const existing = urls.get(digest);
      if (existing) return existing;
      const url = URL.createObjectURL(blob);
      urls.set(digest, url);
      return url;
    });
    pending.catch(() => urlLoads.delete(digest));
    urlLoads.set(digest, pending);
  }
  return pending;
}

/** The URL already on screen if there is one (synchronous; no lookup). */
export const peekUrl = (digest: string): string | undefined => urls.get(digest);

/** Reuse the composer's preview URL for a sent file, so its bubble never flickers. */
export function registerUrl(digest: string, url: string): void {
  if (!urls.has(digest)) urls.set(digest, url);
}

// ---- writing --------------------------------------------------------------------------------

/** A send in flight: servable at once, before it reaches IndexedDB. */
export function holdInMemory(
  digest: string,
  blob: Blob,
  conversationId: string,
  poster = false,
): void {
  const held = holds.get(digest);
  if (held) held.conversationIds.add(conversationId);
  else holds.set(digest, { blob, conversationIds: new Set([conversationId]), poster });
  emit();
}

/** A discarded pending send. */
export function releaseMemory(digest: string): void {
  if (!holds.delete(digest)) return;
  if (!index.has(digest)) dropUrl(digest);
  emit();
}

/** Moves a held send into IndexedDB once the server has confirmed the message. */
export async function persist(
  digest: string,
  conversationId: string,
  origin: MediaRecord['origin'],
): Promise<void> {
  const held = holds.get(digest);
  if (!held) return;
  await put(digest, held.blob, held.blob.type, conversationId, origin, held.poster);
  holds.delete(digest);
}

export async function put(
  digest: string,
  blob: Blob,
  mime: string,
  conversationId: string,
  origin: MediaRecord['origin'],
  poster = false,
): Promise<void> {
  await loadIndex();
  if (!askedPersist) {
    askedPersist = true;
    // Ask the browser not to evict media under storage pressure (best effort).
    void navigator.storage?.persist?.().catch(() => undefined);
  }
  const database = await db();
  const existing = await readRecord(digest);
  const conversationIds = [...new Set([...(existing?.conversationIds ?? []), conversationId])];
  const record: MediaRecord = existing
    ? { ...existing, conversationIds }
    : {
        digest,
        blob: blob.type === mime ? blob : new Blob([blob], { type: mime }),
        mime,
        size: blob.size,
        conversationIds,
        origin,
        savedAt: Date.now(),
        poster,
      };
  if (database) {
    try {
      await database.put('files', record);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'QuotaExceededError') {
        toast.error('This device is out of space for photos and videos. Clear some in Settings.');
      }
      throw err;
    }
  } else fallback.set(digest, record);
  index.set(digest, new Set(conversationIds));
  broadcast({ type: 'put', digest, conversationIds });
  emit();
}

/** You left (or lost) a conversation: untag its media and delete what no other chat uses. */
export async function forgetConversation(conversationId: string): Promise<void> {
  await loadIndex();
  const database = await db();
  const affected = [...index]
    .filter(([, ids]) => ids.has(conversationId))
    .map(([digest]) => digest);
  for (const digest of affected) {
    const record = await readRecord(digest);
    const rest = (record?.conversationIds ?? []).filter((id) => id !== conversationId);
    if (rest.length === 0) {
      if (database) await database.delete('files', digest).catch(() => undefined);
      else fallback.delete(digest);
      index.delete(digest);
      dropUrl(digest);
      broadcast({ type: 'delete', digest });
    } else if (record) {
      const next = { ...record, conversationIds: rest };
      if (database) await database.put('files', next).catch(() => undefined);
      else fallback.set(digest, next);
      index.set(digest, new Set(rest));
      broadcast({ type: 'put', digest, conversationIds: rest });
    }
  }
  for (const [, held] of holds) held.conversationIds.delete(conversationId);
  emit();
}

export interface Usage {
  bytes: number;
  photos: number;
  videos: number;
  quota?: number;
}

export async function usage(): Promise<Usage> {
  const database = await db();
  const out: Usage = { bytes: 0, photos: 0, videos: 0 };
  const count = (r: Pick<MediaRecord, 'size' | 'mime' | 'poster'>) => {
    out.bytes += r.size;
    if (r.poster) return;
    if (r.mime.startsWith('video/')) out.videos += 1;
    else out.photos += 1;
  };
  if (database) {
    try {
      let cursor = await database.transaction('files').store.openCursor();
      while (cursor) {
        count(cursor.value);
        cursor = await cursor.continue();
      }
    } catch {
      /* unreadable: report what we have */
    }
  } else fallback.forEach(count);
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota) out.quota = estimate.quota;
  } catch {
    /* not supported */
  }
  return out;
}

/** Everything on this device, gone (sign-out, or "Clear…" in Settings). */
export async function clearAll(): Promise<void> {
  const database = await db();
  if (database) {
    await database.clear('files').catch(() => undefined);
    database.close();
  }
  dbPromise = null;
  indexLoad = null;
  // Deleting can wait on other tabs closing their connection; the data is already cleared.
  await Promise.race([
    deleteDB(DB_NAME).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);
  index.clear();
  holds.clear();
  fallback.clear();
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
  urlLoads.clear();
  broadcast({ type: 'clear' });
  emit();
}
