import { PrepareError } from '@/features/media/prepare';
import type { Attachment, AttachmentInput } from '@/lib/gql';

/**
 * STEP 5 PLACEHOLDERS: step 6 (open, check, show) deletes this file.
 *
 * Since message encryption step 5 the server holds ciphertext: no text, no file names, types,
 * sizes in pixels, hashes or previews (CRYPTO.md §3). Nothing in the browser opens them yet
 * (`openMessage` in seal.ts is not called by any screen) and nothing seals a message to send. Until
 * step 6 does both, each screen that used to read one of those fields reads one of these instead,
 * so it shows nothing rather than guessing, and sending fails before anything leaves the browser,
 * so no plaintext is ever sent. Search for `unopened` to find every place step 6 must replace.
 */

/** The text of a message or quote: empty until step 6 opens the sealed body. */
export const textOf = (_message: { sealedBody: string }): string => '';

/** What a file's sealed details say, for a screen that draws one: nothing known yet. */
export const detailsOf = (_attachment: Pick<Attachment, 'sealed'>) => ({
  /** 4:3, the shape a tile takes until the real size is known. */
  width: 4,
  height: 3,
  durationMs: null as number | null,
  mimeType: '',
  name: '',
  thumbhash: null as string | null,
  digest: undefined as string | undefined,
  posterDigest: null as string | null,
  posterMime: null as string | null,
});

/**
 * The file a media request is for, by its hash. The server no longer knows it (it's sealed with the
 * file's details); the holder will read it from its own opened copy of the message. Until then
 * nobody can answer a request, so `handleMediaRequested` ignores them.
 */
export const attachmentDigest = async (_attachmentId: string): Promise<string | undefined> =>
  undefined;

/** The fields `sendMessage` takes from a sealed message (features/messages/seal.ts). */
export interface SealedFields {
  epoch: number;
  sealedBody: string;
  signature: string;
  attachments?: AttachmentInput[];
}

/** Sealing and sending isn't built yet: this throws, so a message is never sent in the clear. */
export class NotSealedYetError extends PrepareError {
  constructor() {
    super('Sending messages isn’t switched on yet (message encryption step 6).');
  }
}
export function notSealedYet(): SealedFields {
  throw new NotSealedYetError();
}
