// @vitest-environment node
import 'fake-indexeddb/auto';
import { resetDeviceDb } from '@/features/devices/db';
import { approve, keyFor, setDeviceFetcher, startTrust, stopTrust } from '@/features/devices/trust';
import { fileHash } from '@/lib/digest';
import type { Device } from '@/lib/gql';
import { isOutdated, resetOutdated } from '@/lib/outdated';
import { aes256gcm, kem, sign } from '@/lib/pqc';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { Channel } from './channel';
import { fetchOver, getSink, TransferError } from './fetch';
import {
  acceptSigned,
  HANDSHAKE_FRAME_BYTES,
  HANDSHAKE_VERSION,
  handshakeBinding,
  HandshakeError,
  helloSigned,
  secureChannel,
  sessionKey,
  type HandshakeAuth,
} from './secure';
import { authFor, handshakeAuths, pair, testDevice, type TestDevice } from './testChannels';

/**
 * Fail checks for the transfer encryption: each test plays an attacker against the real handshake
 * and sealed channel (secure.ts), and the attack must FAIL. Controls show that the attacker's own
 * procedure works when it does hold the secret, so no attack "fails" because the attack is broken.
 *
 * The man-in-the-middle by an active relay used to SUCCEED (a KNOWN GAP test asserted it). Device
 * keys (CNSA_PLAN.md phase C1) sign the handshake now, and that test is inverted below: without a
 * trusted device's private key, it fails. Its control shows the same attack with the key succeeds,
 * so the signatures are what stops it.
 */

type Frame = string | ArrayBuffer;
const HELLO = 0x01;
const ACCEPT = 0x02;
const FROM_REQUESTER = 0x01;
const enc = new TextEncoder();
const dec = new TextDecoder();
const bytes = (f: Frame) => new Uint8Array(f as ArrayBuffer);
const contains = (hay: Frame, needle: Uint8Array | string) =>
  Buffer.from(typeof hay === 'string' ? enc.encode(hay) : bytes(hay)).includes(
    Buffer.from(typeof needle === 'string' ? enc.encode(needle) : needle),
  );
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) =>
      e instanceof HandshakeError || e instanceof TransferError ? e.code : String(e),
  );

/** The spec's nonce (secure.ts): public knowledge, so the attacker has it too. */
function nonce(direction: number, counter: number): Uint8Array {
  const iv = new Uint8Array(12);
  iv[0] = direction;
  new DataView(iv.buffer).setBigUint64(4, BigInt(counter));
  return iv;
}
/** Bob asks Alice for a file: the two real devices, each trusting the other. */
const auths = handshakeAuths();
const { requester: bob, holder: alice } = auths.devices;
const binding = handshakeBinding(auths.holder);

/** tag ‖ version ‖ KEM value: the part of a handshake frame that gets signed. */
const unsignedFrame = (tag: number, body: Uint8Array) => {
  const f = new Uint8Array(2 + body.length);
  f[0] = tag;
  f[1] = HANDSHAKE_VERSION;
  f.set(body, 2);
  return f;
};
const join = (a: Uint8Array, b: Uint8Array) => new Uint8Array([...a, ...b]);
/** A HELLO signed with `key` (the real requester's, or the attacker's own). */
const helloFrame = (body: Uint8Array, key: Uint8Array, b = binding) => {
  const unsigned = unsignedFrame(HELLO, body);
  return join(unsigned, sign.sign('media', helloSigned(b, unsigned), key));
};
/** An ACCEPT answering `hello`, signed with `key`. */
const acceptFrame = (body: Uint8Array, hello: Uint8Array, key: Uint8Array, b = binding) => {
  const unsigned = unsignedFrame(ACCEPT, body);
  return join(unsigned, sign.sign('media', acceptSigned(b, hello, unsigned), key));
};
const kemPart = (frame: Uint8Array) => frame.subarray(2, 2 + 1665);
const buf = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
/** Opens a sealed frame the way the receiver does; null when it doesn't open. */
async function attackerOpens(key: Uint8Array, direction: number, counter: number, frame: Frame) {
  try {
    const plain = await (await aes256gcm(key)).open(nonce(direction, counter), bytes(frame));
    return dec.decode(plain.subarray(1));
  } catch {
    return null;
  }
}

async function sealedPair() {
  const p = pair();
  const [holder, requester] = await Promise.all([
    secureChannel(p.holder, 'holder', auths.holder),
    secureChannel(p.requester, 'requester', auths.requester),
  ]);
  return { ...p, raw: { holder: p.holder, requester: p.requester }, holder, requester };
}
function watch(ch: Channel) {
  const got: Frame[] = [];
  const state = { closed: false };
  ch.onmessage = (d) => got.push(d);
  ch.onclose = () => (state.closed = true);
  return { got, state };
}

