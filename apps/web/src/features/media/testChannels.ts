import type { Channel } from './channel';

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
