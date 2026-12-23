import { useApolloClient } from '@apollo/client';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { GUEST_PASS } from '@/lib/gql';
import { playSound, primeAudio } from '@/lib/sounds';
import { GAMES } from './games/registry';
import type { createTable, Table, TableSnapshot } from './games/table';
import { createLive, type Live, type Snapshot } from './live';

const socketUrl = () =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/roulette-live`;

/** The minigame table of the chat that is on. */
export interface GameState {
  table: Table;
  view: TableSnapshot;
}

/**
 * Roulette for as long as the page shows it: leaving the page leaves the chat, and nothing of it is
 * kept. Null for the first moment, until it has mounted.
 */
export function useRoulette(
  guest: boolean,
): { live: Live; state: Snapshot; game: GameState | null } | null {
  const client = useApolloClient();
  const [live, setLive] = useState<Live | null>(null);
  const [game, setGame] = useState<GameState | null>(null);

  useEffect(() => {
    primeAudio(); // signed in, EventsProvider has done it already
    let makeTable: typeof createTable;
    let table: Table | null = null;
    const made = createLive({
      connect: () => new WebSocket(socketUrl()),
      admit: async () => {
        if (guest) await client.mutate({ mutation: GUEST_PASS });
      },
      // Both bring the cryptography with them, so neither is in the page's own code.
      loadSession: async () => {
        const [session, games] = await Promise.all([import('./session'), import('./games/table')]);
        makeTable = games.createTable;
        return session;
      },
      onMatch: () => {
        playSound('newChat');
        const { matchId, seat } = made.snapshot().chat!;
        const mine = makeTable({ chatId: matchId, seat, games: GAMES, send: made.sendGame });
        table = mine;
        const show = () => setGame({ table: mine, view: mine.snapshot() });
        mine.subscribe(show);
        show();
      },
      onGame: (body) => table?.receive(body),
    });
    // A game ends with its chat.
    made.subscribe(() => {
      if (made.snapshot().phase === 'chat' || !table) return;
      table.close();
      table = null;
      setGame(null);
    });
    setLive(made);
    return () => {
      table?.close();
      made.destroy();
      setLive(null);
      setGame(null);
    };
  }, [client, guest]);

  const subscribe = useCallback(
    (listener: () => void) => live?.subscribe(listener) ?? (() => undefined),
    [live],
  );
  const state = useSyncExternalStore(subscribe, () => live?.snapshot() ?? null);
  return live && state ? { live, state, game } : null;
}