/**
 * The test plays the holder by hand, with the holder's real device key, so it knows the real
 * shared secret (for controls).
 */
async function requesterWithKnownSecret() {
  const p = pair();
  const requester = secureChannel(p.requester, 'requester', auths.requester);
  await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
  const hello = bytes(p.requester.sent[0]!);
  const { cipherText, sharedSecret } = kem.encapsulate(kemPart(hello));
  const accept = acceptFrame(cipherText, hello, alice.secretKey);
  p.holder.send(buf(accept));
  const channel = await requester;
  return { p, channel, hello, accept, cipherText, sharedSecret };
}

describe('eavesdropper on the pipe or the relay (passive)', () => {
  it('fails: finding any plaintext in what crosses the wire', async () => {
    const { raw, holder, requester } = await sealedPair();
    const atRequester = watch(requester);
    const marker = new Uint8Array(4096).map((_, i) => (i * 7 + 3) & 0xff);
    requester.send('{"t":"get","requestId":"secret-request-id","offset":0}');
    holder.send(marker.buffer.slice(0));
    holder.send('{"t":"done"}');
    await vi.waitFor(() => expect(atRequester.got).toHaveLength(2)); // control: it all arrived
    for (const f of [...raw.requester.sent, ...raw.holder.sent]) {
      expect(typeof f).not.toBe('string');
      expect(contains(f, 'secret-request-id')).toBe(false);
      expect(contains(f, '{"t":')).toBe(false);
      expect(contains(f, marker.subarray(100, 132))).toBe(false);
    }
  });

  it('control: holding the real shared secret, the attacker’s decryption works', async () => {
    const { p, channel, hello, accept, sharedSecret } = await requesterWithKnownSecret();
    channel.send('{"t":"get","requestId":"r-42","offset":0}');
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(2));
    const key = sessionKey(sharedSecret, hello, accept, binding);
    expect(await attackerOpens(key, FROM_REQUESTER, 0, p.requester.sent[1]!)).toContain('r-42');
  });

  it('fails: decrypting with a key of its own, built from the captured handshake', async () => {
    const { p, channel, hello, accept, cipherText } = await requesterWithKnownSecret();
    channel.send('{"t":"get","requestId":"r-42","offset":0}');
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(2));
    for (let i = 0; i < 4; i++) {
      const own = kem.keygen().secretKey;
      const guess = sessionKey(kem.decapsulate(cipherText, own), hello, accept, binding);
      expect(await attackerOpens(guess, FROM_REQUESTER, 0, p.requester.sent[1]!)).toBeNull();
    }
  });

  it('fails: telling that two frames carry the same message (nonces never repeat)', async () => {
    const { raw, requester } = await sealedPair();
    for (let i = 0; i < 50; i++) requester.send('{"t":"ok"}');
    await vi.waitFor(() => expect(raw.requester.sent).toHaveLength(51));
    const frames = raw.requester.sent.slice(1).map((f) => bytesToHex(bytes(f)));
    expect(new Set(frames).size).toBe(50);
  });

  it('fails: linking two transfers by their frames (a fresh key each time)', async () => {
    const a = await sealedPair();
    const b = await sealedPair();
    a.requester.send('{"t":"ok"}');
    b.requester.send('{"t":"ok"}');
    await vi.waitFor(() => expect(b.raw.requester.sent).toHaveLength(2));
    await vi.waitFor(() => expect(a.raw.requester.sent).toHaveLength(2));
    expect(bytesToHex(bytes(a.raw.requester.sent[1]!))).not.toBe(
      bytesToHex(bytes(b.raw.requester.sent[1]!)),
    );
  });
});

