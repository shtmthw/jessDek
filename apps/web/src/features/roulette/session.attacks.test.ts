// @vitest-environment node
import { isOutdated, resetOutdated } from '@/lib/outdated';
import { kdf, kem, messageCipher, transcriptHash, encodeFields } from '@/lib/pqc';
import { encodePadded } from '../messages/payload';
import {
  frameAad,
  frameNonce,
  HANDSHAKE_BYTES,
  matchKey,
  MAX_TEXT,
  openMatch,
  ROULETTE_VERSION,
  type FailCode,
  type Match,
  type Seat,
} from './session';

/**
 * Fail checks for Roulette's encryption (CRYPTO.md §5). The server carries every frame, so here it is
 * the attacker: it may read, change, drop, repeat, reorder and make up frames, and each attack must
 * FAIL. Controls show that the same steps work for someone who holds the key.
 *
 * One attack succeeds, by design, and is written down as such: the handshake is unsigned, so a
 * server that runs its own handshake with each side reads everything (CRYPTO.md §4).
 */

interface Side {
  match: Match;
  /** Frames this side put on the wire, in order. */
  sent: Uint8Array[];
  opened: boolean;
  got: [string, string][];
  failed: FailCode | null;
}

function side(matchId: string, seat: Seat): Side {
  const s: Side = {
    match: null as unknown as Match,
    sent: [],
    opened: false,
    got: [],
    failed: null,
  };
  s.match = openMatch(matchId, seat, {
    send: (frame) => void s.sent.push(frame.slice()),
    onOpen: () => (s.opened = true),
    onFrame: (kind, body) => void s.got.push([kind, body]),
    onFail: (code) => {
      expect(s.failed).toBeNull(); // at most once
      s.failed = code;
    },
  });
  return s;
}

const give = (to: Side, frame: Uint8Array) => to.match.receive(frame.slice().buffer as ArrayBuffer);
/** Waits until `s` has sent `n` frames. */
const sentBy = (s: Side, n: number) => expect.poll(() => s.sent.length).toBe(n);
const settle = () => new Promise((r) => setTimeout(r, 30));
const flip = (frame: Uint8Array, at: number) => {
  const out = frame.slice();
  out[at]! ^= 1;
  return out;
};

const MATCH = '5c9f1a52-6c0e-4c53-9a0e-2b7c3a1d4e5f';

/** A match with the handshake done, all frames kept. */
async function opened(matchId = MATCH) {
  const a = side(matchId, 'a');
  const b = side(matchId, 'b');
  give(b, a.sent[0]!);
  await sentBy(b, 1);
  give(a, b.sent[0]!);
  await sentBy(a, 2);
  give(b, a.sent[1]!);
  await expect.poll(() => a.opened && b.opened).toBe(true);
  return { a, b };
}

afterEach(resetOutdated);

