// @vitest-environment node
import { kem, sign } from '@/lib/pqc';
import { ADD_KEY_ENVELOPES, CREATE_KEY_EPOCH, KEY_EPOCH, MY_KEY_EPOCH } from '@/lib/gql';
import type { HistoryOfferedEvent, HistoryRequestedEvent, KeyEpochData } from '@/lib/gql';
import { fromBase64 } from '@/features/devices/api';
import { makeEpoch, openHistoryEnvelope, sealHistoryEnvelope } from './epochKeys';
import { EpochError } from './epochErrors';

/**
 * Epoch keys in the browser (epochs.ts), against a server that lies. The server here is a fake that
 * keeps epochs like the real one (apps/server/src/services/epochs.ts), and the tests make it hand
 * out what an attacker would. The trust store is a fake too: which devices this browser trusts is
 * the test's to say. What must hold: an epoch is believed only on the word of a device this browser
 * trusts as the owner's own, and sending reuses an epoch only while it was sealed to exactly the
 * devices this browser would seal to now, among the people in the chat now, and is under a week old
 * with fewer than 1000 messages (step 7: rotation).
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
const caraPhone = device('cara', 'cara-phone');
const caraLaptop = device('cara', 'cara-laptop');
const davePhone = device('dave', 'dave-phone');
const all = [
  alicePhone,
  aliceLaptop,
  bobPhone,
  bobLaptop,
  mallory,
  caraPhone,
  caraLaptop,
  davePhone,
];

// ---- This browser: which device it is, and whom it trusts ----
const state = vi.hoisted(() => ({
  /** Devices removed, and when this browser learned it (ms). */
  removed: new Map<string, number>(),
  me: null as null | { userId: string; deviceId: string },
  trusted: new Set<string>(),
  /** Devices waiting for approval here, and own devices removed before this browser saw them. */
  pending: new Set<string>(),
  signedOut: new Set<string>(),
  /** deviceId → the key the founding device hands down for it (devices/vouch.ts), and asks. */
  vouched: new Map<string, Uint8Array>(),
  vouchAsks: [] as string[],
  listeners: new Set<() => void>(),
  /** What each `syncDevices` call was given, and how `kemKeysOf` was asked. */
  synced: [] as { userId: string; deviceIds: string[] }[][],
  kemFetches: 0,
  /** More trusted devices with KEM keys (no real keys: for counting only). */
  crowd: [] as { userId: string; deviceId: string; kemPublicKey: Uint8Array }[],
}));
const byId = (deviceId: string) => all.find((d) => d.deviceId === deviceId)!;
const ownDevice = () => byId(state.me!.deviceId);

vi.mock('@/features/devices', () => ({
  removedSince: async (_user: string, deviceId: string) => state.removed.get(deviceId),
  REMOVAL_SLACK_MS: 60 * 60_000,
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
  kemKeysOf: async (userId: string, { fetch = true }: { fetch?: boolean } = {}) => {
    if (fetch) state.kemFetches++;
    return [...all, ...state.crowd]
      .filter(
        (d) =>
          d.userId === userId &&
          (state.trusted.has(d.deviceId) || d.deviceId === state.me?.deviceId),
      )
      .map((d) => ({ deviceId: d.deviceId, kemPublicKey: d.kemPublicKey }));
  },
  syncDevices: async (lists: { userId: string; deviceIds: string[] }[]) => {
    state.synced.push(lists);
  },
  signMessage: async (bytes: Uint8Array) =>
    sign.sign('message', bytes, ownDevice().signing.secretKey),
  kemDecapsulate: async (ct: Uint8Array) => kem.decapsulate(ct, ownDevice().kemSecret),
  kemKeyFor: async (userId: string, deviceId: string) => {
    const d = all.find((x) => x.userId === userId && x.deviceId === deviceId);
    const own = state.me?.deviceId === deviceId;
    return d && (own || state.trusted.has(deviceId)) ? d.kemPublicKey : null;
  },
  onTrustChange: (fn: () => void) => {
    state.listeners.add(fn);
    return () => state.listeners.delete(fn);
  },
  onDeviceChange: () => () => {},
  standingOf: async (_user: string, deviceId: string) =>
    state.pending.has(deviceId)
      ? 'pending'
      : state.signedOut.has(deviceId)
        ? 'signed-out'
        : 'untrusted',
}));
vi.mock('@/features/devices/vouch', () => ({
  vouchedKeyFor: async (_user: string, deviceId: string) => {
    state.vouchAsks.push(deviceId);
    return state.vouched.get(deviceId) ?? null;
  },
}));

