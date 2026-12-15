// @vitest-environment node
import { kem, sign } from '@/lib/pqc';
import { ADD_KEY_ENVELOPES, CREATE_KEY_EPOCH, KEY_EPOCH, MY_KEY_EPOCH } from '@/lib/gql';
import type { KeyEpochData } from '@/lib/gql';
import { makeEpoch } from './epochKeys';
import { EpochError } from './epochErrors';

/**
 * Epoch keys in the browser (epochs.ts), against a server that lies. The server here is a fake that
 * keeps epochs like the real one (apps/server/src/services/epochs.ts), and the tests make it hand
 * out what an attacker would. The trust store is a fake too: which devices this browser trusts is
 * the test's to say. What must hold: an epoch is believed only on the word of a device this browser
 * trusts as the owner's own, and sending reuses an epoch only while it was sealed to exactly the
 * devices this browser would seal to now.
 */

interface TestDevice {
  userId: string;
  deviceId: string;
  signing: { publicKey: Uint8Array; secretKey: Uint8Array };
  kemPublicKey: Uint8Array;
  kemSecret: Uint8Array;
}
function device(userId: string, deviceId: string): TestDevice {
  const signing = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const k = kem.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return { userId, deviceId, signing, kemPublicKey: k.publicKey, kemSecret: k.secretKey };
}
const alicePhone = device('alice', 'alice-phone');
const aliceLaptop = device('alice', 'alice-laptop');
const bobPhone = device('bob', 'bob-phone');
const bobLaptop = device('bob', 'bob-laptop');
const mallory = device('mallory', 'mallory-phone');
const all = [alicePhone, aliceLaptop, bobPhone, bobLaptop, mallory];

// ---- This browser: which device it is, and whom it trusts ----
const state = vi.hoisted(() => ({
  me: null as null | { userId: string; deviceId: string },
  trusted: new Set<string>(),
  listeners: new Set<() => void>(),
}));
const byId = (deviceId: string) => all.find((d) => d.deviceId === deviceId)!;
const ownDevice = () => byId(state.me!.deviceId);

vi.mock('@/features/devices', () => ({
  getDevice: () => {
    if (!state.me) return null;
    const d = byId(state.me.deviceId);
    return { userId: d.userId, deviceId: d.deviceId, kemPublicKey: d.kemPublicKey };
  },
  keyFor: async (userId: string, deviceId: string) => {
    const d = all.find((x) => x.userId === userId && x.deviceId === deviceId);
    const own = state.me?.deviceId === deviceId;
    return d && (own || state.trusted.has(deviceId)) ? d.signing.publicKey : null;
  },
  // What a stored epoch is checked against: the same devices (a removed one is the other test's).
  historyKeyFor: async (userId: string, deviceId: string) => {
    const d = all.find((x) => x.userId === userId && x.deviceId === deviceId);
    const own = state.me?.deviceId === deviceId;
    return d && (own || state.trusted.has(deviceId)) ? d.signing.publicKey : null;
  },
  kemKeysOf: async (userId: string) =>
    all
      .filter(
        (d) =>
          d.userId === userId &&
          (state.trusted.has(d.deviceId) || d.deviceId === state.me?.deviceId),
      )
      .map((d) => ({ deviceId: d.deviceId, kemPublicKey: d.kemPublicKey })),
  signMessage: async (bytes: Uint8Array) =>
    sign.sign('message', bytes, ownDevice().signing.secretKey),
  kemDecapsulate: async (ct: Uint8Array) => kem.decapsulate(ct, ownDevice().kemSecret),
  onTrustChange: (fn: () => void) => {
    state.listeners.add(fn);
    return () => state.listeners.delete(fn);
  },
  onDeviceChange: () => () => {},
}));

// ---- The server ----
interface Row extends KeyEpochData {
  envelopes: Map<string, string>;
  recipientDeviceIds: string[];
}
const server = vi.hoisted(() => ({
  rows: [] as Row[],
  creates: 0,
  /** An attacker's hand in what's served: replaces the row the server would send. */
  serve: null as null | ((row: Row | undefined, asked: Record<string, unknown>) => unknown),
  /** Runs once, just before the next create is stored (another device getting there first). */
  beforeCreate: null as null | (() => Promise<void>),
}));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const forDevice = (row: Row) => ({
  ...row,
  envelope: row.envelopes.get(state.me!.deviceId) ?? null,
});