describe('a Roulette match, honestly', () => {
  it('agrees a key in three frames and carries text both ways', async () => {
    const { a, b } = await opened();
    expect(a.sent[0]).toHaveLength(HANDSHAKE_BYTES);
    expect(b.sent[0]).toHaveLength(HANDSHAKE_BYTES);
    expect([a.sent[0]![0], b.sent[0]![0]]).toEqual([1, 2]);
    a.match.send('text', 'hello');
    a.match.send('typing', '');
    b.match.send('text', '👋🏽 hé\uFEFF');
    await sentBy(a, 4);
    await sentBy(b, 2);
    give(b, a.sent[2]!);
    give(b, a.sent[3]!);
    give(a, b.sent[1]!);
    await expect.poll(() => b.got.length + a.got.length).toBe(3);
    expect(b.got).toEqual([
      ['text', 'hello'],
      ['typing', ''],
    ]);
    expect(a.got).toEqual([['text', '👋🏽 hé\uFEFF']]);
  });

  it('fits 500 characters of any text in the server’s 2 KiB frame, and hides short from shorter', async () => {
    const { a, b } = await opened();
    const longest = '€'.repeat(MAX_TEXT); // three bytes each: the most a UTF-16 unit takes
    a.match.send('text', longest);
    a.match.send('text', 'k');
    a.match.send('typing', '');
    a.match.send('game', '{"t":"move","v":3}');
    await sentBy(a, 6);
    expect(a.sent[2]).toHaveLength(1536 + 16);
    expect(a.sent.slice(3).map((f) => f.length)).toEqual([272, 272, 272]);
    give(b, a.sent[2]!);
    await expect.poll(() => b.got[0]?.[1]).toBe(longest);
    expect(() => a.match.send('text', longest + 'x')).toThrow(RangeError);
    expect(() => a.match.send('text', '  ')).toThrow(RangeError);
  });

  it('sends nothing before it’s open, and nothing after it’s closed', async () => {
    const early = side(MATCH, 'b');
    early.match.send('text', 'too soon');
    await settle();
    expect(early.sent).toEqual([]);
    const { a, b } = await opened();
    a.match.send('text', 'on its way');
    a.match.close();
    a.match.send('text', 'late');
    give(a, b.sent[0]!);
    await settle();
    expect(a.sent).toHaveLength(2);
    expect(a.failed).toBeNull();
  });

  it('makes a new key for every match', async () => {
    const one = await opened();
    const two = await opened(); // even under the same id
    expect(one.a.sent[0]).not.toEqual(two.a.sent[0]);
    give(two.b, one.a.sent[1]!);
    await expect.poll(() => two.b.failed).toBe('FRAME');
  });
});

describe('attack: read a match from the server', () => {
  it('fails: finding the text in anything that was sent', async () => {
    const { a } = await opened();
    a.match.send('text', 'meet me at the fountain');
    await sentBy(a, 3);
    for (const f of a.sent) expect(Buffer.from(f).includes('fountain')).toBe(false);
  });

  it('fails: opening it with a key made from everything the server saw', async () => {
    const { a, b } = await opened();
    a.match.send('text', 'secret');
    await sentBy(a, 3);
    const [hello, accept] = [a.sent[0]!, b.sent[0]!];
    const openWith = async (shared: Uint8Array) =>
      (await messageCipher(matchKey(MATCH, shared, hello, accept))).open(
        frameNonce('a', 1n),
        a.sent[2]!,
        frameAad(MATCH, 'a', 1n),
      );
    await expect(openWith(new Uint8Array(32))).rejects.toThrow();
    await expect(openWith(accept.slice(2, 34))).rejects.toThrow();
    const own = kem.encapsulate(hello.subarray(2)); // its own secret for a's key: not b's
    await expect(openWith(own.sharedSecret)).rejects.toThrow();
  });

  it('control: whoever holds the shared secret does open it, with exactly this key, nonce and AAD', async () => {
    // The server as a's partner: the honest protocol, spelled out from CRYPTO.md §5.
    const a = side(MATCH, 'a');
    const hello = a.sent[0]!;
    const { cipherText, sharedSecret } = kem.encapsulate(hello.subarray(2));
    const accept = new Uint8Array([2, ROULETTE_VERSION, ...cipherText]);
    give(a, accept);
    await sentBy(a, 2);
    const key = kdf(
      'roulette',
      sharedSecret,
      transcriptHash(encodeFields('jessdek/v1/roulette', MATCH), hello, accept),
    );
    const nonce = new Uint8Array(12);
    nonce[0] = 1;
    const aad = encodeFields('jessdek/v1/roulette-frame', MATCH, 'a', new Uint8Array(8));
    const plain = await (await messageCipher(key)).open(nonce, a.sent[1]!, aad);
    expect(plain).toEqual(encodePadded(['ready', '']));
    // Under a key for another job, from the same secret and transcript, it doesn't.
    for (const job of ['media', 'message'] as const) {
      const wrong = kdf(
        job,
        sharedSecret,
        transcriptHash(encodeFields('jessdek/v1/roulette', MATCH), hello, accept),
      );
      await expect((await messageCipher(wrong)).open(nonce, a.sent[1]!, aad)).rejects.toThrow();
    }
  });

  it('KNOWN GAP: a server that runs its own handshake with each side reads everything', async () => {
    // Accepted by the user (2026-12-23) and written in CRYPTO.md §4: nothing here is signed. If this
    // ever fails, the handshake has gained a check, and §4, §5 and the security page need rewriting.
    const a = side(MATCH, 'a');
    const fakeB = side(MATCH, 'b');
    const fakeA = side(MATCH, 'a');
    const b = side(MATCH, 'b');
    for (const [x, y] of [
      [a, fakeB],
      [fakeA, b],
    ] as const) {
      give(y, x.sent[0]!);
      await sentBy(y, 1);
      give(x, y.sent[0]!);
      await sentBy(x, 2);
      give(y, x.sent[1]!);
    }
    await expect.poll(() => a.opened && b.opened).toBe(true);
    a.match.send('text', 'just us?');
    await sentBy(a, 3);
    give(fakeB, a.sent[2]!);
    await expect.poll(() => fakeB.got).toEqual([['text', 'just us?']]);
  });
});