describe('active attacker on the pipe (can change, add, drop or reorder frames)', () => {
  /** Runs `tamper` on frames from the holder after the handshake; returns what got delivered. */
  async function attack(tamper: (f: Frame, i: number) => Frame[], send: string[]) {
    const s = await sealedPair();
    const victim = watch(s.requester);
    let i = 0;
    s.setTamper((f) =>
      bytes(f)[0] === ACCEPT && bytes(f).length === HANDSHAKE_FRAME_BYTES ? [f] : tamper(f, i++),
    );
    for (const m of send) s.holder.send(m);
    await vi.waitFor(() => expect(victim.state.closed).toBe(true));
    return victim.got;
  }

  it('fails: changing any byte of a frame', async () => {
    for (const at of [0, 8, -1]) {
      const got = await attack(
        (f) => {
          const c = bytes(f).slice();
          c[at < 0 ? c.length + at : at]! ^= 0x01;
          return [c.buffer];
        },
        ['{"t":"head","size":1,"mime":"image/png"}'],
      );
      expect(got).toEqual([]);
    }
  });

  it('fails: cutting a frame short', async () => {
    expect(await attack((f) => [bytes(f).slice(0, -1).buffer], ['{"t":"done"}'])).toEqual([]);
  });

  it('fails: replaying a frame', async () => {
    expect(await attack((f) => [f, f], ['{"t":"done"}'])).toEqual(['{"t":"done"}']);
  });

  it('fails: reordering frames', async () => {
    let held: Frame | null = null;
    const got = await attack(
      (f, i) => (i === 0 ? ((held = f), []) : [f, held!]),
      ['{"t":"head","size":1,"mime":"image/png"}', '{"t":"done"}'],
    );
    expect(got).toEqual([]);
  });

  it('fails: dropping a frame', async () => {
    const got = await attack((f, i) => (i === 0 ? [] : [f]), ['first', 'second']);
    expect(got).toEqual([]);
  });

  it('fails: bouncing a frame back to its sender', async () => {
    const s = await sealedPair();
    const victim = watch(s.requester);
    s.requester.send('{"t":"get","requestId":"r","offset":0}');
    await vi.waitFor(() => expect(s.raw.requester.sent).toHaveLength(2));
    s.raw.requester.onmessage?.(s.raw.requester.sent[1]!);
    await vi.waitFor(() => expect(victim.state.closed).toBe(true));
    expect(victim.got).toEqual([]);
  });

  it('fails: splicing in a frame from another transfer', async () => {
    const donor = await sealedPair();
    donor.holder.send('{"t":"done"}');
    await vi.waitFor(() => expect(donor.raw.holder.sent).toHaveLength(2));
    const s = await sealedPair();
    const victim = watch(s.requester);
    s.raw.requester.onmessage?.(donor.raw.holder.sent[1]!); // right position, wrong transfer
    await vi.waitFor(() => expect(victim.state.closed).toBe(true));
    expect(victim.got).toEqual([]);
  });

  it('fails: injecting forged frames, sealed-looking or plain', async () => {
    for (const forged of [
      crypto.getRandomValues(new Uint8Array(64)).buffer,
      '{"t":"error","code":"NOT_FOUND"}',
      new Uint8Array([1, ...enc.encode('{"t":"done"}')]).buffer,
    ] as Frame[]) {
      const s = await sealedPair();
      const victim = watch(s.requester);
      s.raw.requester.onmessage?.(forged);
      await vi.waitFor(() => expect(victim.state.closed).toBe(true));
      expect(victim.got).toEqual([]);
    }
  });
});

