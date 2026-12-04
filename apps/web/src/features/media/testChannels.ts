import { sign } from '@/lib/pqc';
import type { Channel } from './channel';
import type { HandshakeAuth, Party } from './secure';

type Frame = string | ArrayBuffer;

/**
 * Test-only: two connected channel ends. Delivery is one frame per macrotask, so a fast sender
 * really does build up `bufferedAmount` and has to respect backpressure. `dropAfter` closes the
 * pipe once that many file bytes have been delivered. `setTamper` makes the pipe act like a hostile
 * relay: each frame in flight, either way, is replaced by whatever the function returns.
 */
export function pair({ dropAfter = Infinity } = {}) {
  let delivered = 0;
  let tamper: ((frame: Frame) => Frame[]) | null = null;
  class End implements Channel {
    other!: End;
    bufferedAmount = 0;
    bufferedAmountLowThreshold = 0;
    maxBuffered = 0;
    onbufferedamountlow: (() => void) | null = null;
    onmessage: ((data: string | ArrayBuffer) => void) | null = null;
    onclose: (() => void) | null = null;
    readonly maxMessageSize = 64 * 1024;
    closed = false;
    dead = false;
    pumping = false;
    sent: (string | ArrayBuffer)[] = [];
    private queue: (string | ArrayBuffer)[] = [];

    send(data: string | ArrayBuffer) {
      if (this.closed) throw new Error('closed');
      this.sent.push(data);
      this.queue.push(data);
      this.bufferedAmount += size(data);
      this.maxBuffered = Math.max(this.maxBuffered, this.bufferedAmount);
      if (!this.pumping) {
        this.pumping = true;
        setTimeout(() => this.pump(), 0);
      }
    }
    private pump() {
      const data = this.queue.shift();
      if (data === undefined || this.dead) {
        this.pumping = false;
        if (this.closed) this.fireClose();
        return;
      }
      const before = this.bufferedAmount;
      this.bufferedAmount -= size(data);
      if (
        before > this.bufferedAmountLowThreshold &&
        this.bufferedAmount <= this.bufferedAmountLowThreshold
      )
        this.onbufferedamountlow?.();
      if (typeof data !== 'string') delivered += data.byteLength;
      for (const frame of tamper ? tamper(data) : [data]) this.other.onmessage?.(frame);
      if (delivered >= dropAfter) return this.kill();
      setTimeout(() => this.pump(), 0);
    }
    /** Like the real thing: what was already sent is still delivered, then both ends close. */
    close() {
      if (this.closed) return;
      this.closed = this.other.closed = true;
      if (!this.pumping && !this.other.pumping) this.fireClose();
    }
    /** The connection drops: anything in flight is lost. */
    kill() {
      this.dead = this.other.dead = true;
      this.closed = this.other.closed = true;
      this.fireClose();
    }
    private fired = false;
    private fireClose() {
      if (this.fired || this.other.pumping) return;
      this.fired = this.other.fired = true;
      setTimeout(() => {
        this.onclose?.();
        this.other.onclose?.();
      }, 0);
    }
  }
  const size = (d: string | ArrayBuffer) => (typeof d === 'string' ? d.length : d.byteLength);
  const holder = new End();
  const requester = new End();
  holder.other = requester;
  requester.other = holder;
  return { holder, requester, setTamper: (fn: typeof tamper) => (tamper = fn) };
}

/** Test-only: a device with a real ML-DSA-87 key pair. */
export interface TestDevice extends Party {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
}

export function testDevice(userId: string, deviceId = `${userId}-device`): TestDevice {
  const { publicKey, secretKey } = sign.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return { userId, deviceId, publicKey, secretKey };
}

// Made once: key generation is cheap, but there are many handshakes in the tests.
let defaults: { requester: TestDevice; holder: TestDevice } | null = null;
export const defaultDevices = () =>
  (defaults ??= { requester: testDevice('bob'), holder: testDevice('alice') });

/** The HandshakeAuth one side would build: signs with `self`, trusts `peerKey` for the other. */
export function authFor(
  self: TestDevice,
  roles: { requestId: string; requester: Party; holder: Party },
  peerKey: Uint8Array | null,
): HandshakeAuth {
  return {
    requestId: roles.requestId,
    requester: { userId: roles.requester.userId, deviceId: roles.requester.deviceId },
    holder: { userId: roles.holder.userId, deviceId: roles.holder.deviceId },
    sign: (message) => sign.sign('media', message, self.secretKey),
    peerKey: async () => peerKey,
  };
}

/**
 * Both sides' HandshakeAuth for one request, each trusting the other's real key unless told
 * otherwise (`trust.requester` is what the holder holds for the requester, and the other way).
 */
export function handshakeAuths({
  requestId = 'request-1',
  requester = defaultDevices().requester,
  holder = defaultDevices().holder,
  trust = {},
}: {
  requestId?: string;
  requester?: TestDevice;
  holder?: TestDevice;
  trust?: { requester?: Uint8Array | null; holder?: Uint8Array | null };
} = {}) {
  const roles = { requestId, requester, holder };
  return {
    requester: authFor(
      requester,
      roles,
      trust.holder === undefined ? holder.publicKey : trust.holder,
    ),
    holder: authFor(
      holder,
      roles,
      trust.requester === undefined ? requester.publicKey : trust.requester,
    ),
    devices: { requester, holder },
  };
}
