import type { Message, ReplyTo } from '@/lib/gql';
import type { Shown, ShownFile } from '@/features/messages/open';
import { mediaSummary } from '@/lib/mediaText';

/** Just what a quote needs from a full message. */
export const toReplyTo = (m: Message): ReplyTo => ({
  __typename: 'Message',
  id: m.id,
  senderDeviceId: m.senderDeviceId,
  epoch: m.epoch,
  sealedBody: m.sealedBody,
  signature: m.signature,
  replyToId: m.replyToId,
  createdAt: m.createdAt,
  sender: {
    __typename: 'User',
    id: m.sender.id,
    displayName: m.sender.displayName,
    avatarColor: m.sender.avatarColor,
  },
  attachments: m.attachments,
});

export interface QuoteDescription {
  /** "You", or the sender's display name. */
  name: string;
  /** The text to show: the message, or "Photo" / "3 photos" / "Video" when there's no caption. */
  text: string;
  /** Whether `text` is what the sender wrote (not a stand-in for a file or an unreadable message). */
  caption: boolean;
  /** The first photo or video, for a thumbnail. */
  media: ReplyTo['attachments'][number] | null;
  /** What opening the quote found about that first file (its picture's hash and preview). */
  file: ShownFile | null;
}

/**
 * What a quote says. `shown` is the quoted message once opened (features/messages/open.ts): until
 * then, and when it can't be shown, a quote says "Message" or what kind of files it had.
 */
export function describeQuote(quote: ReplyTo, viewerId: string, shown?: Shown): QuoteDescription {
  const caption = (shown?.ok ? shown.text : '').replace(/\s+/g, ' ').trim();
  const media = quote.attachments[0] ?? null;
  return {
    name: quote.sender.id === viewerId ? 'You' : quote.sender.displayName,
    text: caption || mediaSummary(quote.attachments)?.text || 'Message',
    caption: caption !== '',
    media,
    file: (shown?.ok ? shown.files[0] : null) ?? null,
  };
}

/**
 * A person's colour, readable as text on bubbles and the page in either theme: their avatar
 * colour pulled a little towards the text colour.
 */
export const readableColor = (color: string) =>
  `color-mix(in oklab, ${color} 72%, var(--foreground))`;
