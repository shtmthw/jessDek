// @vitest-environment node
import 'fake-indexeddb/auto';
import type { Device } from '@/lib/gql';
import { resetDeviceDb, readTrust, type StoredTrust } from './db';
import {
  addDevice,
  approve,
  devicesFor,
  fingerprintFor,
  isStrict,
  keyFor,
  mergeDevices,
  onDeviceAdded,
  onDeviceRemoved,
  onTrustChange,
  pendingFor,
  refresh,
  reject,
  setDeviceFetcher,
  setStrict,
  startTrust,
  stopTrust,
  verify,
} from './trust';

const key = (fill: number) => new Uint8Array(2592).fill(fill);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const device = (
  userId: string,
  id: string,
  fill: number,
  createdAt = '2026-12-05T10:00:00Z',
): Device => ({
  id,
  userId,
  publicKey: b64(key(fill)),
  createdAt,
  lastSeenAt: createdAt,
});
const empty = (owner = 'alice'): StoredTrust => ({ owner, people: {} });

describe('mergeDevices: the trust rules', () => {
  it('trusts everything someone has the first time they are seen', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1), device('bob', 'b2', 2)]);
    expect(Object.values(t.people.bob!).map((d) => d.state)).toEqual(['trusted', 'trusted']);
  });

  it('keeps a device that appears later pending', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    mergeDevices(t, 'bob', [device('bob', 'b1', 1), device('bob', 'b2', 2)]);
    expect(t.people.bob!.b2!.state).toBe('pending');
    expect(t.people.bob!.b1!.state).toBe('trusted');
  });

  it('a person with no devices yet still counts as seen', () => {
    const t = empty();
    mergeDevices(t, 'bob', []);
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    expect(t.people.bob!.b1!.state).toBe('pending');
  });

  it('flags a known id with a new key, keeps the old key, and reports it once', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    expect(mergeDevices(t, 'bob', [device('bob', 'b1', 9)])).toEqual(['b1']);
    expect(mergeDevices(t, 'bob', [device('bob', 'b1', 9)])).toEqual([]);
    expect(t.people.bob!.b1!.keyChanged).toBe(true);
    expect(t.people.bob!.b1!.publicKey).toEqual(key(1));
    // Going back to the old key doesn't clear it: nothing about that id is believed any more.
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    expect(t.people.bob!.b1!.keyChanged).toBe(true);
  });

  it('marks devices the server stopped listing as removed', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1), device('bob', 'b2', 2)]);
    mergeDevices(t, 'bob', [device('bob', 'b2', 2)]);
    expect(t.people.bob!.b1!.removed).toBe(true);
    expect(t.people.bob!.b2!.removed).toBe(false);
  });

  it('ignores devices listed under someone else', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('mallory', 'm1', 1)]);
    expect(t.people.bob).toEqual({});
    expect(t.people.mallory).toBeUndefined();
  });

  it('always trusts this device among your own', () => {
    const t = empty('alice');
    mergeDevices(t, 'alice', [device('alice', 'a1', 1)]);
    mergeDevices(t, 'alice', [device('alice', 'a1', 1), device('alice', 'a2', 2)], 0, 'a2');
    expect(t.people.alice!.a2!.state).toBe('trusted');
  });

  it('strict mode: first look trusts nothing, not even what someone has then', () => {
    const t: StoredTrust = { ...empty(), strict: true };
    mergeDevices(t, 'bob', [device('bob', 'b1', 1), device('bob', 'b2', 2)]);
    expect(Object.values(t.people.bob!).map((d) => d.state)).toEqual(['pending', 'pending']);
    // This device is still trusted among your own.
    mergeDevices(t, 'alice', [device('alice', 'a1', 1), device('alice', 'a2', 2)], 0, 'a2');
    expect(t.people.alice!.a1!.state).toBe('pending');
    expect(t.people.alice!.a2!.state).toBe('trusted');
  });

  it('nothing is verified until someone compares codes', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    expect(t.people.bob!.b1!.verified).toBeFalsy();
  });

  it('addDevice: pending for someone known, nothing for someone never seen', () => {
    const t = empty();
    expect(addDevice(t, device('bob', 'b1', 1))).toBe(false);
    expect(t.people.bob).toBeUndefined();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)]);
    addDevice(t, device('bob', 'b2', 2));
    expect(t.people.bob!.b2!.state).toBe('pending');
    expect(addDevice(t, device('bob', 'b1', 7))).toBe(true);
  });
});

