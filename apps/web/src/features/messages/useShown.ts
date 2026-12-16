import { useEffect, useMemo, useReducer, useSyncExternalStore } from 'react';
import {
  openReaction,
  openStored,
  peek,
  peekReaction,
  subscribe,
  subscribeReaction,
  type Openable,
  type OpenableReaction,
  type Shown,
  type ShownReaction,
} from './open';

/**
 * Reading stored messages from React (open.ts is the only way to read one). Each hook starts the
 * check when something first asks and re-renders when the answer arrives or changes (a device
 * approved here, say). Until then the answer is `undefined`: draw a placeholder, not an error.
 */

/** One message's answer. `m` null/undefined gives undefined. */
export function useShown(conversationId: string, m: Openable | null | undefined) {
  const id = m?.id;
  const subscribeTo = useMemo(
    () => (fn: () => void) => {
      if (!id) return () => {};
      const off = subscribe(conversationId, id, fn);
      return off;
    },
    [conversationId, id],
  );
  const shown = useSyncExternalStore(
    subscribeTo,
    () => (m ? peek(conversationId, m) : undefined),
    () => undefined,
  );
  // Start (or restart, after a refusal that could settle was forgotten) the check.
  useEffect(() => {
    if (m && !shown) void openStored(conversationId, m);
  }, [conversationId, m, shown]);
  return shown;
}

/** Many messages' answers at once, by message id: one subscription and one re-render per change. */
export function useShownMap(
  conversationId: string,
  messages: readonly Openable[],
): ReadonlyMap<string, Shown> {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  // Subscribed once per list, not again on every answer (that grew with the square of the list).
  useEffect(() => {
    const offs = messages.map((m) => subscribe(conversationId, m.id, bump));
    return () => offs.forEach((off) => off());
  }, [conversationId, messages]);
  // Starts what has no answer: at first, and after a refusal was forgotten or a try failed.
  useEffect(() => {
    for (const m of messages) if (!peek(conversationId, m)) void openStored(conversationId, m);
  }, [conversationId, messages, version]);
  return useMemo(() => {
    const out = new Map<string, Shown>();
    for (const m of messages) {
      const s = peek(conversationId, m);
      if (s) out.set(m.id, s);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` is the change signal
  }, [conversationId, messages, version]);
}

/**
 * A message's reactions' answers (step 8), by reaction id: each opened as a reaction to `messageId`
 * in `conversationId` (what the caller is showing, never read from the reaction). A reaction that
 * can't be opened has a refusal here; leave it out (the user's decision, 2026-12-16): it appears
 * once it can be opened (a device approved, say).
 */
export function useShownReactions(
  conversationId: string,
  messageId: string,
  reactions: readonly OpenableReaction[] | undefined,
): ReadonlyMap<string, ShownReaction> {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const list = reactions ?? [];
    const offs = list.map((r) => subscribeReaction(conversationId, messageId, r.id, bump));
    for (const r of list)
      if (!peekReaction(conversationId, messageId, r))
        void openReaction(conversationId, messageId, r);
    return () => offs.forEach((off) => off());
    // `version` re-runs this after a refusal was forgotten, so the check starts again.
  }, [conversationId, messageId, reactions, version]);
  return useMemo(() => {
    const out = new Map<string, ShownReaction>();
    for (const r of reactions ?? []) {
      const s = peekReaction(conversationId, messageId, r);
      if (s) out.set(r.id, s);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` is the change signal
  }, [conversationId, messageId, reactions, version]);
}
