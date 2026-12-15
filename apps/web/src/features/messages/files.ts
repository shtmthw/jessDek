import { call } from '@/features/devices/api';
import { MESSAGE_OF_ATTACHMENT } from '@/lib/gql';
import type { MediaPart } from '@/lib/gql';
import { openedFile, openStored, type ShownFile } from './open';

/** The hash of the part asked for: the file itself, or a video's poster frame. */
const hashOf = (file: ShownFile, part: MediaPart): string | undefined =>
  part === 'POSTER' ? (file.posterDigest ?? undefined) : file.digest;

/**
 * The hash of the file (or of a video's poster) an attachment is, for a holder answering a media
 * request (CRYPTO.md §3, message encryption step 6): the server doesn't have it, it is sealed with
 * the file's details. It comes from this browser's own opened copy of the message; a message it
 * hasn't opened yet is fetched (members only) and opened first, checked like any other. Undefined
 * when it can't be read here (or the attachment has no such part), and the request goes unanswered.
 *
 * `conversationId` is the chat the request is for, which is where the message is opened: a message
 * that belongs to another chat doesn't open there.
 */
export async function attachmentDigest(
  conversationId: string,
  attachmentId: string,
  part: MediaPart,
): Promise<string | undefined> {
  const known = openedFile(attachmentId);
  if (known) return known.conversationId === conversationId ? hashOf(known.file, part) : undefined;
  try {
    const { messageOfAttachment } = await call(MESSAGE_OF_ATTACHMENT, { attachmentId });
    await openStored(conversationId, messageOfAttachment);
  } catch {
    return undefined;
  }
  const opened = openedFile(attachmentId);
  return opened?.conversationId === conversationId ? hashOf(opened.file, part) : undefined;
}