describe('attack: bend the handshake', () => {
  it('fails: a HELLO changed on the way (key, tag, length)', async () => {
    // In the ML-KEM half and in the P-384 half. Either b refuses it, or the keys differ and a's
    // `ready` doesn't open.
    for (const at of [2, 900, HANDSHAKE_BYTES - 1]) {
      const a = side(MATCH, 'a');
      const b = side(MATCH, 'b');
      give(b, flip(a.sent[0]!, at));
      await expect.poll(() => b.sent.length + Number(b.failed !== null)).toBe(1);
      if (!b.failed) {
        give(a, b.sent[0]!);
        await sentBy(a, 2);
        give(b, a.sent[1]!);
      }
      await expect.poll(() => b.failed).toBe('HANDSHAKE');
      expect(b.opened).toBe(false);
    }
    for (const bad of [
      new Uint8Array(0),
      new Uint8Array([1]),
      side(MATCH, 'a').sent[0]!.slice(0, -1),
      new Uint8Array([...side(MATCH, 'a').sent[0]!, 0]),
      flip(side(MATCH, 'a').sent[0]!, 0),
    ]) {
      const b = side(MATCH, 'b');
      give(b, bad);
      await expect.poll(() => b.failed).toBe('HANDSHAKE');
      expect(b.sent).toEqual([]);
    }
  });

  it('fails: an ACCEPT changed on the way', async () => {
    for (const at of [2, 900, HANDSHAKE_BYTES - 1]) {
      const a = side(MATCH, 'a');
      const b = side(MATCH, 'b');
      give(b, a.sent[0]!);
      await sentBy(b, 1);
      give(a, flip(b.sent[0]!, at));
      await expect.poll(() => a.sent.length + Number(a.failed !== null)).toBe(2);
      if (a.failed) continue; // not a point on the curve
      give(b, a.sent[1]!);
      await expect.poll(() => b.failed).toBe('HANDSHAKE');
      expect(b.opened).toBe(false);
    }
  });

  it('fails: a HELLO or ACCEPT replayed from another match', async () => {
    const old = await opened('another-match');
    // The old ACCEPT, to a new HELLO: made for another key.
    const a = side(MATCH, 'a');
    const b = side(MATCH, 'b');
    give(b, a.sent[0]!);
    await sentBy(b, 1);
    give(a, old.b.sent[0]!);
    await sentBy(a, 2);
    give(b, a.sent[1]!);
    await expect.poll(() => b.failed).toBe('HANDSHAKE');
    // The old HELLO and the old `ready`, to a new b.
    const fresh = side(MATCH, 'b');
    give(fresh, old.a.sent[0]!);
    await sentBy(fresh, 1);
    give(fresh, old.a.sent[1]!);
    await expect.poll(() => fresh.failed).toBe('HANDSHAKE');
  });

  it('fails: telling the two sides different match ids', async () => {
    const a = side(MATCH, 'a');
    const b = side('another-match', 'b');
    give(b, a.sent[0]!);
    await sentBy(b, 1);
    give(a, b.sent[0]!);
    await sentBy(a, 2);
    give(b, a.sent[1]!);
    await expect.poll(() => b.failed).toBe('HANDSHAKE');
  });

  it('fails: skipping `ready`, or opening with something else', async () => {
    const a = side(MATCH, 'a');
    const b = side(MATCH, 'b');
    give(b, a.sent[0]!);
    await sentBy(b, 1);
    give(b, new Uint8Array(272));
    await expect.poll(() => b.failed).toBe('HANDSHAKE');

    // Even from a partner who holds the key.
    const victim = side(MATCH, 'b');
    const { publicKey, secretKey } = kem.keygen();
    const hello = new Uint8Array([1, ROULETTE_VERSION, ...publicKey]);
    give(victim, hello);
    await sentBy(victim, 1);
    const accept = victim.sent[0]!;
    const key = matchKey(MATCH, kem.decapsulate(accept.subarray(2), secretKey), hello, accept);
    const frame = await (
      await messageCipher(key)
    ).seal(frameNonce('a', 0n), encodePadded(['text', 'hi']), frameAad(MATCH, 'a', 0n));
    give(victim, frame);
    await expect.poll(() => victim.failed).toBe('HANDSHAKE');
    expect(victim.got).toEqual([]);
  });

  it('fails: a downgrade. Another version gets a notice and nothing else, and the older tab reloads', async () => {
    const a = side(MATCH, 'a');
    for (const version of [ROULETTE_VERSION + 1, 0]) {
      resetOutdated();
      const b = side(MATCH, 'b');
      const hello = a.sent[0]!.slice();
      hello[1] = version;
      give(b, hello);
      await expect.poll(() => b.failed).toBe('VERSION');
      expect(b.sent).toEqual([new Uint8Array([2, ROULETTE_VERSION])]);
      expect(isOutdated()).toBe(version > ROULETTE_VERSION);
    }
    resetOutdated();
    give(a, new Uint8Array([2, ROULETTE_VERSION + 1]));
    await expect.poll(() => a.failed).toBe('VERSION');
    expect(isOutdated()).toBe(true);
    expect(a.sent).toHaveLength(1);
  });
});