describe('attacks on the handshake', () => {
  beforeEach(resetOutdated);
  afterAll(resetOutdated);
  const wire = (frames: Frame[]) => frames.map((f) => [...bytes(f)]);

  it('fails: downgrading to an older handshake version (3 and before: unsigned)', async () => {
    for (const old of [1, 2, 3]) {
      const p = pair();
      p.setTamper((f) => {
        const c = bytes(f).slice();
        if (c[0] === HELLO) c[1] = old;
        return [c.buffer];
      });
      const holder = secureChannel(p.holder, 'holder', auths.holder);
      const requester = codeOf(secureChannel(p.requester, 'requester', auths.requester));
      expect(await codeOf(holder)).toBe('VERSION');
      // The holder answered with its version alone (the notice): no KEM ciphertext, no signature…
      expect(wire(p.holder.sent)).toEqual([[ACCEPT, HANDSHAKE_VERSION]]);
      // …which the requester, on that same version, refuses as a cut-short ACCEPT.
      expect(await requester).toBe('PROTOCOL');
      expect(p.requester.sent).toHaveLength(1); // its HELLO, and nothing after it
    }
    // Both real sides are up to date: neither is asked to reload.
    expect(isOutdated()).toBe(false);
  });

  it('fails: a forged version notice from the relay can only ask for a reload', async () => {
    // The relay swaps the holder's real ACCEPT for a notice claiming a newer version.
    const p = pair();
    p.setTamper((f) =>
      bytes(f)[0] === ACCEPT && bytes(f).length === HANDSHAKE_FRAME_BYTES
        ? [new Uint8Array([ACCEPT, HANDSHAKE_VERSION + 1]).buffer]
        : [f],
    );
    const holderResult = secureChannel(p.holder, 'holder', auths.holder);
    const requester = secureChannel(p.requester, 'requester', auths.requester);
    const realHolder = watch(await holderResult);
    const refused = await requester.catch((e: unknown) => e);
    // Nothing is accepted from the forger: the requester's handshake fails…
    expect(refused).toBeInstanceOf(HandshakeError);
    expect(refused).toMatchObject({ code: 'VERSION', peerVersion: HANDSHAKE_VERSION + 1 });
    await vi.waitFor(() => expect(p.holder.closed).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    // …no plaintext crosses either way: the requester sent its HELLO and nothing else…
    expect(realHolder.got).toEqual([]);
    expect(p.requester.sent).toHaveLength(1);
    expect(p.holder.sent).toHaveLength(1);
    // …and all the forger got was the reload banner on the requester's side.
    expect(isOutdated()).toBe(true);

    // The relay rewrites the requester's HELLO to claim a newer version instead.
    resetOutdated();
    const q = pair();
    q.setTamper((f) => {
      const c = bytes(f).slice();
      if (c[0] === HELLO) c[1] = HANDSHAKE_VERSION + 1;
      return [c.buffer];
    });
    const holder = codeOf(secureChannel(q.holder, 'holder', auths.holder));
    const requester2 = codeOf(secureChannel(q.requester, 'requester', auths.requester));
    expect(await holder).toBe('VERSION');
    expect(await requester2).toBe('PROTOCOL');
    // The holder's whole answer is the 2-byte notice: no KEM, no signature, nothing sealed.
    expect(wire(q.holder.sent)).toEqual([[ACCEPT, HANDSHAKE_VERSION]]);
    expect(q.requester.sent).toHaveLength(1);
    expect(isOutdated()).toBe(true); // the holder's reload banner, and nothing else
  });

  it('fails: an older version (real, or forged by the relay) asking the newer side to reload', async () => {
    for (const older of [HANDSHAKE_VERSION - 1, 1, 0]) {
      const p = pair();
      p.setTamper((f) =>
        bytes(f)[0] === ACCEPT && bytes(f).length === HANDSHAKE_FRAME_BYTES
          ? [new Uint8Array([ACCEPT, older]).buffer]
          : [f],
      );
      void secureChannel(p.holder, 'holder', auths.holder).catch(() => undefined);
      const refused = await secureChannel(p.requester, 'requester', auths.requester).catch(
        (e: unknown) => e,
      );
      expect(refused).toMatchObject({ code: 'VERSION', peerVersion: older });
      expect(p.requester.sent).toHaveLength(1);
    }
    // The older side is the one out of date, not this one.
    expect(isOutdated()).toBe(false);
  });

  it('fails: skipping encryption with an old-style plaintext request', async () => {
    const p = pair();
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    p.requester.send('{"t":"get","requestId":"r","offset":0}');
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.sent).toEqual([]);
    expect(p.holder.closed).toBe(true);
  });

  it('fails: an old-style unsigned HELLO (version 3 layout, version byte rewritten)', async () => {
    const p = pair();
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    p.requester.send(buf(unsignedFrame(HELLO, kem.keygen().publicKey)));
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.sent).toEqual([]);
  });

  it('fails: bouncing the HELLO back to the requester as its answer', async () => {
    const p = pair();
    const requester = secureChannel(p.requester, 'requester', auths.requester);
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
    p.requester.onmessage?.(p.requester.sent[0]!);
    expect(await codeOf(requester)).toBe('PROTOCOL');
  });

  it('fails: swapping the ACCEPT for one of its own (half a man-in-the-middle)', async () => {
    const mallory = testDevice('mallory');
    const p = pair();
    let stolenKey: Uint8Array | null = null;
    p.setTamper((f) => {
      const b = bytes(f);
      if (b[0] !== ACCEPT || b.length !== HANDSHAKE_FRAME_BYTES) return [f];
      const hello = bytes(p.requester.sent[0]!);
      const { cipherText, sharedSecret } = kem.encapsulate(kemPart(hello));
      // Signed with the attacker's own key: it has no other.
      const forged = acceptFrame(cipherText, hello, mallory.secretKey);
      stolenKey = sessionKey(sharedSecret, hello, forged, binding);
      return [buf(forged)];
    });
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    const requester = codeOf(secureChannel(p.requester, 'requester', auths.requester));
    expect(await requester).toBe('SIGNATURE'); // the requester never uses the attacker's key
    const victim = watch(await holder);
    await new Promise((r) => setTimeout(r, 20));
    expect(victim.got).toEqual([]); // and the real holder was never asked for anything
    expect(stolenKey).not.toBeNull();
  });

  it('fails: an invalid P-384 point in the HELLO', async () => {
    const { publicKey } = kem.keygen();
    const bad = publicKey.slice();
    bad[bad.length - 1]! ^= 0x01;
    const p = pair();
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    // Signed by the real requester: a buggy or hostile peer, not a forger.
    p.requester.send(buf(helloFrame(bad, bob.secretKey)));
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.sent).toEqual([]);
  });
});

