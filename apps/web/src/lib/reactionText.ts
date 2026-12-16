import type { ReactionPreview } from './gql';

const EXCERPT_MAX = 40;

/** “see you at 7”, or "a photo" / "a video" / "a message" when there's no text to quote. */
function excerpt(message: ReactionPreview['message'], opened?: string): string {
  const text = (opened ?? '').replace(/\s+/g, ' ').trim();
  if (text) {
    let cut = text;
    if (text.length > EXCERPT_MAX) {
      cut = text.slice(0, EXCERPT_MAX - 1);
      // End on a whole word when there is one reasonably close to the limit.
      const space = cut.lastIndexOf(' ');
      if (space > EXCERPT_MAX / 2) cut = cut.slice(0, space);
      cut = `${cut.trimEnd()}…`;
    }
    return `“${cut}”`;
  }
  const kind = message.attachments[0]?.kind;
  return kind === 'IMAGE' ? 'a photo' : kind === 'VIDEO' ? 'a video' : 'a message';
}

/**
 * The chat-list line for a reaction ("Bob reacted ❤️ to “see you at 7”"), or null when there's
 * nothing to say: no reaction, a message has arrived since (the cached reaction is then stale), or
 * the reaction can't be opened here (`emoji` undefined: the chat list shows the last message's line
 * instead, the user's decision of 2026-12-16).
 */
export function reactionPreviewText(
  reaction: ReactionPreview | null | undefined,
  lastMessage: { createdAt: string } | null | undefined,
  viewerId: string,
  /** The reaction's emoji, once opened (features/messages/open.ts `openReaction`). */
  emoji: string | undefined,
  /** The reacted-to message's text, once it has been opened (features/messages/open.ts). */
  opened?: string,
): string | null {
  if (!reaction || !emoji) return null;
  if (lastMessage && Date.parse(lastMessage.createdAt) >= Date.parse(reaction.reactedAt)) {
    return null;
  }
  const who =
    reaction.user.id === viewerId ? 'You' : (reaction.user.displayName.split(' ')[0] ?? 'Someone');
  return `${who} reacted ${emoji} to ${excerpt(reaction.message, opened)}`;
}
