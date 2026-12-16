import type { Job } from './openJobs';
import type { Reply } from './openWorker';
import type { ReactionWhere, SealedReaction } from './reactionSeal';
import type { MessageWhere, OpenedMessage, OpenFailure, SealedMessage } from './seal';

/**
 * Checking and opening stored messages and reactions off the main thread (openWorker.ts). Without Worker support
 * (jsdom tests, very old browsers), or if the worker can't load, the same code runs on this thread.
 * Both ends throw an `OpenError`'s code back as a rejection with that `code`.
 */

export class OpenRefused extends Error {
  constructor(readonly code: OpenFailure) {
    super(`Message refused: ${code}`);
    this.name = 'OpenRefused';
  }
}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void; job: Job };

let worker: Worker | null | undefined;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  worker = null;
  if (typeof Worker === 'undefined') return worker;
  try {
    const w = new Worker(new URL('./openWorker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (e: MessageEvent<Reply>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.ok) p.resolve(e.data.value);
      else p.reject(new OpenRefused(e.data.code as OpenFailure));
    };
    w.onerror = () => {
      // It failed to load: from now on, and for what was waiting, use this thread.
      worker = null;
      const waiting = [...pending.values()];
      pending.clear();
      for (const p of waiting) inThread(p.job).then(p.resolve, p.reject);
    };
    worker = w;
  } catch {
    worker = null;
  }
  return worker;
}

async function inThread(job: Job): Promise<unknown> {
  const [{ OpenError }, { runJob }] = await Promise.all([import('./seal'), import('./openJobs')]);
  try {
    return await runJob(job);
  } catch (err) {
    throw new OpenRefused(err instanceof OpenError ? err.code : 'OPEN');
  }
}

function run<T>(job: Job): Promise<T> {
  const w = getWorker();
  if (!w) return inThread(job) as Promise<T>;
  return new Promise<T>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject, job });
    // The worker gets its own copy of the epoch key (structured clone); the copy is cleared there
    // and the caller clears its own.
    w.postMessage({ id, job });
  });
}

/** Rejects with `OpenRefused('UNTRUSTED' | 'SIGNATURE')` unless the sender is trusted and signed it. */
export const verify = (
  where: MessageWhere,
  stored: SealedMessage,
  senderKey: Uint8Array | null,
): Promise<void> => run({ op: 'verify', where, stored, senderKey });

/** Opens a message `verify` accepted; rejects with `OpenRefused('OPEN' | 'MALFORMED')`. */
export const open = (
  where: MessageWhere,
  stored: SealedMessage,
  epochKey: Uint8Array,
): Promise<OpenedMessage> => run({ op: 'open', where, stored, epochKey: epochKey.slice() });

/** Rejects with `OpenRefused('UNTRUSTED' | 'SIGNATURE')` unless the reactor is trusted and signed it. */
export const verifyReaction = (
  where: ReactionWhere,
  stored: SealedReaction,
  senderKey: Uint8Array | null,
): Promise<void> => run({ op: 'verifyReaction', where, stored, senderKey });

/** Opens a reaction `verifyReaction` accepted, to the padded field inside (not yet checked). */
export const openReaction = (
  where: ReactionWhere,
  stored: SealedReaction,
  epochKey: Uint8Array,
): Promise<string> => run({ op: 'openReaction', where, stored, epochKey: epochKey.slice() });

/** Starts loading the suite and the worker, so the first chat opens without waiting for either. */
export function preload(): void {
  getWorker();
  void import('@/lib/pqc').catch(() => undefined);
}