describe('a malicious holder (a real peer that completes the handshake)', () => {
  const real = new Uint8Array(20_000).map((_, i) => (i * 13 + 1) & 0xff);
  real.set([0x89, 0x50, 0x4e, 0x47]); // a PNG signature, so only the hash can catch a swap
  const expected = { digest: bytesToHex(fileHash(real)), size: real.length, mime: 'image/png' };

  /** Serves `body` as the file, honestly following the protocol otherwise. */
  async function maliciousHolder(body: Uint8Array) {
    const s = await sealedPair();
    s.holder.onmessage = (d) => {
      if (typeof d !== 'string' || !d.includes('"get"')) return;
      s.holder.send(JSON.stringify({ t: 'head', size: body.length, mime: 'image/png' }));
      s.holder.send(body.slice().buffer);
      s.holder.send('{"t":"done"}');
    };
    return s;
  }

  it('control: serving the real file is accepted', async () => {
    const s = await maliciousHolder(real);
    const blob = await fetchOver(s.requester, { requestId: 'r', expected }, getSink('ctl-real'));
    expect(blob.size).toBe(real.length);
  });

  it('fails: serving a different file of the same size and type', async () => {
    const swapped = real.slice();
    swapped[10_000]! ^= 0xff;
    const s = await maliciousHolder(swapped);
    const result = fetchOver(s.requester, { requestId: 'r', expected }, getSink('atk-swap'));
    expect(await codeOf(result)).toBe('HASH');
  });

  it('fails: serving a file that only matches an older SHA-256 digest', async () => {
    const swapped = real.slice();
    swapped[5] = 0;
    const s = await maliciousHolder(swapped);
    const legacy = { ...expected, digest: bytesToHex(fileHash(swapped)).slice(0, 64) };
    const result = fetchOver(s.requester, { requestId: 'r', expected: legacy }, getSink('atk-old'));
    expect(await codeOf(result)).toBe('HASH');
  });
});

/**
 * A holder that keeps a download open without ever finishing it. A tab runs at most MAX_DOWNLOADS
 * (3) at once, so three of these would stall every photo and video in it. Any frame resets the 30 s
 * idle timer, so the attack sends something every 20 s. Pacing is the transfer protocol's job
 * (fetch.ts), above the encryption, so these use a plain pipe, on fake timers.
 */
describe('a holder that stalls a download (resource exhaustion)', () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
  });
  afterEach(() => vi.useRealTimers());

  const fileOf = (size: number) => {
    const body = new Uint8Array(size).map((_, i) => (i * 7 + 3) & 0xff);
    body.set([0x89, 0x50, 0x4e, 0x47]);
    return body;
  };
  let n = 0;

  /**
   * The holder answers `get` with an honest head, then calls `step` every `every` ms, for up to ten
   * minutes or until the requester gives up. Returns how it ended and after how long.
   */
  async function holderThat(
    body: Uint8Array,
    step: (holder: Channel, i: number) => void,
    every = 20_000,
    head = true,
  ) {
    const p = pair();
    const expected = { digest: bytesToHex(fileHash(body)), size: body.length, mime: 'image/png' };
    p.holder.onmessage = (d) => {
      if (head && typeof d === 'string' && d.includes('"get"'))
        p.holder.send(JSON.stringify({ t: 'head', size: body.length, mime: 'image/png' }));
    };
    const key = `stall-${++n}`;
    const start = Date.now(); // the fake clock
    let outcome: string | undefined;
    let endedAt = Infinity;
    void codeOf(fetchOver(p.requester, { requestId: 'r', expected }, getSink(key))).then((code) => {
      outcome = code;
      endedAt = Date.now();
    });
    for (let i = 0, ms = 0; outcome === undefined && ms < 10 * 60_000; i++, ms += every) {
      await vi.advanceTimersByTimeAsync(every);
      if (outcome === undefined && !p.holder.closed) step(p.holder, i);
    }
    await vi.advanceTimersByTimeAsync(0);
    return { outcome, seconds: (endedAt - start) / 1000, kept: getSink(key).received };
  }

  it('control: a slow but steady holder (about 21 KiB/s) still delivers a 1.5 MiB file', async () => {
    const body = fileOf(1.5 * 1024 * 1024);
    const chunk = 64 * 1024;
    const result = await holderThat(
      body,
      (h, i) => {
        const at = i * chunk;
        if (at < body.length) h.send(body.slice(at, at + chunk).buffer);
        else if (at === body.length) h.send('{"t":"done"}');
      },
      3_000,
    );
    expect(result.outcome).toBe('resolved');
    expect(result.seconds).toBeGreaterThan(60); // it took more than two windows, and that's fine
  });

  it('fails: dripping one byte of the file every 20 s', async () => {
    const body = fileOf(200_000);
    const result = await holderThat(body, (h, i) => h.send(body.slice(i, i + 1).buffer));
    expect(result.outcome).toBe('SLOW');
    expect(result.seconds).toBeLessThan(61); // two windows after `head`
    expect(result.kept).toBeGreaterThan(0); // what arrived is kept, to resume from another holder
  });

  it('fails: sending only control messages, none of the file', async () => {
    const body = fileOf(200_000);
    const result = await holderThat(body, (h, i) =>
      h.send(
        i % 2 ? '{"t":"keepalive"}' : JSON.stringify({ t: 'head', size: body.length, mime: 'x' }),
      ),
    );
    expect(result.outcome).toBe('SLOW');
    expect(result.seconds).toBeLessThan(61); // two windows after `head`
  });

  it('fails: never starting (no `head`), sending other control messages to look alive', async () => {
    const body = fileOf(200_000);
    const result = await holderThat(body, (h) => h.send('{"t":"keepalive"}'), 20_000, false);
    expect(result.outcome).toBe('SLOW');
    expect(result.seconds).toBeLessThan(31); // `head` was due within 30 s
  });

  it('fails: sending every byte, then holding back `done`', async () => {
    const body = fileOf(20_000);
    const result = await holderThat(body, (h, i) =>
      h.send(i === 0 ? body.slice().buffer : '{"t":"keepalive"}'),
    );
    expect(result.outcome).toBe('SLOW');
    expect(result.seconds).toBeLessThan(61); // two windows after `head`
    expect(result.kept).toBe(body.length);
  });
});

