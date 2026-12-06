// @vitest-environment node
import { isOutdated, resetOutdated } from '@/lib/outdated';
import { kem, sign } from '@/lib/pqc';
import { HANDSHAKE_TIMEOUT_MS } from './limits';
import {
  acceptSigned,
  HANDSHAKE_FRAME_BYTES,
  HANDSHAKE_VERSION,
  handshakeBinding,
  HandshakeError,
  helloSigned,
  SEAL_OVERHEAD,
  secureChannel,
  sessionKey,
} from './secure';
import { handshakeAuths, pair, testDevice } from './testChannels';

type Frame = string | ArrayBuffer;

const received = (ch: { onmessage: ((d: Frame) => void) | null }) => {
  const got: Frame[] = [];
  ch.onmessage = (d) => got.push(d);
  return got;
};
const closedFlag = (ch: { onclose: (() => void) | null }) => {
  const state = { closed: false };
  ch.onclose = () => (state.closed = true);
  return state;
};
const contains = (hay: Frame, needle: string) =>
  typeof hay === 'string' ? hay.includes(needle) : Buffer.from(hay).includes(Buffer.from(needle));
const text = (d: Frame) => (typeof d === 'string' ? d : new TextDecoder().decode(d));
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof HandshakeError ? e.code : String(e)),
  );

const head = (f: Frame) => [...new Uint8Array(f as ArrayBuffer).subarray(0, 2)];
const all = (f: Frame) => [...new Uint8Array(f as ArrayBuffer)];

const auths = handshakeAuths();
const binding = handshakeBinding(auths.holder);
/** A frame signed by hand, as `who` would (the test plays that side). */
function signedFrame(
  tag: number,
  value: Uint8Array,
  who: { secretKey: Uint8Array },
  hello?: Uint8Array,
): Uint8Array {
  const unsigned = new Uint8Array(2 + value.length);
  unsigned[0] = tag;
  unsigned[1] = HANDSHAKE_VERSION;
  unsigned.set(value, 2);
  const message = hello ? acceptSigned(binding, hello, unsigned) : helloSigned(binding, unsigned);
  return new Uint8Array([...unsigned, ...sign.sign('media', message, who.secretKey)]);
}

/** A pipe with the post-quantum layer on both ends, handshake done. */
async function sealedPair() {
  const p = pair();
  const [holder, requester] = await Promise.all([
    secureChannel(p.holder, 'holder', auths.holder),
    secureChannel(p.requester, 'requester', auths.requester),
  ]);
  return { ...p, raw: { holder: p.holder, requester: p.requester }, holder, requester };
}

describe('the key is bound to the handshake', () => {
  const shared = new Uint8Array(32).map((_, i) => i * 5 + 1);
  const frameOf = (tag: number, fill: number) => {
    const f = new Uint8Array(HANDSHAKE_FRAME_BYTES).fill(fill);
    f[0] = tag;
    f[1] = HANDSHAKE_VERSION;
    return f;
  };
  const hello = frameOf(0x01, 0xa1);
  const accept = frameOf(0x02, 0xb2);
  const key = (s: Uint8Array, h: Uint8Array, a: Uint8Array, b = binding) =>
    Buffer.from(sessionKey(s, h, a, b)).toString('hex');
  const withByte = (f: Uint8Array, at: number) => {
    const copy = f.slice();
    copy[at]! ^= 0x01;
    return copy;
  };

  it('gives both ends the same key for the same secret and the same two frames', () => {
    expect(key(shared, hello, accept)).toBe(key(shared.slice(), hello.slice(), accept.slice()));
    expect(sessionKey(shared, hello, accept, binding)).toHaveLength(32);
  });

  it('gives a different key for any change to either frame, with the same shared secret', () => {
    const keys = new Set([key(shared, hello, accept)]);
    // The tag, the version, the KEM part, the signature, and the last byte.
    const positions = [0, 1, 2, 3, 800, 1666, 1667, 4000, HANDSHAKE_FRAME_BYTES - 1];
    for (const at of positions) {
      keys.add(key(shared, withByte(hello, at), accept));
      keys.add(key(shared, hello, withByte(accept, at)));
    }
    // A frame cut short or with something added, the frames swapped, and one frame alone.
    keys.add(key(shared, hello.subarray(0, hello.length - 1), accept));
    keys.add(key(shared, hello, new Uint8Array([...accept, 0])));
    keys.add(key(shared, accept, hello));
    keys.add(key(shared, hello, new Uint8Array(0)));
    keys.add(key(shared, new Uint8Array(0), accept));
    // The unchanged key plus one per change: no two the same.
    expect(keys.size).toBe(1 + positions.length * 2 + 5);
  });

  it('gives a different key for a different shared secret, with the same frames', () => {
    expect(key(withByte(shared, 0), hello, accept)).not.toBe(key(shared, hello, accept));
  });

  it('gives a different key for another request or other devices, with the same frames', () => {
    const other = (patch: Partial<Parameters<typeof handshakeBinding>[0]>) =>
      key(shared, hello, accept, handshakeBinding({ ...auths.holder, ...patch }));
    const keys = new Set([
      key(shared, hello, accept),
      other({ requestId: 'request-2' }),
      other({ requester: { userId: 'bob', deviceId: 'bob-other' } }),
      other({ holder: { userId: 'mallory', deviceId: 'alice-device' } }),
      // The two ends swapped.
      other({ requester: auths.holder.holder, holder: auths.holder.requester }),
    ]);
    expect(keys.size).toBe(5);
  });
});

