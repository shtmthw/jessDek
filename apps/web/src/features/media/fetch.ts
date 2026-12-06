import { digestAlgorithm } from '@/lib/digest';
import { parseControl, sendControl, type Channel, type ErrorCode } from './channel';
import { sniff } from './format';
import { MIN_PROGRESS_BYTES, PROGRESS_WINDOW_MS, TRANSFER_IDLE_MS } from './limits';
import { sink } from './worker';

/**
 * The requester's side of a transfer: receive, then verify size, hash and file signature. The
 * hash is SHA-384 for new files and SHA-256 for older ones; the expected digest's length says which.
 * A holder that stops moving the file along (`PROGRESS_WINDOW_MS`) is given up on as SLOW.
 */
export type TransferErrorCode =
  | ErrorCode
  | 'CLOSED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'PROTOCOL'
  /**
   * The holder didn't start (`head`) within TRANSFER_IDLE_MS, moved too little of the file in a
   * window, or held back `done`: a drip.
   */
  | 'SLOW';

export class TransferError extends Error {
  constructor(readonly code: TransferErrorCode) {
    super(code);
    this.name = 'TransferError';
  }
  /** The bytes can't be trusted: start over with another holder. */
  get integrity() {
    return this.code === 'HASH' || this.code === 'SIZE' || this.code === 'TYPE';
  }
}

export interface Expected {
  digest: string;
  size: number;
  mime: string;
}

/**
 * A download in progress, kept for the session so a dropped transfer resumes where it stopped.
 * The bytes themselves live in the worker.
 */
export interface Sink {
  readonly key: string;
  received: number;
}

const sinks = new Map<string, Sink>();

export function getSink(key: string): Sink {
  let s = sinks.get(key);
  if (!s) sinks.set(key, (s = { key, received: 0 }));
  return s;
}

/** Throws the partial bytes away (failed verification, or cancelled). */
export function resetSink(key: string): void {
  sinks.delete(key);
  sink.abort(key);
}

export function clearSinks(): void {
  sinks.clear();
  sink.clear();
}

export function fetchOver(
  channel: Channel,
  { requestId, expected }: { requestId: string; expected: Expected },
  target: Sink,
  onProgress?: (received: number) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    let settled = false;
    let gotHead = false;
    let idle: ReturnType<typeof setTimeout>;
    // The deadline for `head`, then the progress window's timer (both below).
    let headBy: ReturnType<typeof setTimeout> | undefined = undefined;
    let progress: ReturnType<typeof setInterval> | undefined = undefined;

    const end = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      clearTimeout(headBy);
      clearInterval(progress);
      signal?.removeEventListener('abort', onAbort);
      channel.onmessage = null;
      channel.onclose = null;
      fn();
    };
    const fail = (code: TransferErrorCode, tell?: ErrorCode) =>
      end(() => {
        if (tell) sendControl(channel, { t: 'error', code: tell });
        if (code !== 'CLOSED') channel.close();
        reject(new TransferError(code));
      });
    const bump = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail('TIMEOUT'), TRANSFER_IDLE_MS);
    };
    function onAbort() {
      fail('CANCELLED');
    }
    if (signal?.aborted) return reject(new TransferError('CANCELLED'));
    signal?.addEventListener('abort', onAbort);

    // A digest of a length we don't know can't be checked, so nothing from it can be trusted.
    const algorithm = digestAlgorithm(expected.digest);
    if (!algorithm) return fail('HASH');

    channel.onclose = () => fail('CLOSED');
    channel.onmessage = (data) => {
      bump();
      if (typeof data !== 'string') {
        if (!gotHead) return fail('PROTOCOL');
        if (target.received + data.byteLength > expected.size) {
          resetSink(target.key);
          return fail('SIZE', 'SIZE');
        }
        target.received += data.byteLength;
        sink.write(target.key, data, algorithm); // transferred to the worker: don't touch `data` after this
        onProgress?.(target.received);
        return;
      }
      const msg = parseControl(data);
      if (!msg) return fail('PROTOCOL');
      switch (msg.t) {
        case 'head':
          if (msg.size !== expected.size) {
            resetSink(target.key);
            return fail('SIZE', 'SIZE');
          }
          if (!gotHead) {
            gotHead = true;
            clearTimeout(headBy);
            watchProgress();
          }
          return;
        case 'error':
          return fail(msg.code);
        case 'done':
          if (!gotHead) return fail('PROTOCOL');
          void verify();
          return;
        default:
          return;
      }
    };

    async function verify() {
      clearTimeout(idle);
      clearInterval(progress); // hashing a big file can take a while; it isn't the holder's time
      if (target.received !== expected.size) {
        resetSink(target.key);
        return fail('SIZE', 'SIZE');
      }
      sinks.delete(target.key);
      const result = await sink.finish(target.key, expected.mime);
      if (settled) return;
      if (result.size !== expected.size) return fail('SIZE', 'SIZE');
      if (result.digest !== expected.digest) return fail('HASH', 'HASH');
      if (!sniff(result.head, expected.mime)) return fail('TYPE', 'TYPE');
      end(() => {
        sendControl(channel, { t: 'ok' });
        resolve(result.blob);
      });
    }

    // From `head` on (the holder has a slot for us), every window must move the file on by
    // MIN_PROGRESS_BYTES (or to its end); once every byte is in, `done` must come within a window.
    // Only file bytes count: any frame resets `idle`, so without this a holder could drip one byte,
    // or an unknown control message, every 29 s forever.
    function watchProgress() {
      let windowStart = target.received;
      progress = setInterval(() => {
        const left = expected.size - windowStart;
        const moved = target.received - windowStart;
        if (left === 0 || moved < Math.min(MIN_PROGRESS_BYTES, left)) return fail('SLOW');
        windowStart = target.received;
      }, PROGRESS_WINDOW_MS);
    }

    // Before `head` the holder may be busy serving others (MAX_SERVES), but it must start within
    // TRANSFER_IDLE_MS of the request, however many other frames it sends meanwhile.
    headBy = setTimeout(() => fail('SLOW'), TRANSFER_IDLE_MS);
    bump();
    sendControl(channel, { t: 'get', requestId, offset: target.received });
  });
}