/**
 * An active relay (or a server that rewrites signaling) runs one handshake with each side. Before
 * phase C1 this succeeded: it was the KNOWN GAP test, asserting that the attacker read the traffic.
 */
describe('man-in-the-middle by an active relay (the old KNOWN GAP, closed by device keys)', () => {
  /**
   * Runs the attack: pipe A between the real requester and the attacker, pipe B between the
   * attacker and the real holder. `asHolder` / `asRequester` are the device keys the attacker signs
   * with when it pretends to be each. Returns what the attacker could read and pass on.
   */
  async function relayAttack(asHolder: TestDevice, asRequester: TestDevice) {
    const a = pair();
    const b = pair();
    const requesterResult = secureChannel(a.requester, 'requester', auths.requester);
    await vi.waitFor(() => expect(a.requester.sent).toHaveLength(1));
    const helloR = bytes(a.requester.sent[0]!);
    const toR = kem.encapsulate(kemPart(helloR));
    const acceptR = acceptFrame(toR.cipherText, helloR, asHolder.secretKey);
    a.holder.send(buf(acceptR));
    const keyWithRequester = sessionKey(toR.sharedSecret, helloR, acceptR, binding);

    const mine = kem.keygen();
    const helloH = helloFrame(mine.publicKey, asRequester.secretKey);
    const holderResult = secureChannel(b.holder, 'holder', auths.holder);
    b.requester.send(buf(helloH));

    const [requester, holder] = await Promise.allSettled([requesterResult, holderResult]);
    let read: string | null = null;
    let relayed: Frame[] = [];
    if (requester.status === 'fulfilled') {
      requester.value.send('{"t":"get","requestId":"stolen-request","offset":0}');
      await vi.waitFor(() => expect(a.requester.sent).toHaveLength(2));
      read = await attackerOpens(keyWithRequester, FROM_REQUESTER, 0, a.requester.sent[1]!);
    }
    if (holder.status === 'fulfilled' && read) {
      const acceptH = bytes(b.holder.sent[0]!);
      const keyWithHolder = sessionKey(
        kem.decapsulate(kemPart(acceptH), mine.secretKey),
        helloH,
        acceptH,
        binding,
      );
      const realHolder = watch(holder.value);
      const resealed = await (
        await aes256gcm(keyWithHolder)
      ).seal(nonce(FROM_REQUESTER, 0), new Uint8Array([0, ...enc.encode(read)]));
      b.requester.send(resealed.slice().buffer);
      await vi.waitFor(() => expect(realHolder.got).toHaveLength(1));
      relayed = realHolder.got;
    }
    const code = (r: PromiseSettledResult<unknown>) =>
      r.status === 'fulfilled'
        ? 'resolved'
        : r.reason instanceof HandshakeError
          ? r.reason.code
          : String(r.reason);
    return {
      requester: code(requester),
      holder: code(holder),
      read,
      relayed,
      holderAnswered: b.holder.sent.length > 0,
    };
  }

  it('control: an attacker holding both devices’ private keys does read and relay the traffic', async () => {
    const result = await relayAttack(alice, bob);
    expect(result.read).toContain('stolen-request');
    expect(result.relayed[0]).toContain('stolen-request');
  });

  it('fails: an attacker with keys of its own (unknown to both sides)', async () => {
    const mallory = testDevice('mallory');
    const result = await relayAttack(mallory, mallory);
    expect(result).toMatchObject({ requester: 'SIGNATURE', holder: 'SIGNATURE', read: null });
    expect(result.holderAnswered).toBe(false);
  });

  it('fails: an attacker with one side’s key but not the other’s', async () => {
    const mallory = testDevice('mallory');
    // It can pass for the holder to the requester, but not for the requester to the holder…
    const withHolderKey = await relayAttack(alice, mallory);
    expect(withHolderKey.holder).toBe('SIGNATURE');
    expect(withHolderKey.relayed).toEqual([]);
    expect(withHolderKey.holderAnswered).toBe(false);
    // …and the other way round it can't read the requester at all.
    const withRequesterKey = await relayAttack(mallory, bob);
    expect(withRequesterKey.requester).toBe('SIGNATURE');
    expect(withRequesterKey.read).toBeNull();
  });
});

