// @vitest-environment node
import { kem, sign } from '@/lib/pqc';
import {
  EpochError,
  makeEpoch,
  matchesCommitment,
  openHistoryEnvelope,
  sealHistoryEnvelope,
  verifyAnnouncement,
  type EpochFailure,
  type EpochPlace,
} from './epochKeys';

/**
 * History envelopes (CRYPTO.md §3, message encryption step 11), attacked. One of a member's own
 * trusted devices that holds an epoch key re-wraps it for another device of theirs and signs the
 * envelope. The receiving device accepts it only from a trusted own device, and checks the key
 * against the commitment the epoch's original sender signed; each attack must fail, and each has a
 * control showing the honest version opens.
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
const bobPhone = device('bob', 'bob-phone');
const bobLaptop = device('bob', 'bob-laptop');
const bobTablet = device('bob', 'bob-tablet');
const mallory = device('mallory', 'mallory-phone');

const chat = 'chat';
const place = (epoch = 1): EpochPlace => ({
  conversationId: chat,
  ownerId: 'alice',
  epoch,
  creatorDeviceId: 'alice-phone',
});
const me = (d: TestDevice) => ({ userId: d.userId, deviceId: d.deviceId });
const asRecipient = (d: TestDevice) => ({
  userId: d.userId,
  deviceId: d.deviceId,
  kemPublicKey: d.kemPublicKey,
});
const signWith = (d: TestDevice) => (bytes: Uint8Array) =>
  Promise.resolve(sign.sign('message', bytes, d.signing.secretKey));

/** Alice makes epoch 1, sealed to whoever the test names; returns its key and announcement. */
async function makeTo(...recipients: TestDevice[]) {
  return makeEpoch(place(), recipients.map(asRecipient), signWith(alicePhone));
}

async function refusal(p: Promise<unknown>): Promise<EpochFailure> {
  try {
    await p;
  } catch (err) {
    if (err instanceof EpochError) return err.code;
    throw err;
  }
  throw new Error('the attack succeeded');
}

describe('attack: history envelopes (step 11)', () => {
  it('control: an own device’s signed re-wrap opens on the new device, and matches the commitment', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(bobPhone),
    );
    const key = await openHistoryEnvelope(
      place(),
      'bob-phone',
      me(bobLaptop),
      envelope,
      signature,
      bobPhone.signing.publicKey,
      bobLaptop.decapsulate,
    );
    expect(key).toEqual(made.key);
    const announcement = verifyAnnouncement(
      place(),
      { announcement: made.announcement, signature: made.signature },
      alicePhone.signing.publicKey,
    );
    expect(matchesCommitment(key, place(), announcement)).toBe(true);
  });

  it('fails: an envelope for another recipient doesn’t open (the binding includes the device)', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(bobPhone),
    );
    // Opened as the tablet: the binding differs, so the signature check fails first.
    expect(
      await refusal(
        openHistoryEnvelope(
          place(),
          'bob-phone',
          me(bobTablet),
          envelope,
          signature,
          bobPhone.signing.publicKey,
          bobTablet.decapsulate,
        ),
      ),
    ).toBe('SIGNATURE');
  });

  it('fails: re-wrapped for another epoch, chat, owner or maker doesn’t open', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(bobPhone),
    );
    for (const moved of [
      place(2),
      { ...place(), conversationId: 'other' },
      { ...place(), ownerId: 'mallory' },
      { ...place(), creatorDeviceId: 'bob-phone' },
    ] as EpochPlace[]) {
      expect(
        await refusal(
          openHistoryEnvelope(
            moved,
            'bob-phone',
            me(bobLaptop),
            envelope,
            signature,
            bobPhone.signing.publicKey,
            bobLaptop.decapsulate,
          ),
        ),
      ).toBe('SIGNATURE');
    }
  });

  it('fails: an answerer this browser doesn’t trust (no key) is refused', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(bobPhone),
    );
    expect(
      await refusal(
        openHistoryEnvelope(
          place(),
          'bob-phone',
          me(bobLaptop),
          envelope,
          signature,
          null,
          bobLaptop.decapsulate,
        ),
      ),
    ).toBe('UNTRUSTED');
  });

  it('fails: a forged signature (another device’s key) is refused', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(mallory), // Mallory signs, but we check it against Bob's phone's key
    );
    expect(
      await refusal(
        openHistoryEnvelope(
          place(),
          'bob-phone',
          me(bobLaptop),
          envelope,
          signature,
          bobPhone.signing.publicKey,
          bobLaptop.decapsulate,
        ),
      ),
    ).toBe('SIGNATURE');
  });

  it('fails: a well-signed envelope holding the wrong key fails the commitment check', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const wrong = crypto.getRandomValues(new Uint8Array(made.key.length));
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      wrong, // Bob's phone hands over a key that isn't the one Alice committed to
      signWith(bobPhone),
    );
    const key = await openHistoryEnvelope(
      place(),
      'bob-phone',
      me(bobLaptop),
      envelope,
      signature,
      bobPhone.signing.publicKey,
      bobLaptop.decapsulate,
    );
    const announcement = verifyAnnouncement(
      place(),
      { announcement: made.announcement, signature: made.signature },
      alicePhone.signing.publicKey,
    );
    expect(key).toEqual(wrong);
    expect(matchesCommitment(key, place(), announcement)).toBe(false);
  });

  it('fails: an envelope of the wrong length, or bytes that aren’t the envelope, are refused', async () => {
    const made = await makeTo(bobPhone, alicePhone);
    const { envelope, signature } = await sealHistoryEnvelope(
      place(),
      'bob-phone',
      asRecipient(bobLaptop),
      made.key,
      signWith(bobPhone),
    );
    // Signed for this exact envelope, but handed over truncated: the signature no longer matches.
    const short = envelope.subarray(0, envelope.length - 1);
    expect(
      await refusal(
        openHistoryEnvelope(
          place(),
          'bob-phone',
          me(bobLaptop),
          short,
          signature,
          bobPhone.signing.publicKey,
          bobLaptop.decapsulate,
        ),
      ),
    ).toBe('SIGNATURE');
  });
});