describe('post-quantum channel', () => {
  it('opens with a signed ML-KEM-1024 + P-384 handshake, then the pipe only carries ciphertext', async () => {
    const { raw, holder, requester } = await sealedPair();
    // HELLO: tag, version, KEM public key, signature. ACCEPT: tag, version, ciphertext, signature.
    expect(head(raw.requester.sent[0]!)).toEqual([0x01, 4]);
    expect((raw.requester.sent[0] as ArrayBuffer).byteLength).toBe(2 + 1665 + 4627);
    expect(head(raw.holder.sent[0]!)).toEqual([0x02, 4]);
    expect((raw.holder.sent[0] as ArrayBuffer).byteLength).toBe(2 + 1665 + 4627);
    expect(HANDSHAKE_FRAME_BYTES).toBe(6294);

    const atHolder = received(holder);
    const atRequester = received(requester);
    requester.send('{"t":"get","requestId":"secret-request","offset":0}');
    holder.send(new TextEncoder().encode('PLAINTEXT-FILE-BYTES').buffer);
    holder.send('{"t":"done"}');
    await vi.waitFor(() => expect(atRequester).toHaveLength(2));

    expect(atHolder).toEqual(['{"t":"get","requestId":"secret-request","offset":0}']);
    expect(atRequester[0]).toBeInstanceOf(ArrayBuffer);
    expect(text(atRequester[0]!)).toBe('PLAINTEXT-FILE-BYTES');
    expect(atRequester[1]).toBe('{"t":"done"}');

    const wire = [...raw.requester.sent, ...raw.holder.sent];
    expect(wire).toHaveLength(5);
    for (const frame of wire) {
      expect(typeof frame).not.toBe('string');
      for (const secret of ['secret-request', 'PLAINTEXT', '{"t":', '"done"'])
        expect(contains(frame, secret)).toBe(false);
    }
    // Type byte + GCM tag on top of the payload.
    expect((raw.holder.sent[1] as ArrayBuffer).byteLength).toBe(20 + SEAL_OVERHEAD);
    expect(holder.maxMessageSize).toBe(raw.holder.maxMessageSize - SEAL_OVERHEAD);
  });

  it('makes a new key for every channel', async () => {
    const a = await sealedPair();
    const b = await sealedPair();
    a.holder.send('same');
    b.holder.send('same');
    await vi.waitFor(() => expect(b.raw.holder.sent).toHaveLength(2));
    await vi.waitFor(() => expect(a.raw.holder.sent).toHaveLength(2));
    const hex = (f: Frame) => Buffer.from(f as ArrayBuffer).toString('hex');
    expect(hex(a.raw.requester.sent[0]!)).not.toBe(hex(b.raw.requester.sent[0]!));
    expect(hex(a.raw.holder.sent[1]!)).not.toBe(hex(b.raw.holder.sent[1]!));
  });

  it('queues frames that arrive before a handler is set', async () => {
    const { raw, holder, requester } = await sealedPair();
    holder.send('early');
    await vi.waitFor(() => expect(raw.holder.sent).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(received(requester)).toEqual(['early']);
  });

  it('counts frames still being encrypted as buffered', async () => {
    const { holder } = await sealedPair();
    holder.send(new Uint8Array(40_000).buffer);
    expect(holder.bufferedAmount).toBeGreaterThanOrEqual(40_000);
  });

  it('closes on an altered frame', async () => {
    const { holder, requester, setTamper } = await sealedPair();
    const got = received(requester);
    const state = closedFlag(requester);
    setTamper((f) => {
      const copy = new Uint8Array(f as ArrayBuffer).slice();
      copy[copy.length - 1]! ^= 0xff;
      return [copy.buffer];
    });
    holder.send(new Uint8Array([1, 2, 3]).buffer);
    await vi.waitFor(() => expect(state.closed).toBe(true));
    expect(got).toEqual([]);
  });

  it('closes on a replayed frame', async () => {
    const { holder, requester, setTamper } = await sealedPair();
    const got = received(requester);
    const state = closedFlag(requester);
    setTamper((f) => [f, f]); // the relay sends every frame twice
    holder.send('{"t":"done"}');
    await vi.waitFor(() => expect(state.closed).toBe(true));
    expect(got).toEqual(['{"t":"done"}']);
  });

  it('closes on a dropped frame', async () => {
    const { holder, requester, setTamper } = await sealedPair();
    const got = received(requester);
    const state = closedFlag(requester);
    let dropped = false;
    setTamper((f) => (dropped ? [f] : ((dropped = true), [])));
    holder.send('first');
    holder.send('second');
    await vi.waitFor(() => expect(state.closed).toBe(true));
    expect(got).toEqual([]);
  });

  it('closes on a frame reflected back at its sender', async () => {
    const { raw, requester } = await sealedPair();
    const state = closedFlag(requester);
    requester.send('{"t":"get"}');
    await vi.waitFor(() => expect(raw.requester.sent).toHaveLength(2));
    raw.requester.onmessage?.(raw.requester.sent[1]!); // its own frame, bounced back
    await vi.waitFor(() => expect(state.closed).toBe(true));
  });

  it('refuses a handshake altered in transit: the signature no longer matches', async () => {
    for (const [tag, at] of [
      [0x01, 500], // the ML-KEM part of the HELLO's public key
      [0x02, 500], // the ACCEPT's ciphertext
      [0x02, 3000], // the ACCEPT's signature
    ] as const) {
      const p = pair();
      p.setTamper((f) => {
        const bytes = new Uint8Array(f as ArrayBuffer);
        if (bytes[0] !== tag || bytes.length !== HANDSHAKE_FRAME_BYTES) return [f];
        const copy = bytes.slice();
        copy[at]! ^= 0x01;
        return [copy.buffer];
      });
      const holder = codeOf(secureChannel(p.holder, 'holder', auths.holder));
      const requester = codeOf(secureChannel(p.requester, 'requester', auths.requester));
      const failed = tag === 0x01 ? holder : requester;
      expect(await failed).toBe('SIGNATURE');
      if (tag === 0x01) expect(p.holder.sent).toEqual([]); // the holder answers nothing
    }
  });

  it('refuses a first frame that isn’t a handshake (an older tab, or garbage)', async () => {
    const p = pair();
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    p.requester.send('{"t":"get","requestId":"r","offset":0}');
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.closed).toBe(true);

    const q = pair();
    const requester = secureChannel(q.requester, 'requester', auths.requester);
    q.holder.send(new Uint8Array(HANDSHAKE_FRAME_BYTES).buffer); // the right length, no ACCEPT tag
    expect(await codeOf(requester)).toBe('PROTOCOL');
    expect(q.requester.closed).toBe(true);
  });

  it('refuses a handshake from another protocol version', async () => {
    const p = pair();
    p.setTamper((f) => {
      const copy = new Uint8Array(f as ArrayBuffer).slice();
      if (copy[0] === 0x01) copy[1] = 3; // a HELLO from a tab that still has the previous version
      return [copy.buffer];
    });
    const holder = secureChannel(p.holder, 'holder', auths.holder);
    void secureChannel(p.requester, 'requester', auths.requester).catch(() => undefined);
    expect(await codeOf(holder)).toBe('VERSION');
    // All that went back is the version notice: no KEM ciphertext, no signature.
    expect(p.holder.sent.map(all)).toEqual([[0x02, 4]]);
  });

  describe('an invalid P-384 point', () => {
    // A KEM public key or ciphertext is ML-KEM's part, then P-384's: 0x04 ‖ x ‖ y, 97 bytes.
    const P384 = 97;
    const { requester: bob, holder: alice } = auths.devices;
    const attacks: [string, (point: Uint8Array) => void][] = [
      ['a point that isn’t on the curve', (p) => void (p[p.length - 1]! ^= 0x01)],
      ['the all-zero point', (p) => void p.fill(0, 1)],
      ['an unknown point prefix', (p) => void (p[0] = 0x05)],
      ['a compressed-point prefix on an uncompressed length', (p) => void (p[0] = 0x02)],
    ];

    // Validly signed by the requester's own key, so only the point can be what's refused.
    it('is refused by the holder, who answers nothing', async () => {
      // Control: the same frame, unmodified, is accepted.
      const { publicKey } = kem.keygen();
      const ok = pair();
      const accepted = secureChannel(ok.holder, 'holder', auths.holder);
      ok.requester.send(signedFrame(0x01, publicKey, bob).buffer as ArrayBuffer);
      await accepted;
      expect(head(ok.holder.sent[0]!)).toEqual([0x02, 4]);

      for (const [label, corrupt] of attacks) {
        const bad = publicKey.slice();
        corrupt(bad.subarray(bad.length - P384));
        const p = pair();
        const holder = secureChannel(p.holder, 'holder', auths.holder);
        p.requester.send(signedFrame(0x01, bad, bob).buffer as ArrayBuffer);
        expect(await codeOf(holder), label).toBe('PROTOCOL');
        expect(p.holder.closed, label).toBe(true);
        expect(p.holder.sent, label).toEqual([]);
      }
    });

    it('is refused by the requester, in the holder’s answer', async () => {
      const { cipherText } = kem.encapsulate(kem.keygen().publicKey);

      for (const [label, corrupt] of attacks) {
        const bad = cipherText.slice();
        corrupt(bad.subarray(bad.length - P384));
        const p = pair();
        const requester = secureChannel(p.requester, 'requester', auths.requester);
        await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
        const hello = new Uint8Array(p.requester.sent[0] as ArrayBuffer);
        p.holder.send(signedFrame(0x02, bad, alice, hello).buffer as ArrayBuffer);
        expect(await codeOf(requester), label).toBe('PROTOCOL');
        expect(p.requester.closed, label).toBe(true);
      }
    });
  });

  it('gives up when the other side never answers', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      const requester = codeOf(secureChannel(p.requester, 'requester', auths.requester));
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS + 1);
      expect(await requester).toBe('TIMEOUT');
      expect(p.requester.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails the handshake when the pipe closes first', async () => {
    const p = pair();
    const requester = codeOf(secureChannel(p.requester, 'requester', auths.requester));
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
    p.holder.kill();
    expect(await requester).toBe('CLOSED');
  });
});

