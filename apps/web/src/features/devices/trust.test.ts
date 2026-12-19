// @vitest-environment node
import 'fake-indexeddb/auto';
import type { Device } from '@/lib/gql';
import { checkKemKey, kem, sign, signKemKey } from '@/lib/pqc';
import { resetDeviceDb, readTrust, type StoredTrust } from './db';
import {
  addDevice,
  adoptVouched,
  applyVouch,
  approve,
  foundingDevice,
  devicesFor,
  fingerprintFor,
  historyKeyFor,
  isPending,
  isStrict,
  kemKeyFor,
  kemKeysOf,
  keyFor,
  mergeDevices,
  onDeviceAdded,
  onDeviceRemoved,
  onDeviceUpdated,
  onTrustChange,
  pendingFor,
  refresh,
  REFRESH_MIN_MS,
  reject,
  setDeviceFetcher,
  setStrict,
  standingOf,
  startTrust,
  removedSince,
  stopTrust,
  syncDevices,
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

// Real keys, for the KEM-key rules: a signing key and a KEM key per fill byte.
const signers = new Map<number, ReturnType<typeof sign.keygen>>();
const signer = (fill: number) => {
  if (!signers.has(fill)) signers.set(fill, sign.keygen(new Uint8Array(32).fill(fill)));
  return signers.get(fill)!;
};
const kemKey = (fill: number) => kem.keygen(new Uint8Array(32).fill(fill)).publicKey;
/**
 * A device listed with the signing key from `fill` and the KEM key from `kemFill`, signed by
 * `signedBy`'s key (its own unless said otherwise) for `signedFor` (its owner unless said otherwise).
 */
function withKem(
  userId: string,
  id: string,
  fill: number,
  kemFill: number,
  { signedBy = fill, signedFor = userId, createdAt = '2026-12-05T10:00:00Z' } = {},
): Device {
  const own = signer(fill);
  const k = kemKey(kemFill);
  return {
    ...device(userId, id, fill, createdAt),
    publicKey: b64(own.publicKey),
    kemPublicKey: b64(k),
    kemSignature: b64(signKemKey(signedFor, own.publicKey, k, signer(signedBy).secretKey)),
  };
}

describe('mergeDevices: KEM keys', () => {
  it('keeps a KEM key its own device signed, checked only when the check is given', () => {
    const t = empty();
    mergeDevices(t, 'bob', [withKem('bob', 'b1', 1, 101)]);
    expect(t.people.bob!.b1!.kemPublicKey).toBeUndefined(); // nothing checked, nothing kept
    mergeDevices(t, 'bob', [withKem('bob', 'b1', 1, 101)], 0, undefined, checkKemKey);
    expect(t.people.bob!.b1!.kemPublicKey).toEqual(kemKey(101));
    expect(t.people.bob!.b1!.keyChanged).toBe(false);
  });

  it('fails: a KEM key signed by another key (the server’s own)', () => {
    const t = empty();
    const forged = withKem('bob', 'b1', 1, 101, { signedBy: 66 });
    mergeDevices(t, 'bob', [forged], 0, undefined, checkKemKey);
    expect(t.people.bob!.b1!.kemPublicKey).toBeUndefined();
    expect(t.people.bob!.b1!.state).toBe('trusted'); // its signing key is still believed
  });

  it('fails: a genuine KEM key and signature copied onto another person’s listing', () => {
    const t = empty();
    // Carol's device, signed for carol, listed as Bob's.
    const copied = withKem('bob', 'b1', 3, 103, { signedFor: 'carol' });
    mergeDevices(t, 'bob', [copied], 0, undefined, checkKemKey);
    expect(t.people.bob!.b1!.kemPublicKey).toBeUndefined();
  });

  it('fails: a KEM key signed by a new signing key under a known device id', () => {
    const t = empty();
    mergeDevices(t, 'bob', [device('bob', 'b1', 1)], 0, undefined, checkKemKey);
    // Validly signed, but by a key that isn't the one held for b1.
    const swapped = withKem('bob', 'b1', 7, 107);
    expect(mergeDevices(t, 'bob', [swapped], 0, undefined, checkKemKey)).toEqual(['b1']);
    expect(t.people.bob!.b1!.keyChanged).toBe(true);
    expect(t.people.bob!.b1!.kemPublicKey).toBeUndefined();
  });

  it('a device that signed a second KEM key is refused for good; the first is kept', () => {
    const t = empty();
    mergeDevices(t, 'bob', [withKem('bob', 'b1', 1, 101)], 0, undefined, checkKemKey);
    const second = withKem('bob', 'b1', 1, 102);
    expect(mergeDevices(t, 'bob', [second], 0, undefined, checkKemKey)).toEqual(['b1']);
    expect(mergeDevices(t, 'bob', [second], 0, undefined, checkKemKey)).toEqual([]);
    expect(t.people.bob!.b1!.keyChanged).toBe(true);
    expect(t.people.bob!.b1!.kemPublicKey).toEqual(kemKey(101));
  });

  it('a different KEM key that its device didn’t sign changes nothing', () => {
    const t = empty();
    mergeDevices(t, 'bob', [withKem('bob', 'b1', 1, 101)], 0, undefined, checkKemKey);
    const forged = withKem('bob', 'b1', 1, 102, { signedBy: 66 });
    expect(mergeDevices(t, 'bob', [forged], 0, undefined, checkKemKey)).toEqual([]);
    expect(t.people.bob!.b1!.keyChanged).toBe(false);
    expect(t.people.bob!.b1!.kemPublicKey).toEqual(kemKey(101));
  });

  it('a listing that leaves the KEM key out doesn’t take it away', () => {
    const t = empty();
    mergeDevices(t, 'bob', [withKem('bob', 'b1', 1, 101)], 0, undefined, checkKemKey);
    const bare = { ...withKem('bob', 'b1', 1, 101), kemPublicKey: null, kemSignature: null };
    mergeDevices(t, 'bob', [bare], 0, undefined, checkKemKey);
    expect(t.people.bob!.b1!.kemPublicKey).toEqual(kemKey(101));
  });

  it('addDevice: a known device’s KEM key published later is added once checked', () => {
    const t = empty();
    const bare = { ...withKem('bob', 'b1', 1, 101), kemPublicKey: null, kemSignature: null };
    mergeDevices(t, 'bob', [bare]);
    expect(addDevice(t, withKem('bob', 'b1', 1, 101), 0, undefined, checkKemKey)).toBe(false);
    expect(t.people.bob!.b1!.kemPublicKey).toEqual(kemKey(101));
  });
});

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

describe('the founding device and handing down a removed device’s key', () => {
  const T = (d: string) => `2026-12-${d}T10:00:00Z`;
  /** Alice's browser: it first looked at its own account when a1 (oldest) and a2 were listed. */
  function aliceSees(...devices: Device[]) {
    const t = empty('alice');
    mergeDevices(t, 'alice', devices, 1_000, devices.at(-1)!.id);
    return t;
  }
  const NOW = 10_000_000;

  it('the founding device is the oldest listed one this browser trusts', () => {
    const t = aliceSees(device('alice', 'a2', 2, T('10')), device('alice', 'a1', 1, T('05')));
    expect(foundingDevice(t, 'alice')).toBe('a1');
  });

  it('when the founding device is removed, the next oldest takes over', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a2', 2, T('10')));
    mergeDevices(t, 'alice', [device('alice', 'a2', 2, T('10'))], 2_000, 'a2');
    expect(foundingDevice(t, 'alice')).toBe('a2');
  });

  it('fails: a pending, rejected or changed device is never the founder, however old the server says it is', () => {
    const t = aliceSees(device('alice', 'a2', 2, T('10')));
    // Added later, dated earlier by the server: pending here, so not the founder.
    mergeDevices(
      t,
      'alice',
      [device('alice', 'a2', 2, T('10')), device('alice', 'old', 9, T('01'))],
      2_000,
      'a2',
    );
    expect(t.people.alice!.old!.state).toBe('pending');
    expect(foundingDevice(t, 'alice')).toBe('a2');
    t.people.alice!.old!.state = 'rejected';
    expect(foundingDevice(t, 'alice')).toBe('a2');
  });

  it('takes a key handed down by the founding device: trusted, removed, at the time handed down', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    expect(applyVouch(t, 'a1', 'gone', key(7), NOW - 5_000, NOW)).toBe(true);
    expect(t.people.alice!.gone).toMatchObject({
      publicKey: key(7),
      state: 'trusted',
      removed: true,
      removedAt: NOW - 5_000,
      keyChanged: false,
      vouchedBy: 'a1',
    });
  });

  it('fails: a key handed down by a device that isn’t the founder', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    expect(applyVouch(t, 'a3', 'gone', key(7), NOW - 5_000, NOW)).toBe(false);
    expect(applyVouch(t, 'nobody', 'gone', key(7), NOW - 5_000, NOW)).toBe(false);
    expect(t.people.alice!.gone).toBeUndefined();
  });

  it('fails: a device known here is never overwritten, whatever its state', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    mergeDevices(
      t,
      'alice',
      [
        ...[1, 3].map((n) => device('alice', `a${n}`, n, T(n === 1 ? '05' : '19'))),
        device('alice', 'p', 4, T('20')),
      ],
      2_000,
      'a3',
    );
    expect(applyVouch(t, 'a1', 'p', key(7), NOW, NOW)).toBe(false); // pending here
    expect(applyVouch(t, 'a1', 'a3', key(7), NOW, NOW)).toBe(false); // listed
    expect(t.people.alice!.p!.publicKey).toEqual(key(4));
  });

  it('fails: a key another device here already holds, or the founder vouching for itself', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    expect(applyVouch(t, 'a1', 'gone', key(3), NOW, NOW)).toBe(false);
    expect(applyVouch(t, 'a1', 'a1', key(7), NOW, NOW)).toBe(false);
  });

  it('fails: a removal time far in this browser’s future; a little ahead is taken as now', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    expect(applyVouch(t, 'a1', 'far', key(7), NOW + 2 * 60 * 60_000, NOW)).toBe(false);
    expect(applyVouch(t, 'a1', 'near', key(8), NOW + 60_000, NOW)).toBe(true);
    expect(t.people.alice!.near!.removedAt).toBe(NOW);
  });

  it('fails: only for this browser’s own account', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    mergeDevices(t, 'bob', [device('bob', 'b1', 5, T('05'))]);
    const other = { ...t, owner: 'bob' };
    expect(applyVouch(other, 'a1', 'gone', key(7), NOW, NOW)).toBe(false);
    expect(t.people.bob!.gone).toBeUndefined();
  });

  it('a handed-down device stays removed even if the server lists it again', () => {
    const t = aliceSees(device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')));
    applyVouch(t, 'a1', 'gone', key(7), NOW - 5_000, NOW);
    const back = { ...device('alice', 'gone', 7, T('01')) };
    mergeDevices(
      t,
      'alice',
      [device('alice', 'a1', 1, T('05')), device('alice', 'a3', 3, T('19')), back],
      NOW,
      'a3',
    );
    expect(t.people.alice!.gone).toMatchObject({ removed: true, removedAt: NOW - 5_000 });
    expect(foundingDevice(t, 'alice')).toBe('a1');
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

  it('kemKeyFor: only a checked KEM key, and only while its device is trusted', async () => {
    listed = [withKem('bob', 'b1', 1, 101)];
    expect(await kemKeyFor('bob', 'b1')).toEqual(kemKey(101));
    listed.push(withKem('bob', 'b2', 2, 102, { createdAt: '2026-12-05T11:00:00Z' }));
    expect(await kemKeyFor('bob', 'b2')).toBeNull(); // pending
    expect(await approve('bob', 'b2')).toBe(true);
    expect(await kemKeyFor('bob', 'b2')).toEqual(kemKey(102));
    await reject('bob', 'b2');
    expect(await kemKeyFor('bob', 'b2')).toBeNull();
    await onDeviceRemoved('bob', 'b1');
    expect(await kemKeyFor('bob', 'b1')).toBeNull();
    // Kept across restarts, without asking the server again.
    const before = fetches.length;
    await approve('bob', 'b2');
    stopTrust();
    startTrust('alice');
    expect(await kemKeyFor('bob', 'b2')).toEqual(kemKey(102));
    expect(fetches).toHaveLength(before);
  });

  it('kemKeysOf (whom the next epoch is sealed to): never a pending, rejected, changed or removed device', async () => {
    const ids = async () => (await kemKeysOf('bob')).map((d) => d.deviceId).sort();
    listed = [withKem('bob', 'b1', 1, 101), withKem('bob', 'b3', 3, 103)];
    expect(await ids()).toEqual(['b1', 'b3']); // first look: what Bob has then
    listed.push(withKem('bob', 'b2', 2, 102, { createdAt: '2026-12-05T11:00:00Z' }));
    await refresh('bob', { force: true });
    expect(await ids()).toEqual(['b1', 'b3']); // b2 waits for approval
    await approve('bob', 'b2');
    expect(await ids()).toEqual(['b1', 'b2', 'b3']);
    await reject('bob', 'b2');
    expect(await ids()).toEqual(['b1', 'b3']);
    // b3 comes back under another signing key: never sealed to again.
    listed = listed.map((d) => (d.id === 'b3' ? withKem('bob', 'b3', 9, 109) : d));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await refresh('bob', { force: true });
    warn.mockRestore();
    expect(await ids()).toEqual(['b1']);
    // b1 signs out (the server stops listing it).
    listed = listed.filter((d) => d.id !== 'b1');
    await refresh('bob', { force: true });
    expect(await ids()).toEqual([]);
  });

  it('syncDevices: fetches only people whose server list differs from what this browser holds', async () => {
    const ids = async (u: string) =>
      (await kemKeysOf(u, { fetch: false })).map((d) => d.deviceId).sort();
    listed = [withKem('bob', 'b1', 1, 101), withKem('carol', 'c1', 3, 103)];
    const lists = () =>
      ['bob', 'carol'].map((userId) => ({
        userId,
        deviceIds: listed.filter((d) => d.userId === userId).map((d) => d.id),
      }));

    await syncDevices(lists()); // first look at both
    expect(fetches.sort()).toEqual(['bob', 'carol']);
    expect(await ids('bob')).toEqual(['b1']);

    // A steady chat: send after send, nobody is fetched, throttle or not.
    fetches = [];
    vi.useFakeTimers({ now: Date.now() + REFRESH_MIN_MS * 10, toFake: ['Date'] });
    try {
      for (let i = 0; i < 5; i++) await syncDevices(lists());
    } finally {
      vi.useRealTimers();
    }
    expect(fetches).toEqual([]);

    // Bob's device signs out: seen on the very next send, within the throttle, and only Bob fetched.
    listed = listed.filter((d) => d.id !== 'b1');
    await syncDevices(lists());
    expect(fetches).toEqual(['bob']);
    expect(await ids('bob')).toEqual([]);

    // Carol adds one: fetched once; it waits for approval like any new device.
    fetches = [];
    listed.push(withKem('carol', 'c2', 4, 104, { createdAt: '2026-12-05T11:00:00Z' }));
    await syncDevices(lists());
    expect(fetches).toEqual(['carol']);
    expect(await ids('carol')).toEqual(['c1']);
    // Still pending, so still not held as a recipient: not fetched again for the same list.
    await syncDevices(lists());
    expect(fetches).toEqual(['carol']);
  });

  it('syncDevices: a KEM key that fails its check isn’t fetched on every send', async () => {
    listed = [withKem('bob', 'b1', 1, 101), withKem('bob', 'b2', 2, 102, { signedBy: 7 })];
    const lists = [{ userId: 'bob', deviceIds: ['b1', 'b2'] }];
    await syncDevices(lists);
    await syncDevices(lists);
    await syncDevices(lists);
    expect(fetches).toEqual(['bob']);
    expect((await kemKeysOf('bob', { fetch: false })).map((d) => d.deviceId)).toEqual(['b1']);
  });

  it('fails: syncDevices trusts nothing the server lists that this browser hasn’t checked', async () => {
    listed = [withKem('bob', 'b1', 1, 101)];
    await syncDevices([{ userId: 'bob', deviceIds: ['b1'] }]);
    // The id list names a device the devices query doesn't back up: nothing new is sealed to.
    await syncDevices([{ userId: 'bob', deviceIds: ['b1', 'b9'] }]);
    expect((await kemKeysOf('bob', { fetch: false })).map((d) => d.deviceId)).toEqual(['b1']);
  });

  it('removedSince: when this browser first saw a device gone, kept until it comes back', async () => {
    listed = [withKem('bob', 'b1', 1, 101), withKem('bob', 'b2', 2, 102)];
    await keyFor('bob', 'b1');
    expect(await removedSince('bob', 'b1')).toBeUndefined();
    const before = Date.now();
    await onDeviceRemoved('bob', 'b1');
    const at = await removedSince('bob', 'b1');
    expect(at).toBeGreaterThanOrEqual(before);
    // Seen gone again later (a refresh): the first time stands.
    listed = listed.filter((d) => d.id !== 'b1');
    await refresh('bob', { force: true });
    expect(await removedSince('bob', 'b1')).toBe(at);
    listed.push(withKem('bob', 'b2x', 3, 103)); // b2 is gone in a refresh too
    listed = listed.filter((d) => d.id !== 'b2');
    await refresh('bob', { force: true });
    expect(await removedSince('bob', 'b2')).toBeGreaterThanOrEqual(before);
    // Kept across restarts.
    stopTrust();
    startTrust('alice');
    expect(await removedSince('bob', 'b1')).toBe(at);
  });

  it('standingOf: pending, one of your own removed before this browser saw it, or neither', async () => {
    listed = [device('alice', 'a1', 1), device('bob', 'b1', 2)];
    await keyFor('alice', 'a1');
    await keyFor('bob', 'b1');
    listed.push(device('bob', 'b2', 3));
    await refresh('bob', { force: true });
    expect(await standingOf('bob', 'b2')).toBe('pending');
    expect(await standingOf('alice', 'gone')).toBe('signed-out'); // never listed to this browser
    expect(await standingOf('bob', 'gone')).toBe('untrusted'); // someone else's: never "signed out"
    await reject('bob', 'b2');
    expect(await standingOf('bob', 'b2')).toBe('untrusted');
  });

  it('a handed-down key answers for history, never for anything new', async () => {
    listed = [device('alice', 'a1', 1)];
    await keyFor('alice', 'a1');
    expect(await adoptVouched('a1', 'gone', key(7), Date.now() - 1_000)).toBe(true);
    expect(await historyKeyFor('alice', 'gone')).toEqual(key(7));
    expect(await keyFor('alice', 'gone')).toBeNull();
    expect(await kemKeyFor('alice', 'gone')).toBeNull();
    expect(await removedSince('alice', 'gone')).toBeLessThanOrEqual(Date.now());
    expect(devicesFor('alice').map((d) => d.deviceId)).toEqual(['a1']);
  });

  it('historyKeyFor: a removed device that was trusted still checks its old messages', async () => {
    listed = [withKem('bob', 'b1', 1, 101)];
    expect(await keyFor('bob', 'b1')).toEqual(signer(1).publicKey);
    await onDeviceRemoved('bob', 'b1');
    expect(await keyFor('bob', 'b1')).toBeNull(); // never used for anything new
    expect(await historyKeyFor('bob', 'b1')).toEqual(signer(1).publicKey);
    // Kept across restarts, without asking the server again.
    stopTrust();
    startTrust('alice');
    listed = [];
    expect(await historyKeyFor('bob', 'b1')).toEqual(signer(1).publicKey);
  });

  it('fails: historyKeyFor answers for a pending, rejected, unknown or changed device', async () => {
    listed = [withKem('bob', 'b1', 1, 101)];
    await keyFor('bob', 'b1');
    listed.push(withKem('bob', 'b2', 2, 102, { createdAt: '2026-12-05T11:00:00Z' }));
    await refresh('bob', { force: true });
    expect(await historyKeyFor('bob', 'b2')).toBeNull(); // pending
    expect(await isPending('bob', 'b2')).toBe(true);
    expect(await approve('bob', 'b2')).toBe(true);
    expect(await historyKeyFor('bob', 'b2')).toEqual(signer(2).publicKey);
    expect(await isPending('bob', 'b2')).toBe(false);
    await reject('bob', 'b2');
    expect(await historyKeyFor('bob', 'b2')).toBeNull(); // rejected, removed or not
    expect(await isPending('bob', 'b2')).toBe(false);
    expect(await historyKeyFor('bob', 'ghost')).toBeNull(); // unknown
    expect(await isPending('bob', 'ghost')).toBe(false);
    // A device whose key the server changed is refused for good, even for what it sent before.
    listed = [{ ...withKem('bob', 'b1', 1, 101), publicKey: b64(signer(9).publicKey) }];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await refresh('bob', { force: true });
    warn.mockRestore();
    expect(await historyKeyFor('bob', 'b1')).toBeNull();
  });

  it('fails: kemKeyFor hands out a KEM key the device didn’t sign', async () => {
    listed = [withKem('bob', 'b1', 1, 101, { signedBy: 66 })];
    expect(await keyFor('bob', 'b1')).toEqual(signer(1).publicKey); // the device itself is fine
    expect(await kemKeyFor('bob', 'b1')).toBeNull();
  });

  it('fails: kemKeyFor after the device signed a second KEM key', async () => {
    listed = [withKem('bob', 'b1', 1, 101)];
    expect(await kemKeyFor('bob', 'b1')).toEqual(kemKey(101));
    listed = [withKem('bob', 'b1', 1, 102)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await refresh('bob', { force: true });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    expect(await kemKeyFor('bob', 'b1')).toBeNull();
    expect(await keyFor('bob', 'b1')).toBeNull();
    expect(await approve('bob', 'b1')).toBe(false);
  });

  it('a trusted device without a KEM key yet: kemKeyFor looks again, and a live update adds it', async () => {
    const bare = (fill: number, id: string) => ({
      ...device('bob', id, fill),
      publicKey: b64(signer(fill).publicKey),
    });
    listed = [bare(1, 'b1'), bare(2, 'b2')];
    await keyFor('bob', 'b1');
    // It published its KEM key since, and this browser missed the event: a lookup finds it.
    listed = [withKem('bob', 'b1', 1, 101), bare(2, 'b2')];
    vi.useFakeTimers({ now: Date.now() + REFRESH_MIN_MS, toFake: ['Date'] }); // past the throttle
    expect(await kemKeyFor('bob', 'b1')).toEqual(kemKey(101));
    vi.useRealTimers();
    // The live event (DeviceUpdated) adds one without a fetch.
    const before = fetches.length;
    await onDeviceUpdated(withKem('bob', 'b2', 2, 102));
    expect(await kemKeyFor('bob', 'b2')).toEqual(kemKey(102));
    expect(fetches).toHaveLength(before);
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