// ---- The server ----
interface Row extends KeyEpochData {
  envelopes: Map<string, string>;
  recipientDeviceIds: string[];
}
const server = vi.hoisted(() => ({
  rows: [] as Row[],
  creates: 0,
  /** Who is in the chat, as the server says at each send. */
  members: [] as string[],
  /** Messages stored under each epoch (by row id). */
  sent: new Map<string, number>(),
  /** An attacker's hand in what's served: replaces the row the server would send. */
  serve: null as null | ((row: Row | undefined, asked: Record<string, unknown>) => unknown),
  /** Runs once, just before the next create is stored (another device getting there first). */
  beforeCreate: null as null | (() => Promise<void>),
  /** History (step 11): whether a live helper answers requests at all, and what was asked/answered. */
  historyEnabled: false,
  historyRequests: [] as Record<string, any>[],
  historyAnswers: [] as Record<string, any>[],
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
            sent: ready ? (server.sent.get(ready.id) ?? 0) : 0,
            next: Math.max(0, ...mine.map((r) => r.number)) + 1,
            members: server.members,
            devices: server.members.map((userId) => ({
              userId,
              deviceIds: [...all, ...state.crowd]
                .filter((d) => d.userId === userId)
                .map((d) => d.deviceId),
            })),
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

// The history mutations run over the WebSocket (peer-bound), like media: the fake server answers
// them here, and by default no other device is online, so a request fails at once (as before
// step 11: the message reads "sent before this device").
vi.mock('@/features/media/wsRequest', async () => {
  const { REQUEST_HISTORY, SEND_HISTORY } = await import('@/lib/gql');
  return {
    wsRequest: async (doc: unknown, v: Record<string, any>) => {
      if (doc === REQUEST_HISTORY) {
        if (!server.historyEnabled) throw new Error('no other device is online');
        server.historyRequests.push(v);
        return { requestHistory: `h${server.historyRequests.length}` };
      }
      if (doc === SEND_HISTORY) {
        server.historyAnswers.push(v);
        return { sendHistory: true };
      }
      throw new Error('unexpected wsRequest');
    },
  };
});

const { epochKey, sendingEpoch, onHistoryOffered, onHistoryRequested } = await import('./epochs');
const { runSignOutHooks } = await import('@/lib/sessionHooks');

/** Switch to another browser: nothing opened carries over. */
async function as(d: TestDevice, trusts: Pick<TestDevice, 'deviceId'>[]) {
  await runSignOutHooks();
  state.me = { userId: d.userId, deviceId: d.deviceId };
  state.trusted = new Set(trusts.map((t) => t.deviceId));
  state.pending = new Set();
  state.signedOut = new Set();
  state.vouched = new Map();
  state.vouchAsks = [];
}
const trustChanged = () => state.listeners.forEach((l) => l());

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
async function plant(
  maker: TestDevice,
  ownerId: string,
  number: number,
  to: TestDevice[],
  issuedAt = Date.now(),
) {
  const made = await makeEpoch(
    { conversationId: 'chat', ownerId, epoch: number, creatorDeviceId: maker.deviceId },
    to,
    async (b) => sign.sign('message', b, maker.signing.secretKey),
    issuedAt,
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
  server.members = ['alice', 'bob'];
  server.sent = new Map();
  server.serve = null;
  server.beforeCreate = null;
  server.historyEnabled = false;
  server.historyRequests = [];
  server.historyAnswers = [];
  state.synced = [];
  state.kemFetches = 0;
  state.crowd = [];
  state.removed = new Map();
});

describe('sending', () => {
  it('makes one epoch, sealed to every trusted device, and every one of them opens it', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop]);
    const first = await sendingEpoch('chat');
    expect(first.epoch).toBe(1);
    expect(first.recipients.map((r) => r.deviceId).sort()).toEqual([
      'alice-laptop',
      'alice-phone',
      'bob-laptop',
      'bob-phone',
    ]);
    expect(await sendingEpoch('chat')).toBe(first); // reused, not made again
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
    const phone = (await sendingEpoch('chat')).key.slice();
    await as(aliceLaptop, [alicePhone, bobPhone]);
    const laptop = await sendingEpoch('chat');
    expect(laptop.epoch).toBe(1);
    expect(laptop.key).toEqual(phone);
    expect(server.creates).toBe(1);
  });

  it('makes a new epoch when the devices change: added, approved here, or gone', async () => {
    await as(alicePhone, [bobPhone]);
    const one = await sendingEpoch('chat');
    state.trusted.add('bob-laptop'); // Bob's new laptop, approved here
    const two = await sendingEpoch('chat');
    expect(two.epoch).toBe(2);
    expect(two.recipients.map((r) => r.deviceId)).toContain('bob-laptop');
    expect(two.key).not.toEqual(one.key);
    state.trusted.delete('bob-laptop'); // rejected, or removed
    const three = await sendingEpoch('chat');
    expect(three.epoch).toBe(3);
    expect(three.recipients.map((r) => r.deviceId)).not.toContain('bob-laptop');
  });

  it('does not reuse an epoch made by its own user’s device that this browser doesn’t trust', async () => {
    // A device in Alice's name that this phone never approved made epoch 1, sealed to everyone.
    await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    await as(alicePhone, [bobPhone]);
    const mine = await sendingEpoch('chat');
    expect(mine.epoch).toBe(2);
    expect(mine.recipients.map((r) => r.deviceId)).not.toContain('alice-laptop');
  });

  it('losing a race for the number takes the winner’s epoch when it was sealed to the same devices', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone]);
    // Alice's laptop makes epoch 1 between this phone's look and its create.
    server.beforeCreate = async () => {
      await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    };
    const result = await sendingEpoch('chat');
    expect(server.creates).toBe(1); // the phone's one try, refused
    expect(result.creatorDeviceId).toBe('alice-laptop');
    expect(result.epoch).toBe(1);
  });

  it('losing a race to an epoch sealed to other devices makes the next one', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop]);
    server.beforeCreate = async () => {
      await plant(aliceLaptop, 'alice', 1, [alicePhone, aliceLaptop, bobPhone]);
    };
    const result = await sendingEpoch('chat');
    expect(result.epoch).toBe(2);
    expect(result.creatorDeviceId).toBe('alice-phone');
  });
});