describe('the trust store', () => {
  let listed: Device[];
  let fetches: string[];

  beforeEach(async () => {
    await resetDeviceDb();
    listed = [];
    fetches = [];
    setDeviceFetcher(async (userId) => {
      fetches.push(userId);
      return listed.filter((d) => d.userId === userId);
    });
    startTrust('alice');
  });
  afterEach(() => stopTrust());

  it('looks someone up once, trusts what they have, and keeps it across restarts', async () => {
    listed = [device('bob', 'b1', 1)];
    expect(await keyFor('bob', 'b1')).toEqual(key(1));
    expect(await keyFor('bob', 'b1')).toEqual(key(1));
    expect(fetches).toEqual(['bob']);
    stopTrust();
    startTrust('alice');
    expect(await keyFor('bob', 'b1')).toEqual(key(1));
    expect(fetches).toEqual(['bob']); // from IndexedDB, no new fetch
  });

  it('refuses a pending device until approved, and a rejected one', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    listed.push(device('bob', 'b2', 2, '2026-12-05T11:00:00Z'));
    expect(await keyFor('bob', 'b2')).toBeNull();
    expect(pendingFor('bob').map((d) => d.deviceId)).toEqual(['b2']);
    expect(await approve('bob', 'b2')).toBe(true);
    expect(await keyFor('bob', 'b2')).toEqual(key(2));
    expect(await reject('bob', 'b2')).toBe(true);
    expect(await keyFor('bob', 'b2')).toBeNull();
    expect(devicesFor('bob').map((d) => [d.deviceId, d.state])).toEqual([
      ['b1', 'trusted'],
      ['b2', 'rejected'],
    ]);
  });

  it('a made-up device id asks the server once, then waits out the throttle', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    for (let i = 0; i < 5; i++) expect(await keyFor('bob', 'ghost')).toBeNull();
    expect(fetches).toEqual(['bob', 'bob']);
  });

  it('a key change is refused and can’t be approved back', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    listed = [device('bob', 'b1', 5)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await refresh('bob', { force: true });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(await keyFor('bob', 'b1')).toBeNull();
    expect(await approve('bob', 'b1')).toBe(false);
  });

  it('live events: a new device is pending, a removed one refused', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    const changes = vi.fn();
    const off = onTrustChange(changes);
    await onDeviceAdded(device('bob', 'b2', 2));
    expect(pendingFor('bob')).toHaveLength(1);
    await onDeviceRemoved('bob', 'b1');
    expect(await keyFor('bob', 'b1')).toBeNull();
    expect(changes).toHaveBeenCalledTimes(2);
    off();
    // Someone never seen: an event alone doesn't make them known.
    await onDeviceAdded(device('carol', 'c1', 3));
    expect((await readTrust('alice'))!.people.carol).toBeUndefined();
  });

  it('gives each device a stable 30-digit fingerprint', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    const code = await fingerprintFor('bob', 'b1');
    expect(code).toMatch(/^\d{5}( \d{5}){5}$/);
    expect(await fingerprintFor('bob', 'b1')).toBe(code);
    expect(await fingerprintFor('bob', 'nope')).toBeNull();
  });

  it('keeps each signed-in user’s decisions apart', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    stopTrust();
    startTrust('carol');
    listed = [device('bob', 'b1', 1), device('bob', 'b2', 2)];
    expect(await keyFor('bob', 'b2')).toEqual(key(2)); // carol's first sight of bob
    expect((await readTrust('alice'))!.people.bob!.b2).toBeUndefined();
  });

  it('verify: trusted and marked verified; approve alone doesn’t verify; reject clears it', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    listed.push(device('bob', 'b2', 2, '2026-12-05T11:00:00Z'));
    await refresh('bob', { force: true });
    expect(await approve('bob', 'b2')).toBe(true);
    expect(devicesFor('bob').map((d) => [d.deviceId, d.verified ?? false])).toEqual([
      ['b1', false], // trusted at first look: not checked
      ['b2', false], // approved without comparing
    ]);
    expect(await verify('bob', 'b1')).toBe(true);
    expect(await verify('bob', 'b2')).toBe(true);
    expect(devicesFor('bob').every((d) => d.verified && d.state === 'trusted')).toBe(true);
    // Approving again (from another screen) doesn't take the mark away…
    await approve('bob', 'b2');
    expect(devicesFor('bob').find((d) => d.deviceId === 'b2')!.verified).toBe(true);
    // …rejecting does, and so approving after all starts unverified.
    await reject('bob', 'b2');
    await approve('bob', 'b2');
    expect(devicesFor('bob').find((d) => d.deviceId === 'b2')!.verified).toBe(false);
    // Kept across restarts.
    stopTrust();
    startTrust('alice');
    expect((await readTrust('alice'))!.people.bob!.b1!.verified).toBe(true);
  });

  it('fails: verifying a device whose key changed', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1');
    listed = [device('bob', 'b1', 5)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await refresh('bob', { force: true });
    warn.mockRestore();
    expect(await verify('bob', 'b1')).toBe(false);
    expect(await keyFor('bob', 'b1')).toBeNull();
  });

  it('strict mode: someone first seen afterwards gets nothing until approved; it’s kept per user', async () => {
    listed = [device('bob', 'b1', 1)];
    await keyFor('bob', 'b1'); // seen before strict mode: stays trusted
    expect(isStrict()).toBe(false);
    await setStrict(true);
    expect(isStrict()).toBe(true);
    listed.push(device('carol', 'c1', 3));
    expect(await keyFor('carol', 'c1')).toBeNull();
    expect(pendingFor('carol').map((d) => d.deviceId)).toEqual(['c1']);
    expect(await keyFor('bob', 'b1')).toEqual(key(1));
    expect(await approve('carol', 'c1')).toBe(true);
    expect(await keyFor('carol', 'c1')).toEqual(key(3));

    stopTrust();
    startTrust('alice');
    await keyFor('bob', 'b1'); // loads the stored copy
    expect(isStrict()).toBe(true);
    stopTrust();
    startTrust('dave'); // another account on this browser: its own setting
    await keyFor('bob', 'b1');
    expect(isStrict()).toBe(false);
  });
});
