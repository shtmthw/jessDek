// @vitest-environment node
import { kem, sign, transcriptHash } from '@/lib/pqc';
import {
  decodeAnnouncement,
  encodeAnnouncement,
  ENVELOPE_BYTES,
  epochCommitment,
  EpochError,
  makeEpoch,
  openEnvelope,
  openEpoch,
  sealEnvelope,
  type EpochFailure,
  type EpochPlace,
  type NewEpoch,
  type StoredEpoch,
} from './epochKeys';

/**
 * Epoch keys (CRYPTO.md §3, message encryption step 3), attacked. A malicious server stores and
 * hands out every announcement and envelope, and a malicious member can sign what they like with
 * their own device key. Each attack must end in a refusal naming the check that caught it; each
 * has a control showing the honest version opens, so a refusal is the defence's doing.
 */

interface TestDevice {
  userId: string;
  deviceId: string;
  signing: { publicKey: Uint8Array; secretKey: Uint8Array };
  kemPublicKey: Uint8Array;
  decapsulate: (ct: Uint8Array) => Promise<Uint8Array>;
}

function device(userId: string, deviceId: string): TestDevice {
  const signing = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
  const { publicKey, secretKey } = kem.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return {
    userId,
    deviceId,
    signing,
    kemPublicKey: publicKey,
    decapsulate: async (ct) => kem.decapsulate(ct, secretKey),
  };
}

const alicePhone = device('alice', 'alice-phone');
const aliceLaptop = device('alice', 'alice-laptop');
const bobPhone = device('bob', 'bob-phone');
const bobLaptop = device('bob', 'bob-laptop');
const mallory = device('mallory', 'mallory-phone');
const everyone = [alicePhone, aliceLaptop, bobPhone, bobLaptop];

const place: EpochPlace = {
  conversationId: 'chat-1',
  ownerId: 'alice',
  epoch: 1,
  creatorDeviceId: 'alice-phone',
};
const signerOf = (d: TestDevice) => async (bytes: Uint8Array) =>
  sign.sign('message', bytes, d.signing.secretKey);

let epoch: NewEpoch;
beforeAll(async () => {
  epoch = await makeEpoch(place, everyone, signerOf(alicePhone));
});

const storedFor = (made: NewEpoch, d: TestDevice): StoredEpoch => ({
  announcement: made.announcement,
  signature: made.signature,
  envelope: made.envelopes.find((e) => e.deviceId === d.deviceId)?.envelope ?? null,
});
const openAs = (
  d: TestDevice,
  stored: StoredEpoch,
  {
    expected = place,
    makerKey = alicePhone.signing.publicKey as Uint8Array | null,
  }: { expected?: EpochPlace; makerKey?: Uint8Array | null } = {},
) => openEpoch(expected, stored, makerKey, d, d.decapsulate);

async function refusal(p: Promise<unknown>): Promise<EpochFailure> {
  try {
    await p;
  } catch (err) {
    if (err instanceof EpochError) return err.code;
    throw err;
  }
  throw new Error('the attack succeeded');
}

describe('control: an honest epoch', () => {
  it('opens on every recipient device, to the same key', async () => {
    for (const d of everyone) {
      const { key, announcement } = await openAs(d, storedFor(epoch, d));
      expect(key).toEqual(epoch.key);
      expect(announcement.recipients.map((r) => r.deviceId)).toEqual(
        everyone.map((x) => x.deviceId),
      );
    }
  });

  it('every envelope is 1725 bytes, and the announcement round-trips', () => {
    for (const e of epoch.envelopes) expect(e.envelope.length).toBe(ENVELOPE_BYTES);
    expect(ENVELOPE_BYTES).toBe(1725);
    expect(encodeAnnouncement(decodeAnnouncement(epoch.announcement))).toEqual(epoch.announcement);
  });
});

describe('attack: the server moves envelopes', () => {
  it('Bob’s phone’s envelope handed to Bob’s laptop doesn’t open', async () => {
    const swapped = {
      ...storedFor(epoch, bobLaptop),
      envelope: storedFor(epoch, bobPhone).envelope,
    };
    expect(await refusal(openAs(bobLaptop, swapped))).toBe('ENVELOPE');
  });

  it('a device that isn’t listed gets nothing, even with someone’s envelope', async () => {
    const stored = { ...storedFor(epoch, bobPhone) };
    expect(await refusal(openAs(mallory, stored))).toBe('NO_ENVELOPE');
    expect(await refusal(openAs(bobPhone, { ...stored, envelope: null }))).toBe('NO_ENVELOPE');
  });

  it('an envelope from another epoch, or another owner, doesn’t open', async () => {
    const two = await makeEpoch({ ...place, epoch: 2 }, everyone, signerOf(alicePhone));
    const moved = { ...storedFor(two, bobPhone), envelope: storedFor(epoch, bobPhone).envelope };
    expect(await refusal(openAs(bobPhone, moved, { expected: { ...place, epoch: 2 } }))).toBe(
      'ENVELOPE',
    );
  });

  it('an epoch asked for as another place is refused, even with a good signature', async () => {
    for (const expected of [
      { ...place, epoch: 2 },
      { ...place, conversationId: 'chat-2' },
      { ...place, ownerId: 'bob' },
      { ...place, creatorDeviceId: 'alice-laptop' },
    ])
      expect(await refusal(openAs(bobPhone, storedFor(epoch, bobPhone), { expected }))).toBe(
        'PLACE',
      );
  });

  it('a changed byte of the announcement or signature fails the signature', async () => {
    const stored = storedFor(epoch, bobPhone);
    const announcement = stored.announcement.slice();
    announcement[40]! ^= 1;
    expect(await refusal(openAs(bobPhone, { ...stored, announcement }))).toBe('SIGNATURE');
    const signature = stored.signature.slice();
    signature[0]! ^= 1;
    expect(await refusal(openAs(bobPhone, { ...stored, signature }))).toBe('SIGNATURE');
  });
});