describe('sending, at scale (ultrareview of step 6)', () => {
  it('brings device lists up to date from the server’s ids in one go, not one request per member', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop]);
    await sendingEpoch('chat');
    await sendingEpoch('chat');
    expect(state.synced).toHaveLength(2); // once per send, with every member's list
    expect(state.synced[0]).toEqual([
      { userId: 'alice', deviceIds: ['alice-phone', 'alice-laptop'] },
      { userId: 'bob', deviceIds: ['bob-phone', 'bob-laptop'] },
    ]);
    expect(state.kemFetches).toBe(0); // no per-member fetch on top
  });

  it('a chat with more devices than one key can reach says so, and makes no epoch', async () => {
    state.crowd = Array.from({ length: 254 }, (_, i) => ({
      userId: 'bob',
      deviceId: `bob-${i}`,
      kemPublicKey: new Uint8Array(1568),
    }));
    await as(alicePhone, [aliceLaptop, bobPhone, bobLaptop, ...state.crowd]);
    const err = await sendingEpoch('chat').catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'TOO_MANY_DEVICES' });
    expect((err as Error).message).toMatch(/258 devices.*at most 256/);
    expect(server.creates).toBe(0);
  });
});

describe('a removed maker (code review of steps 6–8)', () => {
  it('what it made before the removal opens; what it says it made well after is refused', async () => {
    await as(bobPhone, [alicePhone]);
    const now = Date.now();
    await plant(alicePhone, 'alice', 1, [alicePhone, bobPhone], now);
    state.removed.set('alice-phone', now - 2 * 60 * 60_000); // removed two hours before
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('REMOVED');
    state.removed.set('alice-phone', now - 10 * 60_000); // within the slack: a clock a bit ahead
    trustChanged();
    expect((await epochKey('chat', 'alice', 1)).epoch).toBe(1);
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
    await as(bobPhone, [alicePhone]);
    state.pending.add('alice-laptop'); // Alice's laptop is pending here
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('PENDING');
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('PENDING'); // kept, no refetch storm
    state.pending.clear();
    state.trusted.add('alice-laptop');
    trustChanged();
    expect((await epochKey('chat', 'alice', 1)).key).toEqual(made.key);
  });

  it('an epoch from a device that isn’t waiting for approval is never called pending', async () => {
    // Unknown here, and not one of this browser's own account's devices: approving can't help.
    await plant(aliceLaptop, 'alice', 1, [bobPhone]);
    await as(bobPhone, [alicePhone]);
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('UNTRUSTED');
  });
});

