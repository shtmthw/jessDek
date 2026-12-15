import { useEffect, useMemo, useReducer, useSyncExternalStore } from 'react';
import { openStored, peek, subscribe, type Openable, type Shown } from './open';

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
  useEffect(() => {
    const offs = messages.map((m) => subscribe(conversationId, m.id, bump));
    for (const m of messages) if (!peek(conversationId, m)) void openStored(conversationId, m);
    return () => offs.forEach((off) => off());
    // `version` re-runs this after a refusal was forgotten, so the check starts again.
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
