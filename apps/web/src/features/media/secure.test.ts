// @vitest-environment node
import { kem } from '@/lib/pqc';
import { HANDSHAKE_TIMEOUT_MS } from './limits';
import {
  HANDSHAKE_VERSION,
  HandshakeError,
  SEAL_OVERHEAD,
  secureChannel,
  sessionKey,
} from './secure';
import { pair } from './testChannels';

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

/** A pipe with the post-quantum layer on both ends, handshake done. */
async function sealedPair() {
  const p = pair();
  const [holder, requester] = await Promise.all([
    secureChannel(p.holder, 'holder'),
    secureChannel(p.requester, 'requester'),
  ]);
  return { ...p, raw: { holder: p.holder, requester: p.requester }, holder, requester };
}

describe('the key is bound to the handshake', () => {
  const shared = new Uint8Array(32).map((_, i) => i * 5 + 1);
  const frameOf = (tag: number, fill: number) => {
    const f = new Uint8Array(2 + 1665).fill(fill);
    f[0] = tag;
    f[1] = 2;
    return f;
  };
  const hello = frameOf(0x01, 0xa1);
  const accept = frameOf(0x02, 0xb2);
  const key = (s: Uint8Array, h: Uint8Array, a: Uint8Array) =>
    Buffer.from(sessionKey(s, h, a)).toString('hex');
  const withByte = (f: Uint8Array, at: number) => {
    const copy = f.slice();
    copy[at]! ^= 0x01;
    return copy;
  };

  it('gives both ends the same key for the same secret and the same two frames', () => {
    expect(key(shared, hello, accept)).toBe(key(shared.slice(), hello.slice(), accept.slice()));
    expect(sessionKey(shared, hello, accept)).toHaveLength(32);
  });

  it('gives a different key for any change to either frame, with the same shared secret', () => {
    const keys = new Set([key(shared, hello, accept)]);
    // The tag, the version, the first and last byte of the body, and some in between.
    const positions = [0, 1, 2, 3, 800, 1665, 1666];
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
});

describe('post-quantum channel', () => {
  it('opens with an ML-KEM-1024 + P-384 handshake, then the pipe only carries ciphertext', async () => {
    const { raw, holder, requester } = await sealedPair();
    // HELLO: tag, version, KEM public key. ACCEPT: tag, version, KEM ciphertext.
    expect(head(raw.requester.sent[0]!)).toEqual([0x01, 3]);
    expect((raw.requester.sent[0] as ArrayBuffer).byteLength).toBe(2 + 1665);
    expect(head(raw.holder.sent[0]!)).toEqual([0x02, 3]);
    expect((raw.holder.sent[0] as ArrayBuffer).byteLength).toBe(2 + 1665);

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

  it('ends up with mismatched keys when the handshake is altered, so nothing gets through', async () => {
    const p = pair();
    p.setTamper((f) => {
      const bytes = new Uint8Array(f as ArrayBuffer);
      if (bytes[0] !== 0x02 || bytes.length !== 2 + 1665) return [f];
      const copy = bytes.slice();
      copy[500]! ^= 0x01; // a flipped bit in the ML-KEM part of the ciphertext
      return [copy.buffer];
    });
    const [holder, requester] = await Promise.all([
      secureChannel(p.holder, 'holder'),
      secureChannel(p.requester, 'requester'),
    ]);
    const got = received(holder);
    const state = closedFlag(holder);
    requester.send('{"t":"get"}');
    await vi.waitFor(() => expect(state.closed).toBe(true));
    expect(got).toEqual([]);
  });

  it('refuses a first frame that isn’t a handshake (an older tab, or garbage)', async () => {
    const p = pair();
    const holder = secureChannel(p.holder, 'holder');
    p.requester.send('{"t":"get","requestId":"r","offset":0}');
    expect(await codeOf(holder)).toBe('PROTOCOL');
    expect(p.holder.closed).toBe(true);

    const q = pair();
    const requester = secureChannel(q.requester, 'requester');
    q.holder.send(new Uint8Array(2 + 1665).buffer); // the right length, but no ACCEPT tag
    expect(await codeOf(requester)).toBe('PROTOCOL');
    expect(q.requester.closed).toBe(true);
  });

  it('refuses a handshake from another protocol version', async () => {
    const p = pair();
    p.setTamper((f) => {
      const copy = new Uint8Array(f as ArrayBuffer).slice();
      if (copy[0] === 0x01) copy[1] = 1; // a HELLO from a tab that still has the previous version
      return [copy.buffer];
    });
    const holder = secureChannel(p.holder, 'holder');
    void secureChannel(p.requester, 'requester').catch(() => undefined);
    expect(await codeOf(holder)).toBe('PROTOCOL');
  });

  describe('an invalid P-384 point', () => {
    // A KEM public key or ciphertext is ML-KEM's part, then P-384's: 0x04 ‖ x ‖ y, 97 bytes.
    const P384 = 97;
    const frame = (tag: number, body: Uint8Array) => {
      const bytes = new Uint8Array(2 + body.length);
      bytes[0] = tag;
      bytes[1] = HANDSHAKE_VERSION;
      bytes.set(body, 2);
      return bytes;
    };
    const attacks: [string, (point: Uint8Array) => void][] = [
      ['a point that isn’t on the curve', (p) => void (p[p.length - 1]! ^= 0x01)],
      ['the all-zero point', (p) => void p.fill(0, 1)],
      ['an unknown point prefix', (p) => void (p[0] = 0x05)],
      ['a compressed-point prefix on an uncompressed length', (p) => void (p[0] = 0x02)],
    ];

    it('is refused by the holder, who answers nothing', async () => {
      // Control: the same frame, unmodified, is accepted.
      const { publicKey } = kem.keygen();
      const ok = pair();
      const accepted = secureChannel(ok.holder, 'holder');
      ok.requester.send(frame(0x01, publicKey).buffer);
      await accepted;
      expect(head(ok.holder.sent[0]!)).toEqual([0x02, 3]);

      for (const [label, corrupt] of attacks) {
        const bad = publicKey.slice();
        corrupt(bad.subarray(bad.length - P384));
        const p = pair();
        const holder = secureChannel(p.holder, 'holder');
        p.requester.send(frame(0x01, bad).buffer);
        expect(await codeOf(holder), label).toBe('PROTOCOL');
        expect(p.holder.closed, label).toBe(true);
        expect(p.holder.sent, label).toEqual([]);
      }
    });

    it('is refused by the requester, in the holder’s answer', async () => {
      const probe = pair();
      void secureChannel(probe.requester, 'requester').catch(() => undefined);
      const hello = new Uint8Array(probe.requester.sent[0] as ArrayBuffer);
      const { cipherText } = kem.encapsulate(hello.subarray(2));

      for (const [label, corrupt] of attacks) {
        const bad = cipherText.slice();
        corrupt(bad.subarray(bad.length - P384));
        const p = pair();
        const requester = secureChannel(p.requester, 'requester');
        p.holder.send(frame(0x02, bad).buffer);
        expect(await codeOf(requester), label).toBe('PROTOCOL');
        expect(p.requester.closed, label).toBe(true);
      }
    });
  });

  it('gives up when the other side never answers', async () => {
    vi.useFakeTimers();
    try {
      const p = pair();
      const requester = codeOf(secureChannel(p.requester, 'requester'));
      await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS + 1);
      expect(await requester).toBe('TIMEOUT');
      expect(p.requester.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails the handshake when the pipe closes first', async () => {
    const p = pair();
    const requester = codeOf(secureChannel(p.requester, 'requester'));
    p.holder.kill();
    expect(await requester).toBe('CLOSED');
  });
});
