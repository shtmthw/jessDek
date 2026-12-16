import { useMemo, useSyncExternalStore } from 'react';
import { onSignOut } from '@/lib/sessionHooks';

/**
 * Your own reaction while it is on its way (CRYPTO.md §3, step 8): sealing needs this user's key for
 * the chat, which may take a round trip, so the chip can't wait for the server's answer. What you
 * picked shows at once, from here, until the server has stored it (and this browser remembers what
 * it sealed: sendReaction.ts) or said no.
 */

interface Pending {
  emoji: string | null;
  token: number;
}

const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
let nextToken = 1;

const keyOf = (conversationId: string, messageId: string) => `${conversationId}\u0000${messageId}`;
const notify = () => listeners.forEach((fn) => fn());

onSignOut(() => {
  pending.clear();
  notify();
});

/** You picked `emoji` (null: took yours back). Returns the token that `settlePending` needs. */
export function setPending(
  conversationId: string,
  messageId: string,
  emoji: string | null,
): number {
  const token = nextToken++;
  pending.set(keyOf(conversationId, messageId), { emoji, token });
  notify();
  return token;
}

/** That pick has been answered: show the stored reactions again, unless you picked again since. */
export function settlePending(conversationId: string, messageId: string, token: number): void {
  const key = keyOf(conversationId, messageId);
  if (pending.get(key)?.token !== token) return;
  pending.delete(key);
  notify();
}

/** Your reaction on its way to this message, if any: `{ emoji: null }` while one is being removed. */
export const pendingOf = (conversationId: string, messageId: string) =>
  pending.get(keyOf(conversationId, messageId));

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export function usePending(conversationId: string, messageId: string): Pending | undefined {
  const get = useMemo(
    () => () => pending.get(keyOf(conversationId, messageId)),
    [conversationId, messageId],
  );
  return useSyncExternalStore(subscribe, get, () => undefined);
}
