import {
  OpenError,
  openVerified,
  verifyMessage,
  type MessageWhere,
  type SealedMessage,
} from './seal';

/**
 * The worker that checks and opens stored messages (CRYPTO.md §3, message encryption step 6):
 * verifying an ML-DSA-87 signature takes about 3 ms and opening a message about as long, so a chat
 * of thirty messages would stall the page for a tenth of a second on its own thread. Everything it
 * needs comes in the request (the place the receiver checked, the stored bytes, the keys); it
 * keeps nothing, and clears the epoch key it was given as soon as it has used it.
 */

export type Job =
  | { op: 'verify'; where: MessageWhere; stored: SealedMessage; senderKey: Uint8Array | null }
  | { op: 'open'; where: MessageWhere; stored: SealedMessage; epochKey: Uint8Array };

export type Reply =
  { id: number; ok: true; value?: unknown } | { id: number; ok: false; code: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<{ id: number; job: Job }>) => void) | null;
  postMessage(message: Reply): void;
};

scope.onmessage = async (e) => {
  const { id, job } = e.data;
  try {
    if (job.op === 'verify') {
      verifyMessage(job.where, job.stored, job.senderKey);
      scope.postMessage({ id, ok: true });
    } else {
      try {
        scope.postMessage({
          id,
          ok: true,
          value: await openVerified(job.where, job.stored, job.epochKey),
        });
      } finally {
        job.epochKey.fill(0);
      }
    }
  } catch (err) {
    scope.postMessage({ id, ok: false, code: err instanceof OpenError ? err.code : 'OPEN' });
  }
};