describe('device keys in the handshake', () => {
  it('sends nothing to a device it doesn’t trust, and the holder answers nothing to one', async () => {
    const p = pair();
    const a = handshakeAuths({ trust: { holder: null } });
    expect(await codeOf(secureChannel(p.requester, 'requester', a.requester))).toBe(
      'UNTRUSTED_DEVICE',
    );
    expect(p.requester.sent).toEqual([]);
    expect(p.requester.closed).toBe(true);

    const q = pair();
    const b = handshakeAuths({ trust: { requester: null } });
    const holder = codeOf(secureChannel(q.holder, 'holder', b.holder));
    void secureChannel(q.requester, 'requester', b.requester).catch(() => undefined);
    expect(await holder).toBe('UNTRUSTED_DEVICE');
    expect(q.holder.sent).toEqual([]);
  });

  it('refuses a signature made by a key other than the one it trusts for that device', async () => {
    const someoneElse = testDevice('bob', 'bob-device');
    const a = handshakeAuths({ trust: { requester: someoneElse.publicKey } });
    const p = pair();
    const holder = codeOf(secureChannel(p.holder, 'holder', a.holder));
    void secureChannel(p.requester, 'requester', a.requester).catch(() => undefined);
    expect(await holder).toBe('SIGNATURE');
    expect(p.holder.sent).toEqual([]);
  });

  it('refuses when the two sides disagree on the request or the devices', async () => {
    for (const patch of [
      { requestId: 'request-2' },
      { holder: { userId: 'alice', deviceId: 'alice-other' } },
      { requester: { userId: 'mallory', deviceId: 'bob-device' } },
    ]) {
      const p = pair();
      const holderSide = { ...auths.holder, ...patch };
      const holder = codeOf(secureChannel(p.holder, 'holder', holderSide));
      void secureChannel(p.requester, 'requester', auths.requester).catch(() => undefined);
      expect(await holder, JSON.stringify(patch)).toBe('SIGNATURE');
    }
  });
});

