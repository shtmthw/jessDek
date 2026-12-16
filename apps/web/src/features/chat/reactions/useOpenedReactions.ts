import { useMemo } from 'react';
import { peekReaction } from '@/features/messages/open';
import { useShownReactions } from '@/features/messages/useShown';
import type { Reaction } from '@/lib/gql';
import { useViewer } from '../../session/ViewerProvider';
import { pendingOf, usePending } from './pending';
import { applyReaction, type OpenedReaction } from './reactions';

/**
 * A message's reactions as this browser can show them (CRYPTO.md §3, step 8): each sealed reaction
 * opened as a reaction to this message in this chat (features/messages/open.ts), in the order people
 * first reacted. One that can't be opened (its device is waiting for approval here, isn't trusted, or
 * it doesn't check out) is left out, and appears once it can be (the user's decision, 2026-12-16).
 * Your own reaction while it's on its way shows at once (pending.ts).
 */
export function useOpenedReactions(
  conversationId: string,
  message: { id: string; reactions?: readonly Reaction[] },
): OpenedReaction[] {
  const viewer = useViewer();
  const shown = useShownReactions(conversationId, message.id, message.reactions);
  const mine = usePending(conversationId, message.id);
  return useMemo(() => {
    const opened: OpenedReaction[] = [];
    for (const r of message.reactions ?? []) {
      const s = shown.get(r.id);
      if (s?.ok) opened.push({ emoji: s.emoji, reactedAt: r.reactedAt, user: r.user });
    }
    return mine ? applyReaction(opened, viewer, mine.emoji) : opened;
  }, [message.reactions, shown, mine, viewer]);
}

/**
 * Your current reaction to a message, without a hook (for a menu or the picker): the one on its way,
 * else your stored one once this browser has opened it, else none.
 */
export function currentReaction(
  conversationId: string,
  message: { id: string; reactions?: readonly Reaction[] } | undefined,
  viewerId: string,
): string | null {
  if (!message) return null;
  const mine = pendingOf(conversationId, message.id);
  if (mine) return mine.emoji;
  const row = message.reactions?.find((r) => r.user.id === viewerId);
  const shown = row && peekReaction(conversationId, message.id, row);
  return shown?.ok ? shown.emoji : null;
}