describe('an epoch made by one of your own devices that was removed before this browser saw it', () => {
  it('reads as signed out while the founding device hasn’t handed its key down', async () => {
    // Bob's laptop made the epoch and was then signed out; Bob's phone never saw it.
    await plant(bobLaptop, 'bob', 1, [bobPhone, alicePhone]);
    await as(bobPhone, [alicePhone]);
    state.signedOut.add('bob-laptop');
    expect(await refusal(epochKey('chat', 'bob', 1))).toBe('SIGNED_OUT');
    expect(state.vouchAsks).toEqual(['bob-laptop']);
  });

  it('opens once the founding device hands the key down, and is still checked against it', async () => {
    const { made } = await plant(bobLaptop, 'bob', 1, [bobPhone, alicePhone]);
    await as(bobPhone, [alicePhone]);
    state.vouched.set('bob-laptop', bobLaptop.signing.publicKey);
    expect((await epochKey('chat', 'bob', 1)).key).toEqual(made.key);
  });

  it('attack: a key handed down for the removed device doesn’t make someone else’s epoch pass', async () => {
    // The server serves Mallory's epoch as the removed laptop's: the handed-down key refuses it.
    await plant(mallory, 'bob', 1, [bobPhone]);
    server.serve = (row) => ({ ...forDevice(row as Row), creatorDeviceId: 'bob-laptop' });
    await as(bobPhone, [alicePhone]);
    state.vouched.set('bob-laptop', bobLaptop.signing.publicKey);
    expect(await refusal(epochKey('chat', 'bob', 1))).toBe('SIGNATURE');
  });

  it('a removed device’s epoch announced well after its removal is still refused', async () => {
    const hour = 60 * 60_000;
    await plant(bobLaptop, 'bob', 1, [bobPhone], Date.now());
    await as(bobPhone, [alicePhone]);
    state.vouched.set('bob-laptop', bobLaptop.signing.publicKey);
    state.removed.set('bob-laptop', Date.now() - 3 * hour); // the time handed down with it
    expect(await refusal(epochKey('chat', 'bob', 1))).toBe('REMOVED');
  });

  it('a helper answering a history request, or a send, never asks for a key to be handed down', async () => {
    await plant(bobLaptop, 'bob', 1, [bobPhone]);
    await as(bobPhone, [alicePhone]);
    await sendingEpoch('chat').catch(() => undefined);
    expect(state.vouchAsks).toEqual([]);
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

const ids = (e: { recipients: { deviceId: string }[] }) =>
  e.recipients.map((r) => r.deviceId).sort();
const DAY = 24 * 60 * 60_000;

describe('rotation (step 7): one epoch per exact set of recipient devices, checked at every send', () => {
  afterEach(() => vi.useRealTimers());

  it('a removed member’s devices find no envelope in any later epoch, from anyone in the chat', async () => {
    server.members = ['alice', 'bob', 'cara'];
    await as(caraPhone, [alicePhone, bobPhone, bobLaptop]);
    expect(ids(await sendingEpoch('chat'))).toContain('bob-laptop');
    await as(alicePhone, [bobPhone, bobLaptop, caraPhone]);
    const one = await sendingEpoch('chat');
    expect(ids(one)).toEqual(['alice-phone', 'bob-laptop', 'bob-phone', 'cara-phone']);
    // Bob is removed. These browsers still trust his devices: only the chat's members changed, and
    // the server's list at the moment of sending is what counts.
    server.members = ['alice', 'cara'];
    const two = await sendingEpoch('chat');
    expect(two.epoch).toBe(2);
    expect(ids(two)).toEqual(['alice-phone', 'cara-phone']);
    state.trusted.add('cara-laptop'); // later changes still leave him out
    const three = await sendingEpoch('chat');
    expect(three.epoch).toBe(3);
    expect(ids(three)).not.toContain('bob-phone');
    // Every remaining member's key changes, since he held them all.
    await as(caraPhone, [alicePhone, bobPhone, bobLaptop]);
    expect(await sendingEpoch('chat')).toMatchObject({ epoch: 2 });
    for (const d of [bobPhone, bobLaptop]) {
      await as(d, [alicePhone, caraPhone]);
      expect((await epochKey('chat', 'alice', 1)).epoch).toBe(1); // what he had while in the chat
      for (const [owner, epoch] of [
        ['alice', 2],
        ['alice', 3],
        ['cara', 2],
      ] as const)
        expect(await refusal(epochKey('chat', owner, epoch))).toBe('NO_ENVELOPE');
    }
  });

  it('a new member’s device can’t open any epoch from before they joined', async () => {
    await as(alicePhone, [bobPhone, davePhone]);
    const before = await sendingEpoch('chat');
    expect(ids(before)).not.toContain('dave-phone');
    server.members = ['alice', 'bob', 'dave']; // Dave accepts an invite
    const after = await sendingEpoch('chat');
    expect(after.epoch).toBe(2);
    expect(ids(after)).toContain('dave-phone');
    await as(davePhone, [alicePhone]);
    expect(await refusal(epochKey('chat', 'alice', 1))).toBe('NO_ENVELOPE');
    expect((await epochKey('chat', 'alice', 2)).epoch).toBe(2);
  });

  it('a device rejected here gets no envelope for the next epoch', async () => {
    await as(alicePhone, [bobPhone, bobLaptop]);
    expect(ids(await sendingEpoch('chat'))).toContain('bob-laptop');
    state.trusted.delete('bob-laptop'); // rejected (kemKeysOf leaves it out: trust.test.ts)
    trustChanged();
    const two = await sendingEpoch('chat');
    expect(two.epoch).toBe(2);
    expect(ids(two)).toEqual(['alice-phone', 'bob-phone']);
    await as(bobLaptop, [alicePhone]);
    expect(await refusal(epochKey('chat', 'alice', 2))).toBe('NO_ENVELOPE');
  });

  it('a recipient removing a device gives every sender in the chat a new epoch', async () => {
    server.members = ['alice', 'bob', 'cara'];
    await as(alicePhone, [bobPhone, caraPhone, caraLaptop]);
    expect(ids(await sendingEpoch('chat'))).toContain('cara-laptop');
    await as(bobPhone, [alicePhone, caraPhone, caraLaptop]);
    expect(ids(await sendingEpoch('chat'))).toContain('cara-laptop');
    // Cara removes her laptop: no browser seals to it any more (the trust store drops it).
    for (const [d, trusts] of [
      [alicePhone, [bobPhone, caraPhone]],
      [bobPhone, [alicePhone, caraPhone]],
    ] as const) {
      await as(d, [...trusts]);
      const next = await sendingEpoch('chat');
      expect(next.epoch).toBe(2);
      expect(ids(next)).not.toContain('cara-laptop');
    }
    await as(caraLaptop, [alicePhone, bobPhone]);
    expect(await refusal(epochKey('chat', 'alice', 2))).toBe('NO_ENVELOPE');
    expect(await refusal(epochKey('chat', 'bob', 2))).toBe('NO_ENVELOPE');
  });

  it('a new epoch after a week, with nobody changed; not before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = new Date('2026-12-16T12:00:00Z').getTime();
    vi.setSystemTime(start);
    await as(alicePhone, [bobPhone]);
    const one = await sendingEpoch('chat');
    vi.setSystemTime(start + 7 * DAY - 60_000);
    expect(await sendingEpoch('chat')).toBe(one);
    vi.setSystemTime(start + 7 * DAY);
    const two = await sendingEpoch('chat');
    expect(two.epoch).toBe(2);
    expect(two.key).not.toEqual(one.key);
    expect(two.issuedAt).toBe(start + 7 * DAY);
  });

  it('fails: an epoch stamped a day or more ahead isn’t kept alive by its clock', async () => {
    // Alice's laptop, its clock a few hours fast: fine, used.
    await plant(
      aliceLaptop,
      'alice',
      1,
      [alicePhone, aliceLaptop, bobPhone],
      Date.now() + 3 * 3600_000,
    );
    await as(alicePhone, [aliceLaptop, bobPhone]);
    expect(await sendingEpoch('chat')).toMatchObject({ epoch: 1, creatorDeviceId: 'alice-laptop' });
    // Dated next month (a clock that's wrong, or a time made up to keep one key for good): replaced.
    await plant(
      aliceLaptop,
      'alice',
      2,
      [alicePhone, aliceLaptop, bobPhone],
      Date.now() + 30 * DAY,
    );
    expect(await sendingEpoch('chat')).toMatchObject({ epoch: 3, creatorDeviceId: 'alice-phone' });
  });

  it('a new epoch after 1000 messages under one, from all of the user’s devices together', async () => {
    await as(alicePhone, [bobPhone]);
    const one = await sendingEpoch('chat');
    const row = server.rows.find((r) => r.number === 1)!;
    server.sent.set(row.id, 999);
    expect(await sendingEpoch('chat')).toBe(one);
    server.sent.set(row.id, 1000);
    expect(await sendingEpoch('chat')).toMatchObject({ epoch: 2 });
  });

  it('after the server refused an epoch as replaced: the newer one, or a new one, never that one', async () => {
    await as(alicePhone, [aliceLaptop, bobPhone]);
    await sendingEpoch('chat');
    // The laptop made epoch 2, to the same devices: taken, not made again.
    await plant(aliceLaptop, 'alice', 2, [alicePhone, aliceLaptop, bobPhone]);
    const creates = server.creates;
    expect(await sendingEpoch('chat', { after: 1 })).toMatchObject({
      epoch: 2,
      creatorDeviceId: 'alice-laptop',
    });
    expect(server.creates).toBe(creates);
    // Epoch 2 refused too, yet still served as the latest (a lagging or lying server): a new one.
    expect(await sendingEpoch('chat', { after: 2 })).toMatchObject({ epoch: 3 });
  });

  it('two of Alice’s devices that trust differently trade new epochs: a cost in envelopes, never a lost message', async () => {
    // The phone approved Bob's laptop; the laptop hasn't yet. Neither may seal to the other's view.
    const phoneView = [aliceLaptop, bobPhone, bobLaptop];
    const laptopView = [alicePhone, bobPhone];
    const made: { epoch: number; key: Uint8Array; to: string[] }[] = [];
    for (let turn = 0; turn < 4; turn++) {
      const [d, view] = turn % 2 ? [aliceLaptop, laptopView] : [alicePhone, phoneView];
      await as(d, view);
      const e = await sendingEpoch('chat');
      made.push({ epoch: e.epoch, key: e.key.slice(), to: ids(e) });
    }
    // Every turn is a new epoch (the accepted cost: no trust syncing between a user's devices)…
    expect(made.map((m) => m.epoch)).toEqual([1, 2, 3, 4]);
    expect(server.creates).toBe(4);
    // …each sealed only to what its maker trusts…
    expect(made[0]!.to).toContain('bob-laptop');
    expect(made[1]!.to).not.toContain('bob-laptop');
    // …and every one opens on every device it was sealed to.
    for (const m of made)
      for (const d of [alicePhone, aliceLaptop, bobPhone]) {
        await as(d, [alicePhone, aliceLaptop]);
        expect((await epochKey('chat', 'alice', m.epoch)).key).toEqual(m.key);
      }
    // Once the laptop approves Bob's laptop too, they agree and the trading stops.
    await as(aliceLaptop, [alicePhone, bobPhone, bobLaptop]);
    const agreed = await sendingEpoch('chat');
    await as(alicePhone, phoneView);
    expect(await sendingEpoch('chat')).toMatchObject({ epoch: agreed.epoch });
    expect(server.creates).toBe(5);
  });
});

describe('history on a new device (step 11)', () => {
  const offer = (over: Partial<HistoryOfferedEvent> = {}): HistoryOfferedEvent => ({
    __typename: 'HistoryOffered',
    requestId: 'h1',
    conversationId: 'chat',
    ownerId: 'alice',
    epoch: 1,
    envelope: '',
    signature: '',
    fromUserId: 'bob',
    fromPeerId: 'peer',
    fromDeviceId: 'bob-phone',
    ...over,
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  /** Bob's phone answers for Bob's laptop: the real re-wrap and signature over a key. */
  const answer = (key: Uint8Array) =>
    sealHistoryEnvelope(
      { conversationId: 'chat', ownerId: 'alice', epoch: 1, creatorDeviceId: 'alice-phone' },
      'bob-phone',
      { userId: 'bob', deviceId: 'bob-laptop', kemPublicKey: bobLaptop.kemPublicKey },
      key,
      async (b) => sign.sign('message', b, bobPhone.signing.secretKey),
    );

  it('a new device reads the past from one of its own devices’ signed answer', async () => {
    server.historyEnabled = true;
    const { made } = await plant(alicePhone, 'alice', 1, [bobPhone]); // sealed to Bob's phone only
    await as(bobLaptop, [alicePhone, bobPhone]); // the new laptop trusts Alice and Bob's phone
    const p = epochKey('chat', 'alice', 1);
    await tick();
    expect(server.historyRequests).toEqual([{ conversationId: 'chat', ownerId: 'alice', epoch: 1 }]);
    const { envelope, signature } = await answer(made.key);
    await onHistoryOffered(offer({ envelope: b64(envelope), signature: b64(signature) }));
    expect((await p).key).toEqual(made.key);
  });

  it('fails: an answer holding a key the maker never committed to is ignored, and a good one still opens', async () => {
    server.historyEnabled = true;
    const { made } = await plant(alicePhone, 'alice', 1, [bobPhone]);
    await as(bobLaptop, [alicePhone, bobPhone]);
    const p = epochKey('chat', 'alice', 1);
    await tick();
    // A signed answer from a trusted own device, but with a key Alice never committed to: ignored.
    const wrong = crypto.getRandomValues(new Uint8Array(made.key.length));
    const bad = await answer(wrong);
    await onHistoryOffered(offer({ envelope: b64(bad.envelope), signature: b64(bad.signature) }));
    // The honest answer still opens it.
    const good = await answer(made.key);
    await onHistoryOffered(offer({ envelope: b64(good.envelope), signature: b64(good.signature) }));
    expect((await p).key).toEqual(made.key);
  });

  it('fails: an answer for another epoch, or from another account, is ignored', async () => {
    server.historyEnabled = true;
    const { made } = await plant(alicePhone, 'alice', 1, [bobPhone]);
    await as(bobLaptop, [alicePhone, bobPhone]);
    const p = epochKey('chat', 'alice', 1);
    await tick();
    const good = await answer(made.key);
    await onHistoryOffered(
      offer({ epoch: 2, envelope: b64(good.envelope), signature: b64(good.signature) }),
    );
    await onHistoryOffered(
      offer({ fromUserId: 'mallory', envelope: b64(good.envelope), signature: b64(good.signature) }),
    );
    await onHistoryOffered(offer({ envelope: b64(good.envelope), signature: b64(good.signature) }));
    expect((await p).key).toEqual(made.key);
  });

  it('a helper re-wraps for its own trusted device, and only when it holds the key', async () => {
    const { made } = await plant(alicePhone, 'alice', 1, [bobPhone]);
    await as(bobPhone, [alicePhone, bobLaptop]); // the phone trusts the new laptop
    const request = (over: Partial<HistoryRequestedEvent> = {}): HistoryRequestedEvent => ({
      __typename: 'HistoryRequested',
      requestId: 'h1',
      conversationId: 'chat',
      ownerId: 'alice',
      epoch: 1,
      fromUserId: 'bob',
      fromPeerId: 'peer-laptop',
      fromDeviceId: 'bob-laptop',
      ...over,
    });
    await onHistoryRequested(request());
    expect(server.historyAnswers).toHaveLength(1);
    const input = server.historyAnswers[0]!.input;
    expect(input.toPeerId).toBe('peer-laptop');
    const key = await openHistoryEnvelope(
      { conversationId: 'chat', ownerId: 'alice', epoch: 1, creatorDeviceId: 'alice-phone' },
      'bob-phone',
      { userId: 'bob', deviceId: 'bob-laptop' },
      fromBase64(input.envelope),
      fromBase64(input.signature),
      bobPhone.signing.publicKey,
      async (ct) => kem.decapsulate(ct, bobLaptop.kemSecret),
    );
    expect(key).toEqual(made.key);

    // A device the phone doesn't trust: no answer at all.
    server.historyAnswers = [];
    await as(bobPhone, [alicePhone]);
    await onHistoryRequested(request({ requestId: 'h2' }));
    expect(server.historyAnswers).toHaveLength(0);

    // An epoch this device can't open either: no answer.
    await as(bobPhone, [alicePhone, bobLaptop]);
    await onHistoryRequested(request({ requestId: 'h3', epoch: 9 }));
    expect(server.historyAnswers).toHaveLength(0);
  });
});
