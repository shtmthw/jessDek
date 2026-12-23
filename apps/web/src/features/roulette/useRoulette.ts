import { useApolloClient } from '@apollo/client';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { GUEST_PASS } from '@/lib/gql';
import { playSound, primeAudio } from '@/lib/sounds';
import { createLive, type Live, type Snapshot } from './live';

const socketUrl = () =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/roulette-live`;

/**
 * Roulette for as long as the page shows it: leaving the page leaves the chat, and nothing of it is
 * kept. Null for the first moment, until it has mounted.
 */
export function useRoulette(guest: boolean): { live: Live; state: Snapshot } | null {
  const client = useApolloClient();
  const [live, setLive] = useState<Live | null>(null);

  useEffect(() => {
    primeAudio(); // signed in, EventsProvider has done it already
    const made = createLive({
      connect: () => new WebSocket(socketUrl()),
      admit: async () => {
        if (guest) await client.mutate({ mutation: GUEST_PASS });
      },
      loadSession: () => import('./session'),
      onMatch: () => playSound('newChat'),
    });
    setLive(made);
    return () => {
      made.destroy();
      setLive(null);
    };
  }, [client, guest]);

  const subscribe = useCallback(
    (listener: () => void) => live?.subscribe(listener) ?? (() => undefined),
    [live],
  );
  const state = useSyncExternalStore(subscribe, () => live?.snapshot() ?? null);
  return live && state ? { live, state } : null;
}
