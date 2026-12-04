// @vitest-environment node
import { fileHash } from '@/lib/digest';
import { aes256gcm, kem } from '@/lib/pqc';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { Channel } from './channel';
import { fetchOver, getSink, TransferError } from './fetch';
import { HANDSHAKE_VERSION, HandshakeError, secureChannel, sessionKey } from './secure';
import { pair } from './testChannels';

/**
 * Fail checks for the transfer encryption: each test plays an attacker against the real handshake
 * and sealed channel (secure.ts), and the attack must FAIL. Controls show that the attacker's own
 * procedure works when it does hold the secret, so no attack "fails" because the attack is broken.
 *
 * The last block is different on purpose: it documents the one attack that still SUCCEEDS until
 * device keys sign the handshake (CNSA_PLAN.md phase C1), and must be inverted then.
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
const handshakeFrame = (tag: number, body: Uint8Array) => {
  const f = new Uint8Array(2 + body.length);
  f[0] = tag;
  f[1] = HANDSHAKE_VERSION;
  f.set(body, 2);
  return f;
};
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
    secureChannel(p.holder, 'holder'),
    secureChannel(p.requester, 'requester'),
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

/** The test plays the holder by hand, so it knows the real shared secret (for controls). */
async function requesterWithKnownSecret() {
  const p = pair();
  const requester = secureChannel(p.requester, 'requester');
  await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
  const hello = bytes(p.requester.sent[0]!);
  const { cipherText, sharedSecret } = kem.encapsulate(hello.subarray(2));
  const accept = handshakeFrame(ACCEPT, cipherText);
  p.holder.send(accept.buffer as ArrayBuffer);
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
    const key = sessionKey(sharedSecret, hello, accept);
    expect(await attackerOpens(key, FROM_REQUESTER, 0, p.requester.sent[1]!)).toContain('r-42');
  });

  it('fails: decrypting with a key of its own, built from the captured handshake', async () => {
    const { p, channel, hello, accept, cipherText } = await requesterWithKnownSecret();
    channel.send('{"t":"get","requestId":"r-42","offset":0}');
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(2));
    for (let i = 0; i < 4; i++) {
      const own = kem.keygen().secretKey;
      const guess = sessionKey(kem.decapsulate(cipherText, own), hello, accept);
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
    s.setTamper((f) => (bytes(f)[0] === ACCEPT && bytes(f).length === 1667 ? [f] : tamper(f, i++)));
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
  it('fails: downgrading to an older handshake version', async () => {
    for (const old of [1, 2]) {
      const p = pair();
      p.setTamper((f) => {
        const c = bytes(f).slice();
        if (c[0] === HELLO) c[1] = old;
        return [c.buffer];
      });
      const holder = secureChannel(p.holder, 'holder');
      void secureChannel(p.requester, 'requester').catch(() => undefined);
      expect(await codeOf(holder)).toBe('PROTOCOL');
      expect(p.holder.sent).toEqual([]); // the holder answered nothing
    }
  });

  it('fails: skipping encryption with an old-style plaintext request', async () => {
    const p = pair();
    const holder = secureChannel(p.holder, 'holder');
    p.requester.send('{"t":"get","requestId":"r","offset":0}');
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.sent).toEqual([]);
    expect(p.holder.closed).toBe(true);
  });

  it('fails: bouncing the HELLO back to the requester as its answer', async () => {
    const p = pair();
    const requester = secureChannel(p.requester, 'requester');
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
    p.requester.onmessage?.(p.requester.sent[0]!);
    expect(await codeOf(requester)).toBe('PROTOCOL');
  });

  it('fails: swapping the ACCEPT for one of its own (half a man-in-the-middle)', async () => {
    const p = pair();
    let stolenKey: Uint8Array | null = null;
    p.setTamper((f) => {
      const b = bytes(f);
      if (b[0] !== ACCEPT || b.length !== 1667) return [f];
      const hello = bytes(p.requester.sent[0]!);
      const { cipherText, sharedSecret } = kem.encapsulate(hello.subarray(2));
      const forged = handshakeFrame(ACCEPT, cipherText);
      stolenKey = sessionKey(sharedSecret, hello, forged);
      return [forged.buffer];
    });
    const [holder, requester] = await Promise.all([
      secureChannel(p.holder, 'holder'),
      secureChannel(p.requester, 'requester'),
    ]);
    const victim = watch(holder);
    requester.send('{"t":"get","requestId":"r","offset":0}');
    await vi.waitFor(() => expect(victim.state.closed).toBe(true));
    expect(victim.got).toEqual([]); // the real holder can't be fooled into serving
    expect(stolenKey).not.toBeNull();
  });

  it('fails: an invalid P-384 point in the HELLO', async () => {
    const { publicKey } = kem.keygen();
    const bad = publicKey.slice();
    bad[bad.length - 1]! ^= 0x01;
    const p = pair();
    const holder = secureChannel(p.holder, 'holder');
    p.requester.send(handshakeFrame(HELLO, bad).buffer as ArrayBuffer);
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

describe('KNOWN GAP until device keys (CNSA_PLAN.md phase C1): this attack still SUCCEEDS', () => {
  it('an active relay that runs one handshake with each side reads the traffic; invert this test when C1 lands', async () => {
    // Requester <-> attacker on pipe A; attacker <-> holder on pipe B.
    const a = pair();
    const b = pair();
    const requester = secureChannel(a.requester, 'requester');
    await vi.waitFor(() => expect(a.requester.sent).toHaveLength(1));
    const helloR = bytes(a.requester.sent[0]!);
    const toR = kem.encapsulate(helloR.subarray(2));
    const acceptR = handshakeFrame(ACCEPT, toR.cipherText);
    a.holder.send(acceptR.buffer as ArrayBuffer);
    const keyWithRequester = sessionKey(toR.sharedSecret, helloR, acceptR);

    const mine = kem.keygen();
    const helloH = handshakeFrame(HELLO, mine.publicKey);
    const holder = secureChannel(b.holder, 'holder');
    b.requester.send(helloH.buffer as ArrayBuffer);
    const realHolder = watch(await holder);
    const acceptH = bytes(b.holder.sent[0]!);
    const keyWithHolder = sessionKey(
      kem.decapsulate(acceptH.subarray(2), mine.secretKey),
      helloH,
      acceptH,
    );

    (await requester).send('{"t":"get","requestId":"stolen-request","offset":0}');
    await vi.waitFor(() => expect(a.requester.sent).toHaveLength(2));
    const read = await attackerOpens(keyWithRequester, FROM_REQUESTER, 0, a.requester.sent[1]!);
    expect(read).toContain('stolen-request'); // the attacker reads it

    // …and can pass it on re-sealed, so neither side notices.
    const resealed = await (
      await aes256gcm(keyWithHolder)
    ).seal(nonce(FROM_REQUESTER, 0), new Uint8Array([0, ...enc.encode(read!)]));
    b.requester.send(resealed.slice().buffer);
    await vi.waitFor(() => expect(realHolder.got).toHaveLength(1));
    expect(realHolder.got[0]).toContain('stolen-request');
  });
});
