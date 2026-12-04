// @vitest-environment node
import { relayChannel } from './relay';
import { secureChannel } from './secure';
import { handshakeAuths } from './testChannels';

vi.mock('./wsRequest', () => ({ wsRequest: vi.fn(), signal: vi.fn() }));

/** Two fake WebSockets joined by a "relay" that records every frame it forwards. */
function sockets() {
  const wire: Uint8Array[] = [];
  class FakeSocket extends EventTarget {
    other!: FakeSocket;
    readyState = 1;
    bufferedAmount = 0;
    binaryType = 'arraybuffer';
    onmessage: ((e: { data: ArrayBuffer | string }) => void) | null = null;
    send(data: Uint8Array) {
      const frame = new Uint8Array(data);
      wire.push(frame);
      setTimeout(() => this.other.onmessage?.({ data: frame.slice().buffer }), 0);
    }
    close() {
      if (this.readyState === 3) return;
      this.readyState = this.other.readyState = 3;
      setTimeout(() => {
        this.dispatchEvent(new Event('close'));
        this.other.dispatchEvent(new Event('close'));
      }, 0);
    }
  }
  const a = new FakeSocket();
  const b = new FakeSocket();
  a.other = b;
  b.other = a;
  return { a, b, wire };
}

vi.stubGlobal('WebSocket', { OPEN: 1 });

const asWs = (s: unknown) => s as WebSocket;
const contains = (hay: Uint8Array, needle: string) =>
  Buffer.from(hay).includes(Buffer.from(needle));

describe('relay framing', () => {
  it('sends type-prefixed frames and queues what arrives before a handler is set', async () => {
    const { a, b, wire } = sockets();
    const requester = relayChannel(asWs(a));
    const holder = relayChannel(asWs(b));
    requester.send('{"t":"ok"}');
    requester.send(new Uint8Array([7, 8, 9]).buffer);
    await vi.waitFor(() => expect(wire).toHaveLength(2));
    await new Promise((r) => setTimeout(r, 10));
    const got: (string | ArrayBuffer)[] = [];
    holder.onmessage = (d) => got.push(d);
    expect(got[0]).toBe('{"t":"ok"}');
    expect([...new Uint8Array(got[1] as ArrayBuffer)]).toEqual([7, 8, 9]);
    expect(wire[0]![0]).toBe(0);
    expect(wire[1]![0]).toBe(1);
  });

  it('closes on a frame outside the protocol', async () => {
    for (const data of ['text', new Uint8Array([9, 1]).buffer]) {
      const { a } = sockets();
      const channel = relayChannel(asWs(a));
      let closed = false;
      channel.onclose = () => (closed = true);
      a.onmessage?.({ data });
      await vi.waitFor(() => expect(closed).toBe(true));
    }
  });

  it('carries nothing but the handshake and ciphertext once sealed', async () => {
    const auths = handshakeAuths();
    const { a, b, wire } = sockets();
    const [requester, holder] = await Promise.all([
      secureChannel(relayChannel(asWs(a)), 'requester', auths.requester),
      secureChannel(relayChannel(asWs(b)), 'holder', auths.holder),
    ]);
    const atHolder: (string | ArrayBuffer)[] = [];
    holder.onmessage = (d) => atHolder.push(d);
    const atRequester: (string | ArrayBuffer)[] = [];
    requester.onmessage = (d) => atRequester.push(d);

    requester.send('{"t":"get","requestId":"secret-request","offset":0}');
    holder.send(new TextEncoder().encode('PLAINTEXT-FILE-BYTES').buffer);
    await vi.waitFor(() => expect(atRequester).toHaveLength(1));
    expect(atHolder).toEqual(['{"t":"get","requestId":"secret-request","offset":0}']);

    expect(wire).toHaveLength(4); // HELLO, ACCEPT, then one sealed frame each way
    for (const frame of wire) {
      expect(frame[0]).toBe(1); // binary, so the relay can't even tell control from file bytes
      expect(contains(frame, 'secret-request')).toBe(false);
      expect(contains(frame, 'PLAINTEXT')).toBe(false);
    }
  });
});