describe('a tab on another handshake version (it asks for a reload)', () => {
  beforeEach(resetOutdated);
  afterAll(resetOutdated);

  /** A frame that starts tag ‖ version, `length` bytes long (another version's may be any length). */
  const fromVersion = (tag: number, version: number, length = 2) => {
    const f = new Uint8Array(length).fill(0xa5);
    f[0] = tag;
    f[1] = version;
    return f.buffer;
  };
  /** The code, and the other side's version when it is VERSION. */
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => 'resolved',
      (e: unknown) =>
        e instanceof HandshakeError
          ? [e.code, e.peerVersion].filter((x) => x !== undefined).join(' ')
          : String(e),
    );
  /** A real requester that has sent its HELLO and gets `reply` from the holder. */
  async function requesterGets(reply: Frame) {
    const p = pair();
    const requester = outcome(secureChannel(p.requester, 'requester', auths.requester));
    await vi.waitFor(() => expect(p.requester.sent).toHaveLength(1));
    p.holder.send(reply);
    return { result: await requester, closed: p.requester.closed };
  }

  it('the holder answers a newer HELLO from a trusted device with the 2-byte notice alone', async () => {
    for (const length of [2, HANDSHAKE_FRAME_BYTES, 9000]) {
      resetOutdated();
      const p = pair();
      const holder = outcome(secureChannel(p.holder, 'holder', auths.holder));
      const atRequester = received(p.requester);
      p.requester.send(fromVersion(0x01, 5, length));
      expect(await holder, `${length}`).toBe('VERSION 5');
      // Exactly ACCEPT ‖ 4: no KEM ciphertext, no signature. Then the channel closes.
      expect(p.holder.sent.map(all)).toEqual([[0x02, HANDSHAKE_VERSION]]);
      await vi.waitFor(() => expect(atRequester).toHaveLength(1));
      expect(atRequester.map(all)).toEqual([[0x02, 4]]);
      expect(p.holder.closed).toBe(true);
      // The holder is the older one here: it asks for a reload.
      expect(isOutdated()).toBe(true);
    }
  });

  it('the holder sends an untrusted device on another version nothing at all', async () => {
    const b = handshakeAuths({ trust: { requester: null } });
    for (const version of [5, 3]) {
      const p = pair();
      const holder = outcome(secureChannel(p.holder, 'holder', b.holder));
      p.requester.send(fromVersion(0x01, version, HANDSHAKE_FRAME_BYTES));
      expect(await holder).toBe('UNTRUSTED_DEVICE');
      expect(p.holder.sent).toEqual([]);
    }
    expect(isOutdated()).toBe(false);
  });

  it('the holder answers an older HELLO with the notice too, but isn’t the one told to reload', async () => {
    const p = pair();
    const holder = outcome(secureChannel(p.holder, 'holder', auths.holder));
    p.requester.send(fromVersion(0x01, 3, HANDSHAKE_FRAME_BYTES));
    expect(await holder).toBe('VERSION 3');
    expect(p.holder.sent.map(all)).toEqual([[0x02, 4]]);
    expect(isOutdated()).toBe(false);
  });

  it('a requester given a notice or ACCEPT from a newer version fails and asks for a reload', async () => {
    for (const length of [2, HANDSHAKE_FRAME_BYTES, 9000]) {
      resetOutdated();
      expect(await requesterGets(fromVersion(0x02, 5, length)), `${length}`).toEqual({
        result: 'VERSION 5',
        closed: true,
      });
      expect(isOutdated()).toBe(true);
    }
  });

  it('a requester given a notice from an older version fails, and isn’t told to reload', async () => {
    for (const version of [3, 1, 0]) {
      expect(await requesterGets(fromVersion(0x02, version))).toEqual({
        result: `VERSION ${version}`,
        closed: true,
      });
    }
    expect(isOutdated()).toBe(false);
  });

  it('is still PROTOCOL for a wrong tag, a frame too short, or a notice in its own version', async () => {
    for (const reply of [
      fromVersion(0x03, 5), // no such tag
      fromVersion(0x01, 5), // a HELLO, sent to the requester
      new Uint8Array([0x02]).buffer, // one byte: no version
      new Uint8Array(0).buffer,
      fromVersion(0x02, HANDSHAKE_VERSION), // its own version: a cut-short ACCEPT
      '\u0002\u0005',
    ] as Frame[])
      expect((await requesterGets(reply)).result).toBe('PROTOCOL');
    for (const hello of [fromVersion(0x02, 5), new Uint8Array([0x01]).buffer]) {
      const p = pair();
      const holder = outcome(secureChannel(p.holder, 'holder', auths.holder));
      p.requester.send(hello);
      expect(await holder).toBe('PROTOCOL');
      expect(p.holder.sent).toEqual([]);
    }
    expect(isOutdated()).toBe(false);
  });
});