describe('attack: who signs', () => {
  it('a maker this browser doesn’t trust (unknown, pending, rejected) is refused first', async () => {
    expect(await refusal(openAs(bobPhone, storedFor(epoch, bobPhone), { makerKey: null }))).toBe(
      'UNTRUSTED',
    );
  });

  it('Mallory signs an epoch in Alice’s name: it fails against Alice’s real key', async () => {
    const forged = await makeEpoch(place, everyone, signerOf(mallory));
    expect(await refusal(openAs(bobPhone, storedFor(forged, bobPhone)))).toBe('SIGNATURE');
    // The key Mallory would like us to use instead isn't ours to pick: only the trust store's.
  });

  it('an announcement signed in another job’s context (media, KEM key) is refused', async () => {
    for (const context of ['media', 'kem-key'] as const) {
      const signature = sign.sign(context, epoch.announcement, alicePhone.signing.secretKey);
      const stored = { ...storedFor(epoch, bobPhone), signature };
      expect(await refusal(openAs(bobPhone, stored))).toBe('SIGNATURE');
    }
  });

  it('a signed announcement with trailing bytes, or a device listed twice, is malformed', async () => {
    const withTail = new Uint8Array([...epoch.announcement, 0, 0, 0, 0]);
    const signed = {
      ...storedFor(epoch, bobPhone),
      announcement: withTail,
      signature: sign.sign('message', withTail, alicePhone.signing.secretKey),
    };
    expect(await refusal(openAs(bobPhone, signed))).toBe('MALFORMED');

    const a = decodeAnnouncement(epoch.announcement);
    const twice = encodeAnnouncement({ ...a, recipients: [...a.recipients, a.recipients[2]!] });
    const signedTwice = {
      ...storedFor(epoch, bobPhone),
      announcement: twice,
      signature: sign.sign('message', twice, alicePhone.signing.secretKey),
    };
    expect(await refusal(openAs(bobPhone, signedTwice))).toBe('MALFORMED');
  });
});

describe('attack: a dishonest sender (with a valid device key)', () => {
  /** Alice's phone announces one key, but seals another to `victim`, and signs it all. */
  async function twoKeys(victim: TestDevice) {
    const shown = crypto.getRandomValues(new Uint8Array(32));
    const other = crypto.getRandomValues(new Uint8Array(32));
    const envelopes = await Promise.all(
      everyone.map(async (d) => ({
        d,
        envelope: await sealEnvelope(place, d, d === victim ? other : shown),
      })),
    );
    const announcement = encodeAnnouncement({
      ...place,
      issuedAt: 1,
      commitment: epochCommitment(shown, place),
      recipients: envelopes.map(({ d, envelope }) => ({
        userId: d.userId,
        deviceId: d.deviceId,
        envelopeHash: transcriptHash(envelope),
      })),
    });
    const signature = sign.sign('message', announcement, alicePhone.signing.secretKey);
    const storedFor2 = (d: TestDevice): StoredEpoch => ({
      announcement,
      signature,
      envelope: envelopes.find((e) => e.d === d)!.envelope,
    });
    return { shown, storedFor: storedFor2 };
  }

  it('gives two members different keys for one epoch: the commitment catches it', async () => {
    const { shown, storedFor: stored } = await twoKeys(bobLaptop);
    expect((await openAs(bobPhone, stored(bobPhone))).key).toEqual(shown); // control
    expect(await refusal(openAs(bobLaptop, stored(bobLaptop)))).toBe('COMMITMENT');
  });

  it('an envelope that isn’t the announced one is refused, even if it opens', async () => {
    // Made by the real maker, for the right device and place, but not the one it signed.
    const unannounced = await sealEnvelope(place, bobPhone, epoch.key);
    const stored = { ...storedFor(epoch, bobPhone), envelope: unannounced };
    expect(await openEnvelope(place, bobPhone, unannounced, bobPhone.decapsulate)).toEqual(
      epoch.key,
    ); // control: it does open
    expect(await refusal(openAs(bobPhone, stored))).toBe('ENVELOPE');
  });

  it('an envelope opens only under its own binding: device, epoch, owner, chat and maker', async () => {
    const envelope = storedFor(epoch, bobPhone).envelope!;
    await expect(openEnvelope(place, bobPhone, envelope, bobPhone.decapsulate)).resolves.toEqual(
      epoch.key,
    ); // control
    for (const [other, as] of [
      [{ ...place, epoch: 2 }, bobPhone],
      [{ ...place, ownerId: 'bob' }, bobPhone],
      [{ ...place, conversationId: 'chat-2' }, bobPhone],
      [{ ...place, creatorDeviceId: 'alice-laptop' }, bobPhone],
      // Bob's phone's own KEM key, but the binding names another of his devices.
      [place, { ...bobPhone, deviceId: 'bob-laptop' }],
    ] as const)
      await expect(openEnvelope(other, as, envelope, as.decapsulate)).rejects.toThrow();
  });
});

describe('the format', () => {
  it('refuses epochs it can’t make honestly', async () => {
    await expect(
      makeEpoch({ ...place, epoch: 0 }, everyone, signerOf(alicePhone)),
    ).rejects.toThrow();
    await expect(makeEpoch(place, [], signerOf(alicePhone))).rejects.toThrow();
    await expect(makeEpoch(place, [bobPhone, bobPhone], signerOf(alicePhone))).rejects.toThrow();
  });
});