describe('forged and misused signatures', () => {
  /** Sends `hello` to a real holder; returns its result and whether it answered. */
  async function toHolder(hello: Uint8Array, auth: HandshakeAuth = auths.holder) {
    const p = pair();
    const holder = codeOf(secureChannel(p.holder, 'holder', auth));
    p.requester.send(buf(hello));
    const code = await holder;
    return { code, answered: p.holder.sent.length > 0 };
  }
  const pk = () => kem.keygen().publicKey;

  it('control: a HELLO signed with the requester’s real key is answered', async () => {
    expect(await toHolder(helloFrame(pk(), bob.secretKey))).toEqual({
      code: 'resolved',
      answered: true,
    });
  });

  it('fails: a random, zeroed or truncated signature', async () => {
    const unsigned = unsignedFrame(HELLO, pk());
    for (const signature of [crypto.getRandomValues(new Uint8Array(4627)), new Uint8Array(4627)])
      expect(await toHolder(join(unsigned, signature))).toEqual({
        code: 'SIGNATURE',
        answered: false,
      });
    const cut = helloFrame(pk(), bob.secretKey).slice(0, -1);
    expect((await toHolder(cut)).code).toBe('PROTOCOL');
  });

  it('fails: the requester’s real signature over a different KEM key (the key swapped)', async () => {
    const genuine = helloFrame(pk(), bob.secretKey);
    const swapped = genuine.slice();
    swapped.set(pk(), 2);
    expect(await toHolder(swapped)).toEqual({ code: 'SIGNATURE', answered: false });
  });

  it('fails: replaying a HELLO signed for another request', async () => {
    const other = handshakeBinding({ ...auths.holder, requestId: 'an-earlier-request' });
    const replayed = helloFrame(pk(), bob.secretKey, other);
    expect(await toHolder(replayed)).toEqual({ code: 'SIGNATURE', answered: false });
  });

  it('fails: a HELLO signed for another holder device, sent to this one', async () => {
    const other = handshakeBinding({
      ...auths.holder,
      holder: { userId: 'alice', deviceId: 'alice-phone' },
    });
    expect(await toHolder(helloFrame(pk(), bob.secretKey, other))).toEqual({
      code: 'SIGNATURE',
      answered: false,
    });
  });

  it('fails: the right key, but a signature made for another job (message, not media)', async () => {
    const unsigned = unsignedFrame(HELLO, pk());
    const forOtherJob = sign.sign('message', helloSigned(binding, unsigned), bob.secretKey);
    expect(await toHolder(join(unsigned, forOtherJob))).toEqual({
      code: 'SIGNATURE',
      answered: false,
    });
  });

  it('fails: replaying a captured HELLO in the same request gets an ACCEPT nobody but the real requester can open', async () => {
    const hello = helloFrame(pk(), bob.secretKey); // captured from the real requester
    const p = pair();
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    p.requester.send(buf(hello));
    const victim = watch(await holder);
    const accept = bytes(p.holder.sent[0]!);
    // The attacker never had the requester's KEM secret: its best guess at the key is wrong…
    const guess = sessionKey(
      kem.decapsulate(kemPart(accept), kem.keygen().secretKey),
      hello,
      accept,
      binding,
    );
    const forged = await (
      await aes256gcm(guess)
    ).seal(nonce(FROM_REQUESTER, 0), new Uint8Array([0, ...enc.encode('{"t":"get"}')]));
    p.requester.send(forged.slice().buffer);
    // …so the holder serves nothing and closes.
    await vi.waitFor(() => expect(victim.state.closed).toBe(true));
    expect(victim.got).toEqual([]);
  });
});