describe('attack: tamper with the frames', () => {
  /** An open match in which a has said "one", "two" and "three", none delivered yet. */
  async function talking() {
    const { a, b } = await opened();
    for (const t of ['one', 'two', 'three']) a.match.send('text', t);
    await sentBy(a, 5);
    return { a, b, frames: a.sent.slice(2) };
  }
  const refusedAfter = async (b: Side, got: string[]) => {
    await expect.poll(() => b.failed).toBe('FRAME');
    expect(b.got.map(([, text]) => text)).toEqual(got);
  };

  it('control: delivered in order, all three open', async () => {
    const { b, frames } = await talking();
    frames.forEach((f) => give(b, f));
    await expect.poll(() => b.got.length).toBe(3);
    expect(b.failed).toBeNull();
  });

  it('fails: a frame altered, cut short or padded out', async () => {
    for (const bend of [
      (f: Uint8Array) => flip(f, 0),
      (f: Uint8Array) => flip(f, f.length - 1),
      (f: Uint8Array) => f.slice(0, -1),
      (f: Uint8Array) => new Uint8Array([...f, ...new Uint8Array(256)]),
      () => new Uint8Array(0),
    ]) {
      const { b, frames } = await talking();
      give(b, bend(frames[0]!));
      await refusedAfter(b, []);
    }
  });

  it('fails: a frame replayed, dropped or out of order; nothing after it is shown', async () => {
    const orders: [number[], string[]][] = [
      [[0, 0, 1], ['one']], // replayed
      [[0, 2], ['one']], // dropped
      [[1, 0, 2], []], // reordered
    ];
    for (const [order, shown] of orders) {
      const { b, frames } = await talking();
      order.forEach((i) => give(b, frames[i]!));
      await refusedAfter(b, shown);
    }
  });

  it('fails: a frame sent back to its sender', async () => {
    const { a, b } = await opened();
    // Both have sent the same number of frames, so only the direction tells them apart.
    b.match.send('text', 'zero');
    a.match.send('text', 'mine');
    await sentBy(b, 2);
    await sentBy(a, 3);
    give(a, b.sent[1]!);
    await expect.poll(() => a.got.length).toBe(1);
    give(a, a.sent[2]!);
    await refusedAfter(a, ['zero']);
  });

  it('fails: a frame from another match', async () => {
    const other = await opened('another-match');
    const { b } = await opened();
    other.a.match.send('text', 'wrong room');
    await sentBy(other.a, 3);
    give(b, other.a.sent[2]!);
    await refusedAfter(b, []);
  });

  it('never uses a nonce twice under one key', () => {
    const seen = new Set<string>();
    for (const seat of ['a', 'b'] as const)
      for (const n of [0n, 1n, 255n, 256n, 2n ** 32n, 2n ** 53n])
        seen.add(Buffer.from(frameNonce(seat, n)).toString('hex'));
    expect(seen.size).toBe(12);
  });
});

