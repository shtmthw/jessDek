// @vitest-environment node
import 'fake-indexeddb/auto';
import { deleteDB, openDB } from 'idb';
import {
  bumpSeq,
  DB_NAME,
  forgetUser,
  readIdentity,
  resetDeviceDb,
  SEQ_DB_NAME,
  writeIdentity,
  type StoredIdentity,
} from './db';

const identity = (userId: string): StoredIdentity => ({
  userId,
  deviceId: `${userId}-device`,
  seed: new Uint8Array(32).fill(1),
  publicKey: new Uint8Array(8).fill(2),
});

/** Resolves with the outcome, or 'hung' if it hasn't settled within a second. */
const settles = <T>(p: Promise<T>) =>
  Promise.race([p, new Promise<'hung'>((r) => setTimeout(() => r('hung'), 1000))]);

afterEach(resetDeviceDb);

describe('device database', () => {
  it("lets another tab's upgrade through, then opens again at the new version", async () => {
    await writeIdentity(identity('u1'));
    await bumpSeq('u1', 'c1');

    // A newer tab bumps both databases while this one holds them open.
    for (const name of [DB_NAME, SEQ_DB_NAME]) {
      const newer = await settles(openDB(name, 9, { blocked: () => undefined }));
      expect(newer).not.toBe('hung');
      if (newer !== 'hung') newer.close();
    }

    expect((await readIdentity('u1'))?.deviceId).toBe('u1-device');
    expect(await bumpSeq('u1', 'c1')).toBe(2);
  });

  it('lets another tab delete it (sign-out elsewhere)', async () => {
    await writeIdentity(identity('u1'));
    expect(await settles(deleteDB(DB_NAME))).not.toBe('hung');
    expect(await readIdentity('u1')).toBeUndefined();
  });

  it('opens a version-2 database left by earlier unreleased code, without upgrading it', async () => {
    const old = await openDB(DB_NAME, 2, {
      upgrade(d) {
        d.createObjectStore('identity', { keyPath: 'userId' });
        d.createObjectStore('trust', { keyPath: 'owner' });
        d.createObjectStore('seq', { keyPath: 'key' });
      },
    });
    await old.put('identity', identity('u1'));
    old.close();

    expect((await readIdentity('u1'))?.deviceId).toBe('u1-device');
  });

  it('opens a version-1 database without upgrading it', async () => {
    const old = await openDB(DB_NAME, 1, {
      upgrade(d) {
        d.createObjectStore('identity', { keyPath: 'userId' });
        d.createObjectStore('trust', { keyPath: 'owner' });
      },
    });
    await old.put('identity', identity('u1'));
    old.close();

    expect((await readIdentity('u1'))?.deviceId).toBe('u1-device');
  });

  it("counts messages per user and chat, and sign-out forgets only that user's counts", async () => {
    expect(await bumpSeq('u1', 'c1')).toBe(1);
    expect(await bumpSeq('u1', 'c1')).toBe(2);
    expect(await bumpSeq('u1', 'c2')).toBe(1);
    expect(await bumpSeq('u2', 'c1')).toBe(1);
    await writeIdentity(identity('u1'));

    await forgetUser('u1');

    expect(await readIdentity('u1')).toBeUndefined();
    expect(await bumpSeq('u1', 'c1')).toBe(1);
    expect(await bumpSeq('u2', 'c1')).toBe(2);
  });
});
