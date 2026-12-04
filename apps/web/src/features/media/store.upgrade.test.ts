// @vitest-environment node
import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import * as store from './store';

// A database exactly as the version before SHA-384 left it: store `blobs`, keyed by `sha256`.
const DB_NAME = 'realtime-media';
const OLD = 'a'.repeat(64); // SHA-256 hex
const OLD_POSTER = 'b'.repeat(64);

async function writeVersion1() {
  const db = await openDB(DB_NAME, 1, {
    upgrade(database) {
      const blobs = database.createObjectStore('blobs', { keyPath: 'sha256' });
      blobs.createIndex('byConversation', 'conversationIds', { multiEntry: true });
    },
  });
  const record = (sha256: string, text: string, extra: object) => ({
    sha256,
    blob: new Blob([text], { type: 'image/webp' }),
    mime: 'image/webp',
    size: text.length,
    conversationIds: ['c1', 'c2'],
    origin: 'received',
    savedAt: 1_700_000_000_000,
    ...extra,
  });
  await db.put('blobs', record(OLD, 'old photo', {}));
  await db.put('blobs', record(OLD_POSTER, 'old poster', { poster: true }));
  db.close();
}

afterEach(async () => {
  await store.clearAll();
});

describe('media store: IndexedDB version 1 → 2', () => {
  it('keeps every version-1 record, under the new names', async () => {
    await writeVersion1();

    // Using the store opens the database at version 2 and runs the upgrade.
    await store.loadIndex();
    expect(store.has(OLD, 'c1')).toBe(true);
    expect(store.has(OLD, 'c2')).toBe(true);
    expect(store.has(OLD_POSTER, 'c1')).toBe(true);
    expect(store.has(OLD, 'c3')).toBe(false);
    expect(await (await store.get(OLD))!.text()).toBe('old photo');
    expect(await store.usage()).toMatchObject({ photos: 1, videos: 0, bytes: 19 }); // the poster isn't a photo

    // The database on disk: `files` keyed by `digest`, the old `blobs` store gone, index kept.
    const db = await openDB(DB_NAME);
    expect(db.version).toBe(store.DB_VERSION);
    expect([...db.objectStoreNames]).toEqual(['files']);
    const rows = await db.getAll('files');
    expect(rows.map((r) => r.digest).sort()).toEqual([OLD, OLD_POSTER].sort());
    expect(rows.every((r) => !('sha256' in r))).toBe(true);
    expect(rows.find((r) => r.digest === OLD_POSTER)).toMatchObject({
      poster: true,
      mime: 'image/webp',
      origin: 'received',
      savedAt: 1_700_000_000_000,
      conversationIds: ['c1', 'c2'],
    });
    expect(await db.getAllKeysFromIndex('files', 'byConversation', 'c2')).toHaveLength(2);
    db.close();
  });

  it('leaves version 1 untouched when the copy fails halfway', async () => {
    await writeVersion1();
    // The second record can't be written to the new store (a full disk, say).
    const put = IDBObjectStore.prototype.put;
    let written = 0;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args) {
      if (this.name === 'files' && ++written === 2) throw new Error('disk full');
      return put.apply(this, args);
    };
    try {
      await store.loadIndex(); // opening fails, so the store runs from memory; nothing throws
    } finally {
      IDBObjectStore.prototype.put = put;
    }
    expect(written).toBe(2);
    expect(store.has(OLD)).toBe(false);

    // The database is exactly as version 1 left it: all records, the old store, no half-made one.
    const db = await openDB(DB_NAME);
    expect(db.version).toBe(1);
    expect([...db.objectStoreNames]).toEqual(['blobs']);
    expect((await db.getAllKeys('blobs')).sort()).toEqual([OLD, OLD_POSTER].sort());
    db.close();

    // The next page load starts again from version 1 and finishes the job.
    vi.resetModules();
    const next = await import('./store');
    await next.loadIndex();
    expect(next.has(OLD, 'c1')).toBe(true);
    expect(next.has(OLD_POSTER, 'c2')).toBe(true);
    await next.clearAll();
  });

  it('creates version 2 directly on a fresh browser, and reopens it', async () => {
    await store.put('c'.repeat(96), new Blob(['new']), 'image/webp', 'c1', 'sent');
    const db = await openDB(DB_NAME);
    expect(db.version).toBe(store.DB_VERSION);
    expect([...db.objectStoreNames]).toEqual(['files']);
    expect((await db.getAll('files'))[0]).toMatchObject({ digest: 'c'.repeat(96) });
    db.close();
  });
});