describe('attack: a stranger with the key who sends what no honest browser does', () => {
  /** b's partner, holding the key and sealing whatever it likes. */
  async function villain() {
    const b = side(MATCH, 'b');
    const { publicKey, secretKey } = kem.keygen();
    const hello = new Uint8Array([1, ROULETTE_VERSION, ...publicKey]);
    give(b, hello);
    await sentBy(b, 1);
    const accept = b.sent[0]!;
    const aead = await messageCipher(
      matchKey(MATCH, kem.decapsulate(accept.subarray(2), secretKey), hello, accept),
    );
    let n = 0n;
    const say = async (plain: Uint8Array) => {
      give(b, await aead.seal(frameNonce('a', n), plain, frameAad(MATCH, 'a', n)));
      n += 1n;
    };
    await say(encodePadded(['ready', '']));
    await expect.poll(() => b.opened).toBe(true);
    return { b, say };
  }

  it('control: it can say something ordinary', async () => {
    const { b, say } = await villain();
    await say(encodePadded(['text', 'x'.repeat(MAX_TEXT)]));
    await expect.poll(() => b.got.length).toBe(1);
  });

  it('fails: an unknown kind, a second `ready`, empty or over-long text, a broken payload', async () => {
    const trailing = encodePadded(['text', 'hi']);
    trailing[255] = 1;
    const notUtf8 = encodePadded(['text', 'hi']);
    notUtf8[13] = 0xff;
    const version = encodePadded(['text', 'hi']);
    version[0] = 9;
    for (const plain of [
      encodePadded(['photo', 'x']),
      encodePadded(['ready', '']),
      encodePadded(['text', '']),
      encodePadded(['text', ' \n ']),
      encodePadded(['text', 'x'.repeat(MAX_TEXT + 1)]),
      encodePadded(['text']),
      encodePadded(['text', 'hi', 'extra']),
      trailing,
      notUtf8,
      version,
      new Uint8Array(256),
      new Uint8Array(1792), // seven steps
    ]) {
      const { b, say } = await villain();
      await say(plain);
      await expect.poll(() => b.failed).toBe('FRAME');
      expect(b.got).toEqual([]);
    }
  });
});