vi.mock('@/features/devices/api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/features/devices/api')>();
  return {
    ...original,
    call: async (doc: unknown, v: Record<string, any>) => {
      const me = state.me!;
      if (doc === KEY_EPOCH) {
        const row = server.rows.find(
          (r) =>
            r.conversationId === v.conversationId && r.userId === v.userId && r.number === v.number,
        );
        if (server.serve) return { keyEpoch: server.serve(row, v) };
        return { keyEpoch: row ? forDevice(row) : null };
      }
      if (doc === MY_KEY_EPOCH) {
        const mine = server.rows.filter(
          (r) => r.conversationId === v.conversationId && r.userId === me.userId,
        );
        const ready = mine.filter((r) => r.ready).sort((a, b) => b.number - a.number)[0];
        return {
          myKeyEpoch: {
            latest: ready ? forDevice(ready) : null,
            next: Math.max(0, ...mine.map((r) => r.number)) + 1,
          },
        };
      }
      if (doc === CREATE_KEY_EPOCH) {
        server.creates++;
        const first = server.beforeCreate;
        server.beforeCreate = null;
        await first?.();
        const taken = server.rows.some(
          (r) =>
            r.conversationId === v.conversationId &&
            r.userId === me.userId &&
            r.number === v.number,
        );
        if (taken) throw new original.DeviceError('That isn’t the next epoch', 'CONFLICT');
        const row: Row = {
          id: `e${server.rows.length + 1}`,
          conversationId: v.conversationId,
          userId: me.userId,
          number: v.number,
          creatorDeviceId: me.deviceId,
          announcement: v.announcement,
          signature: v.signature,
          envelope: null,
          ready: false,
          envelopes: new Map(),
          recipientDeviceIds: v.recipientDeviceIds,
        };
        server.rows.push(row);
        return { createKeyEpoch: forDevice(row) };
      }
      if (doc === ADD_KEY_ENVELOPES) {
        const row = server.rows.find((r) => r.id === v.epochId)!;
        for (const e of v.envelopes) row.envelopes.set(e.deviceId, e.envelope);
        row.ready = row.envelopes.size === row.recipientDeviceIds.length;
        return { addKeyEnvelopes: forDevice(row) };
      }
      throw new Error('unexpected call');
    },
  };
});

const { epochKey, sendingEpoch } = await import('./epochs');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

/** Switch to another browser: nothing opened carries over. */
async function as(d: TestDevice, trusts: TestDevice[]) {
  await runSignOutHooks();
  state.me = { userId: d.userId, deviceId: d.deviceId };
  state.trusted = new Set(trusts.map((t) => t.deviceId));
}
const trustChanged = () => state.listeners.forEach((l) => l());
const members = ['alice', 'bob'];

async function refusal(p: Promise<unknown>) {
  try {
    await p;
  } catch (err) {
    if (err instanceof EpochError) return err.code;
    throw err;
  }
  throw new Error('the attack succeeded');
}

/** An epoch put on the server by `maker`, in `ownerId`'s name, sealed to `to`. */
async function plant(maker: TestDevice, ownerId: string, number: number, to: TestDevice[]) {
  const made = await makeEpoch(
    { conversationId: 'chat', ownerId, epoch: number, creatorDeviceId: maker.deviceId },
    to,
    async (b) => sign.sign('message', b, maker.signing.secretKey),
  );
  const row: Row = {
    id: `p${server.rows.length + 1}`,
    conversationId: 'chat',
    userId: ownerId,
    number,
    creatorDeviceId: maker.deviceId,
    announcement: b64(made.announcement),
    signature: b64(made.signature),
    envelope: null,
    ready: true,
    envelopes: new Map(made.envelopes.map((e) => [e.deviceId, b64(e.envelope)])),
    recipientDeviceIds: made.envelopes.map((e) => e.deviceId),
  };
  server.rows.push(row);
  return { made, row };
}

beforeEach(() => {
  server.rows = [];
  server.creates = 0;
  server.serve = null;
  server.beforeCreate = null;
});

