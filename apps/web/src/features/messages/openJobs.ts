import { openVerified, verifyMessage, type MessageWhere, type SealedMessage } from './seal';
import {
  openVerifiedReaction,
  verifyReaction,
  type ReactionWhere,
  type SealedReaction,
} from './reactionSeal';

/**
 * One job of checking or opening (a message's or a reaction's), the same code in the worker
 * (openWorker.ts) and, without one, on the main thread (opener.ts). Everything it needs comes in the
 * job; it keeps nothing and clears the epoch key it was handed, used or not.
 */

export type Job =
  | { op: 'verify'; where: MessageWhere; stored: SealedMessage; senderKey: Uint8Array | null }
  | { op: 'open'; where: MessageWhere; stored: SealedMessage; epochKey: Uint8Array }
  | {
      op: 'verifyReaction';
      where: ReactionWhere;
      stored: SealedReaction;
      senderKey: Uint8Array | null;
    }
  | { op: 'openReaction'; where: ReactionWhere; stored: SealedReaction; epochKey: Uint8Array };

/** Runs one job (here, or on the main thread when there's no worker). The epoch key is cleared. */
export async function runJob(job: Job): Promise<unknown> {
  switch (job.op) {
    case 'verify':
      return void verifyMessage(job.where, job.stored, job.senderKey);
    case 'verifyReaction':
      return void verifyReaction(job.where, job.stored, job.senderKey);
    case 'open':
    case 'openReaction':
      try {
        return job.op === 'open'
          ? await openVerified(job.where, job.stored, job.epochKey)
          : await openVerifiedReaction(job.where, job.stored, job.epochKey);
      } finally {
        job.epochKey.fill(0);
      }
  }
}
