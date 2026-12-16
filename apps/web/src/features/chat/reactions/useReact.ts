import { useMutation } from '@apollo/client';
import { useCallback } from 'react';
import { toast } from 'sonner';
import { reactionSentAs, sendReaction } from '@/features/messages/sendReaction';
import { REACT, type Reaction } from '@/lib/gql';
import { useViewer } from '../../session/ViewerProvider';
import { setPending, settlePending } from './pending';
import { toggleTarget } from './reactions';
import { pushRecent } from './recent';
import { currentReaction } from './useOpenedReactions';

/** Each message's reaction changes, one after another, so the server stores them in the order picked. */
const queues = new Map<string, Promise<void>>();

/**
 * Reacting to a message (CRYPTO.md §3, step 8). The chip changes at once (pending.ts); the emoji is
 * sealed under this user's current key for the chat and signed (sendReaction.ts), and sent. If the
 * server says no, the stored reactions show again and a toast explains. Taking a reaction back is a
 * plain delete. Changes to one message go out in the order they were picked.
 */
export function useReact(conversationId: string) {
  const viewer = useViewer();
  const [mutate] = useMutation(REACT);
  return useCallback(
    (message: { id: string; reactions?: readonly Reaction[] }, picked: string | null) => {
      const messageId = message.id;
      const emoji = toggleTarget(currentReaction(conversationId, message, viewer.id), picked);
      if (emoji) pushRecent(emoji);
      const token = setPending(conversationId, messageId, emoji);

      const run = async () => {
        try {
          if (emoji === null) {
            await mutate({ variables: { messageId, reaction: null } });
            return;
          }
          const result = await sendReaction(conversationId, messageId, emoji, (reaction) =>
            mutate({ variables: { messageId, reaction } }),
          );
          const stored = result.data?.react.reactions.find((r) => r.user.id === viewer.id);
          if (stored) reactionSentAs(conversationId, messageId, stored);
        } catch (err) {
          toast.error(
            (err as { graphQLErrors?: Array<{ message: string }> }).graphQLErrors?.[0]?.message ??
              'Couldn’t react. Try again.',
          );
        } finally {
          settlePending(conversationId, messageId, token);
        }
      };
      const key = `${conversationId}\u0000${messageId}`;
      const next = (queues.get(key) ?? Promise.resolve()).then(run);
      queues.set(key, next);
      void next.then(() => {
        if (queues.get(key) === next) queues.delete(key);
      });
    },
    [conversationId, mutate, viewer.id],
  );
}