describe('sending', () => {
  it('makes one epoch, sealed to every trusted device, and every one of them opens it', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop]);
    const first = await sendingEpoch('chat', members);
    expect(first.epoch).toBe(1);
    expect(first.recipients.map((r) => r.deviceId).sort()).toEqual([
      'alice-laptop',
      'alice-phone',
      'bob-laptop',
      'bob-phone',
    ]);
    expect(await sendingEpoch('chat', members)).toBe(first); // reused, not made again
    expect(server.creates).toBe(1);

    const key = first.key.slice(); // switching browsers signs out, which wipes the opened keys
    for (const d of [aliceLaptop, bobPhone, bobLaptop]) {
      await as(d, [alicePhone]);
      expect((await epochKey('chat', 'alice', 1)).key).toEqual(key);
    }
    expect(first.key.every((b) => b === 0)).toBe(true); // wiped at sign-out
  });

  it('Alice’s laptop sends under the same key, while it would seal to the same devices', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone]);
    const phone = (await sendingEpoch('chat', members)).key.slice();
    await as(aliceLaptop, [alicePhone, bobPhone]);
    const laptop = await sendingEpoch('chat', members);
    expect(laptop.epoch).toBe(1);
    expect(laptop.key).toEqual(phone);
    expect(server.creates).toBe(1);
  });

  it('makes a new epoch when the devices change: added, approved here, or gone', async () => {
    await as(alicePhone, [bobPhone]);
    const one = await sendingEpoch('chat', members);
    state.trusted.add('bob-laptop'); // Bob's new laptop, approved here
    const two = await sendingEpoch('chat', members);
    expect(two.epoch).toBe(2);
    expect(two.recipients.map((r) => r.deviceId)).toContain('bob-laptop');
    expect(two.key).not.toEqual(one.key);
    state.trusted.delete('bob-laptop'); // rejected, or removed
    const three = await sendingEpoch('chat', members);
    expect(three.epoch).toBe(3);
    expect(three.recipients.map((r) => r.deviceId)).not.toContain('bob-laptop');
  });

  it('does not reuse an epoch made by its own user’s device that this browser doesn’t trust', async () => {
    // A device in Alice's name that this phone never approved made epoch 1, sealed to everyone.
    await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    await as(alicePhone, [bobPhone]);
    const mine = await sendingEpoch('chat', members);
    expect(mine.epoch).toBe(2);
    expect(mine.recipients.map((r) => r.deviceId)).not.toContain('alice-laptop');
  });

  it('losing a race for the number takes the winner’s epoch when it was sealed to the same devices', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone]);
    // Alice's laptop makes epoch 1 between this phone's look and its create.
    server.beforeCreate = async () => {
      await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    };
    const result = await sendingEpoch('chat', members);
    expect(server.creates).toBe(1); // the phone's one try, refused
    expect(result.creatorDeviceId).toBe('alice-laptop');
    expect(result.epoch).toBe(1);
  });

  it('losing a race to an epoch sealed to other devices makes the next one', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop]);
    server.beforeCreate = async () => {
      await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    };
    const result = await sendingEpoch('chat', members);
    expect(result.epoch).toBe(2);
    expect(result.creatorDeviceId).toBe('alice-phone');
  });
});

describe('attack: the server lies about epochs', () => {
  it('Mallory’s epoch served as Alice’s is refused: only Alice’s own trusted device may vouch', async () => {
    // Mallory is in the chat, and Bob trusts her phone. She makes an epoch in Alice's name.
    await plant(mallory, 'alice', 1, [bobPhone]);
    // The server says it's Mallory's row, made by her device, and adds her signing key beside it.
    server.serve = (row) => ({
      ...forDevice(row as Row),
      userId: 'mallory',
      signingKey: b64(mallory.signing.publicKey),
    });
    await as(bobPhone, [alicePhone, mallory]);
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('UNTRUSTED');
  });

  it('an epoch from a device Bob hasn’t approved waits, and opens once it’s approved', async () => {
    const { made } = await plant(aliceLaptop, 'alice', 1, [bobPhone]);
    await as(bobPhone, [alicePhone]); // Alice's laptop is pending here
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('UNTRUSTED');
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('UNTRUSTED'); // kept, no refetch storm
    state.trusted.add('alice-laptop');
    trustChanged();
    expect((await epochKey('chat', 'alice', 1)).key).toEqual(made.key);
  });

  it('another epoch, or another chat’s, served for the one asked for is refused', async () => {
    await plant(alicePhone, 'alice', 1, [bobPhone]);
    await as(bobPhone, [alicePhone]);
    server.serve = (_row, asked) => (asked.number === 2 ? forDevice(server.rows[0]!) : null);
    expect(await refusal(epochKey('chat', 'alice', 2))).toBe('PLACE');
    expect(await refusal(epochKey('chat', 'alice', 3))).toBe('MISSING');
  });

  it('a row that claims another maker than its announcement names is refused', async () => {
    await plant(alicePhone, 'alice', 1, [bobPhone]);
    await as(bobPhone, [alicePhone, aliceLaptop]);
    server.serve = (row) => ({ ...forDevice(row as Row), creatorDeviceId: 'alice-laptop' });
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('SIGNATURE');
  });
});
