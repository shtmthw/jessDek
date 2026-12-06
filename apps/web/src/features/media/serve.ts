import { parseControl, sendControl, type Channel } from './channel';
import {
  ACK_WAIT_MS,
  HIGH_WATER,
  LOW_WATER,
  MAX_SERVES,
  MIN_PROGRESS_BYTES,
  PROGRESS_WINDOW_MS,
  REQUEST_TTL_MS,
  TRANSFER_IDLE_MS,
} from './limits';
import * as store from './store';
import { startServe } from './transfers';

/**
 * The holder's side of a transfer. A holder serves only the hash the server named, only to that
 * request's requester device, and only if it holds that file *for that conversation*. That last
 * check blocks "put a hash guessed from another chat into a fake attachment" (MEDIA_PLAN.md S6).
 */
export interface Authorization {
  digest: string;
  conversationId: string;
  requesterPeerId: string;
  requesterUserId: string;
  /** The requester's device, stamped by the server: its key must sign the handshake. */
  requesterDeviceId: string;
  expiresAt: number;
}

/** Requests this tab answered HAVE to, by request id. */
export const authorized = new Map<string, Authorization>();

export function authorize(requestId: string, auth: Omit<Authorization, 'expiresAt'>): void {
  const now = Date.now();
  for (const [id, a] of authorized) if (a.expiresAt <= now) authorized.delete(id);
  authorized.set(requestId, { ...auth, expiresAt: now + REQUEST_TTL_MS });
}

/** A live authorization for this request from this peer, or undefined. */
export function authorizationFor(
  requestId: string,
  remotePeerId: string,
): Authorization | undefined {
  const auth = authorized.get(requestId);
  if (!auth || auth.requesterPeerId !== remotePeerId || auth.expiresAt <= Date.now())
    return undefined;
  return auth;
}

// At most MAX_SERVES at once per tab; the rest wait their turn.
let running = 0;
const waiting: (() => void)[] = [];
async function slot(): Promise<() => void> {
  if (running >= MAX_SERVES) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running -= 1;
    waiting.shift()?.();
  };
}

/**
 * Serves one file over `channel` to `remotePeerId`, then closes the channel. `requestId` is the
 * request the channel's handshake was signed for: the requester can't ask for another one on it.
 *
 * A requester can't hold the channel, or one of this tab's MAX_SERVES slots, for as long as it
 * likes: it must ask within TRANSFER_IDLE_MS, then take the file at the pace a downloader demands
 * of a holder (PROGRESS_WINDOW_MS, MIN_PROGRESS_BYTES), counted as bytes that left this side's
 * buffer. One that never reads, or reads a byte now and then, is dropped and its slot freed.
 */
export function serve(channel: Channel, remotePeerId: string, requestId: string): Promise<void> {
  return new Promise<void>((resolve) => {
    let closed = false;
    let stop: (() => void) | null = null;
    let onAck: ((ok: boolean) => void) | null = null;
    /** Wakes a send loop waiting for the buffer to drain, so it sees `closed` and ends. */
    let wake: (() => void) | null = null;
    let progress: ReturnType<typeof setInterval> | undefined = undefined;
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(asked);
      clearInterval(progress);
      wake?.();
      stop?.();
      try {
        channel.close();
      } catch {
        /* already closed */
      }
      resolve();
    };
    // The requester asks as soon as the channel is up; one that never does is let go.
    const asked = setTimeout(finish, TRANSFER_IDLE_MS);
    channel.onclose = () => {
      onAck?.(false);
      finish();
    };

    let started = false;
    channel.onmessage = (data) => {
      if (typeof data !== 'string') return; // the requester never sends bytes
      const msg = parseControl(data);
      if (!msg) return;
      if (msg.t === 'get' && !started) {
        started = true;
        clearTimeout(asked);
        if (msg.requestId !== requestId) {
          sendControl(channel, { t: 'error', code: 'UNAUTHORIZED' });
          return finish();
        }
        void run(msg.requestId, msg.offset);
      } else if (msg.t === 'ok') onAck?.(true);
      else if (msg.t === 'error') {
        onAck?.(false);
        finish();
      }
    };

    async function run(requestId: string, offset: number) {
      const auth = authorizationFor(requestId, remotePeerId);
      if (!auth) {
        sendControl(channel, { t: 'error', code: 'UNAUTHORIZED' });
        return finish();
      }
      if (!(await store.hasAsync(auth.digest, auth.conversationId))) {
        sendControl(channel, { t: 'error', code: 'NOT_FOUND' });
        return finish();
      }
      const blob = await store.get(auth.digest);
      if (!blob) {
        sendControl(channel, { t: 'error', code: 'NOT_FOUND' });
        return finish();
      }
      if (!Number.isInteger(offset) || offset < 0 || offset > blob.size) {
        sendControl(channel, { t: 'error', code: 'SIZE' });
        return finish();
      }

      const release = await slot();
      if (closed) return release();
      const share = startServe(auth.digest, auth.requesterUserId, blob.size, offset);
      stop = () => {
        share.end();
        release();
      };

      channel.bufferedAmountLowThreshold = LOW_WATER;
      const drained = () =>
        new Promise<void>((resume) => {
          wake = channel.onbufferedamountlow = () => {
            wake = channel.onbufferedamountlow = null;
            resume();
          };
        });

      sendControl(channel, { t: 'head', size: blob.size, mime: blob.type });
      const size = channel.maxMessageSize;
      const read = (at: number) => blob.slice(at, at + size).arrayBuffer();
      let at = offset;

      // Each window, the requester must take MIN_PROGRESS_BYTES of the file (or the rest of it).
      // What it took is what was handed over minus what still sits in this side's buffer.
      const taken = () => Math.max(offset, at - channel.bufferedAmount);
      let windowStart = taken();
      progress = setInterval(() => {
        const now = taken();
        const left = blob.size - windowStart;
        if (left > 0 && now - windowStart < Math.min(MIN_PROGRESS_BYTES, left)) return finish();
        windowStart = now;
      }, PROGRESS_WINDOW_MS);

      try {
        let next = at < blob.size ? read(at) : null;
        while (next && !closed) {
          const chunk = await next;
          const after = at + chunk.byteLength;
          next = after < blob.size ? read(after) : null; // read ahead while this one sends
          if (!closed && channel.bufferedAmount > HIGH_WATER) await drained();
          if (closed) return;
          channel.send(chunk);
          at = after;
          share.progress(at);
        }
      } catch {
        return finish();
      }
      // Everything is handed over; ACK_WAIT_MS bounds what's left (draining, verifying, `ok`).
      clearInterval(progress);
      if (closed) return;
      sendControl(channel, { t: 'done' });

      // Wait for the requester to verify; it then becomes a holder too.
      await new Promise<void>((done) => {
        const timer = setTimeout(() => done(), ACK_WAIT_MS);
        onAck = () => {
          clearTimeout(timer);
          done();
        };
      });
      finish();
    }
  });
}

export function clearServes(): void {
  authorized.clear();
}