describe('luring a requester to a device it doesn’t trust', () => {
  it('fails: it sends nothing, not even a HELLO, to an unapproved holder', async () => {
    const lured = handshakeAuths({ trust: { holder: null } });
    const p = pair();
    expect(await codeOf(secureChannel(p.requester, 'requester', lured.requester))).toBe(
      'UNTRUSTED_DEVICE',
    );
    expect(p.requester.sent).toEqual([]);
  });

  it('fails: an ACCEPT from a holder it trusts under another key', async () => {
    const impostor = testDevice('alice', 'alice-device');
    const fooled = handshakeAuths({ holder: impostor, trust: { holder: alice.publicKey } });
    const p = pair();
    const requester = codeOf(secureChannel(p.requester, 'requester', fooled.requester));
    void secureChannel(p.holder, 'holder', fooled.holder).catch(() => undefined);
    expect(await requester).toBe('SIGNATURE');
  });
});

describe('devices this browser doesn’t trust (the real trust store)', () => {
  const OWNER = 'alice';
  let listed: Device[] = [];
  const asDevice = (d: TestDevice, createdAt = '2026-12-05T00:00:00.000Z'): Device => ({
    id: d.deviceId,
    userId: d.userId,
    publicKey: Buffer.from(d.publicKey).toString('base64'),
    createdAt,
    lastSeenAt: createdAt,
  });
  /** Alice's holder side, trusting through the store as the app does. */
  const holderAuth = (requester: TestDevice): HandshakeAuth => ({
    ...authFor(alice, { requestId: 'request-1', requester, holder: alice }, null),
    peerKey: () => keyFor(requester.userId, requester.deviceId),
  });
  async function handshake(requester: TestDevice) {
    const roles = { requestId: 'request-1', requester, holder: alice };
    const p = pair();
    const holder = codeOf(secureChannel(p.holder, 'holder', holderAuth(requester)));
    void secureChannel(p.requester, 'requester', authFor(requester, roles, alice.publicKey)).catch(
      () => undefined,
    );
    const code = await holder;
    return { code, answered: p.holder.sent.length > 0 };
  }

  beforeEach(async () => {
    await resetDeviceDb();
    listed = [];
    setDeviceFetcher(async (userId) => listed.filter((d) => d.userId === userId));
    startTrust(OWNER);
  });
  afterEach(() => stopTrust());

  it('control: the devices someone has when first seen are trusted, and served', async () => {
    const laptop = testDevice('bob', 'bob-laptop');
    listed = [asDevice(laptop)];
    expect(await handshake(laptop)).toEqual({ code: 'resolved', answered: true });
  });

  it('fails: a device added later, until it is approved', async () => {
    const laptop = testDevice('bob', 'bob-laptop');
    listed = [asDevice(laptop)];
    await keyFor('bob', 'bob-laptop'); // first sight of Bob
    // The server (honest or not) now lists a new device for Bob.
    const added = testDevice('bob', 'bob-new');
    listed = [asDevice(laptop), asDevice(added)];
    expect(await handshake(added)).toEqual({ code: 'UNTRUSTED_DEVICE', answered: false });
    // Control: once approved here, it is served.
    expect(await approve('bob', 'bob-new')).toBe(true);
    expect(await handshake(added)).toEqual({ code: 'resolved', answered: true });
  });

  it('fails: a device id nobody listed (the server stamps one it made up)', async () => {
    const laptop = testDevice('bob', 'bob-laptop');
    listed = [asDevice(laptop)];
    await keyFor('bob', 'bob-laptop');
    const ghost = testDevice('bob', 'bob-ghost');
    expect(await handshake(ghost)).toEqual({ code: 'UNTRUSTED_DEVICE', answered: false });
  });

  it('fails: a key changing under a known device id, even an approved one', async () => {
    const laptop = testDevice('bob', 'bob-laptop');
    listed = [asDevice(laptop)];
    expect(await handshake(laptop)).toEqual({ code: 'resolved', answered: true });
    // The server swaps in a key it controls under the same, trusted, id.
    const impostor = testDevice('bob', 'bob-laptop');
    listed = [asDevice(impostor)];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 60_000); // past the refresh throttle
      await import('@/features/devices/trust').then((t) => t.refresh('bob', { force: true }));
    } finally {
      vi.useRealTimers();
    }
    expect(await handshake(impostor)).toEqual({ code: 'UNTRUSTED_DEVICE', answered: false });
    expect(await approve('bob', 'bob-laptop')).toBe(false); // and it can't be approved back in
    // The real laptop is refused too: once a key changed, nothing about that id is believed.
    expect(await handshake(laptop)).toEqual({ code: 'UNTRUSTED_DEVICE', answered: false });
  });
});
