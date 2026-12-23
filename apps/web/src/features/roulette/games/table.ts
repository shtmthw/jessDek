import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { encodeFields, transcriptHash, uint32 } from '@/lib/pqc';
import type { Seat } from '../session';
import type { Game, Round, SecretGame } from './types';

/**
 * The table two people play at: invites, moves, secret picks and the end of a game, for one chat. It
 * sends and receives short strings and knows nothing about how they travel. The channel must be
 * private and ordered, which Roulette's sealed frames are.
 *
 * Both browsers run the same rules on the same moves in the same order, so they always agree. When
 * they don't (a move that isn't allowed, a pick that doesn't match its commitment), the game ends as
 * out of step on both sides and the chat goes on.
 *
 * Secret picks are committed, then revealed (CRYPTO.md §5): each side sends a hash of its pick and 32
 * random bytes, and the pick itself only once both hashes are in, so going second gains nothing.
 */

/** An invite nobody answers is withdrawn. */
export const INVITE_MS = 60_000;
/** Both picks are in: the other side's has to be shown within this. */
export const REVEAL_MS = 10_000;

export type OverWhy =
  /** Played to the end. */
  | 'done'
  /** Someone closed the game. */
  | 'left'
  /** The two sides stopped agreeing. */
  | 'out-of-step';

/** Why an invite of yours came to nothing. */
export type Declined = 'no' | 'lapsed' | 'cant-play';

export interface Playing {
  id: string;
  game: Game;
  first: Seat;
  /** A turn game's state. */
  state: unknown;
  /** A secret game's finished rounds. */
  rounds: readonly Round[];
  /** What you picked in the round being played. */
  picked: string | null;
  /** They have picked too. */
  theyPicked: boolean;
  /** Null while it's being played. */
  over: OverWhy | null;
}

export interface TableSnapshot {
  /** An invite waiting for an answer, yours or theirs. */
  invite: { id: string; game: Game; from: 'me' | 'them'; until: number } | null;
  /** The game being played, or the last one until it's closed or another starts. */
  playing: Playing | null;
  /** Your last invite was turned down. Cleared by the next one. */
  declined: Declined | null;
}

export interface TableOptions {
  /** What this chat is called on both sides: the match id. */
  chatId: string;
  /** Which of the two this browser is. Both sides agree on it. */
  seat: Seat;
  games: readonly Game[];
  /**
   * Sends one message. False when it can't: the game is over then. An answer must never arrive before
   * this returns, which no network does.
   */
  send(message: string): boolean;
}

/** More invites than anyone sends in one chat; past this they go unanswered. */
const MAX_INVITES = 200;

const randomHex = (bytes: number) => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));

const ID = /^[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{96}$/;
const SALT = /^[0-9a-f]{64}$/;

/**
 * SHA-384 over the pick and everything it belongs to. The seat is inside, so a commitment copied from
 * the other side can't be opened as one's own (which would force a draw every round).
 */
export const commitment = (
  chatId: string,
  gameId: string,
  round: number,
  seat: Seat,
  pick: string,
  salt: string,
): string =>
  bytesToHex(
    transcriptHash(
      encodeFields(
        'jessdek/v1/roulette-commit',
        chatId,
        gameId,
        uint32(round, 'round'),
        seat,
        pick,
        hexToBytes(salt),
      ),
    ),
  );

export function createTable({ chatId, seat, games, send }: TableOptions) {
  const other: Seat = seat === 'a' ? 'b' : 'a';
  let view: TableSnapshot = { invite: null, playing: null, declined: null };
  const listeners = new Set<() => void>();
  const set = (change: Partial<TableSnapshot>) => {
    view = { ...view, ...change };
    listeners.forEach((l) => l());
  };
  const play = (change: Partial<Playing>) => set({ playing: { ...view.playing!, ...change } });

  let inviteTimer: ReturnType<typeof setTimeout> | undefined;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  /** Every game id seen in this chat: an old one never starts again. */
  const used = new Set<string>();
  /** The last game started, for whose turn it is to begin a rematch. */
  let last: { game: string; first: Seat } | null = null;
  // This round's secrets.
  let salt = '';
  let theirCommit: string | null = null;

  const tell = (message: Record<string, unknown>) => send(JSON.stringify(message));
  const active = (): Playing | null => (view.playing && !view.playing.over ? view.playing : null);

  function over(why: OverWhy): void {
    clearTimeout(revealTimer);
    if (active()) play({ over: why });
  }

  /** The other side did something the rules don't allow: stop here, and tell them so. */
  function outOfStep(): void {
    const playing = active();
    if (!playing) return;
    over('out-of-step');
    tell({ t: 'quit', id: playing.id, why: 'out-of-step' });
  }

  /** Sends a message the game can't go on without. */
  function must(message: Record<string, unknown>): void {
    if (!tell(message)) over('out-of-step');
  }

  function dropInvite(): void {
    clearTimeout(inviteTimer);
    if (view.invite) set({ invite: null });
  }

  function begin(id: string, game: Game, invited: Seat): void {
    dropInvite();
    // The invited person begins; in a rematch, whoever didn't begin last time.
    const first = last?.game === game.id ? (last.first === 'a' ? 'b' : 'a') : invited;
    last = { game: game.id, first };
    nextRound();
    set({
      declined: null,
      playing: {
        id,
        game,
        first,
        state: game.kind === 'turn' ? game.start(first) : null,
        rounds: [],
        picked: null,
        theyPicked: false,
        over: null,
      },
    });
  }

  function nextRound(): void {
    clearTimeout(revealTimer);
    salt = '';
    theirCommit = null;
  }

  // ---- what you do ----

  /** Invites the other person to a game. One game, and one invite, at a time. */
  function invite(gameId: string): void {
    const game = games.find((g) => g.id === gameId);
    if (!game || active() || view.invite) return;
    const id = randomHex(16);
    if (!tell({ t: 'invite', id, game: game.id, edition: game.edition })) return;
    used.add(id);
    offer(id, game, 'me');
  }

  function offer(id: string, game: Game, from: 'me' | 'them'): void {
    clearTimeout(inviteTimer);
    set({ invite: { id, game, from, until: Date.now() + INVITE_MS }, declined: null });
    inviteTimer = setTimeout(
      () => set({ invite: null, declined: from === 'me' ? 'lapsed' : null }),
      INVITE_MS,
    );
  }

  function answer(yes: boolean): void {
    const asked = view.invite;
    if (asked?.from !== 'them') return;
    if (!yes) {
      dropInvite();
      tell({ t: 'decline', id: asked.id, why: 'no' });
    } else if (tell({ t: 'accept', id: asked.id })) begin(asked.id, asked.game, seat);
  }

  /** Withdraws your invite, closes the game being played, or clears a finished one away. */
  function quit(): void {
    if (view.invite?.from === 'me') {
      tell({ t: 'quit', id: view.invite.id });
      dropInvite();
    }
    const playing = active();
    if (playing) {
      over('left');
      tell({ t: 'quit', id: playing.id });
    }
    if (view.playing) set({ playing: null });
  }

  /** Your move in a turn game. False if it isn't allowed. */
  function move(value: unknown): boolean {
    const playing = active();
    if (playing?.game.kind !== 'turn') return false;
    const state: unknown = playing.game.apply(playing.state, value, seat);
    if (state === 'illegal') return false;
    play({ state });
    must({ t: 'move', id: playing.id, move: value });
    if (playing.game.turn(state) === null) over('done');
    return true;
  }

  /** Your secret pick for this round. Only the first one counts. */
  function pick(value: string): boolean {
    const playing = active();
    if (playing?.game.kind !== 'secret' || playing.picked !== null) return false;
    if (!playing.game.picks.includes(value)) return false;
    salt = randomHex(32);
    const round = playing.rounds.length;
    play({ picked: value });
    must({
      t: 'commit',
      id: playing.id,
      round,
      hash: commitment(chatId, playing.id, round, seat, value, salt),
    });
    if (theirCommit) reveal();
    return true;
  }

  /** Both hashes are in: show this side's pick, and give the other 10 seconds to show theirs. */
  function reveal(): void {
    const playing = active();
    if (!playing) return;
    revealTimer = setTimeout(outOfStep, REVEAL_MS);
    must({
      t: 'reveal',
      id: playing.id,
      round: playing.rounds.length,
      pick: playing.picked,
      salt,
    });
  }

  // ---- what they do ----

  /** Takes a message from the other side. Everything in it is untrusted. */
  function receive(message: string): void {
    let m: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(message);
      if (!parsed || typeof parsed !== 'object') throw new TypeError();
      m = parsed as Record<string, unknown>;
    } catch {
      return outOfStep();
    }
    const id = typeof m.id === 'string' && ID.test(m.id) ? m.id : null;
    if (!id) return outOfStep();
    if (m.t === 'invite') return onInvite(id, m);

    const mine = view.invite?.from === 'me' && view.invite.id === id ? view.invite : null;
    switch (m.t) {
      case 'accept':
        if (mine) return begin(id, mine.game, other);
        // It had lapsed or been withdrawn as they pressed Play: their board has to close.
        if (used.has(id) && view.playing?.id !== id) tell({ t: 'quit', id });
        return;
      case 'decline':
        if (!mine) return;
        dropInvite();
        return set({ declined: m.why === 'cant-play' ? 'cant-play' : 'no' });
      case 'quit':
        if (view.invite?.from === 'them' && view.invite.id === id) return dropInvite();
        if (view.playing?.id === id) over(m.why === 'out-of-step' ? 'out-of-step' : 'left');
        return;
    }

    // The rest belongs to a game being played. One for a game that just ended here was on its way.
    const playing = active();
    if (playing?.id !== id) return;
    if (playing.game.kind === 'turn' && m.t === 'move') return onMove(playing, m.move);
    if (playing.game.kind === 'secret' && m.round === playing.rounds.length) {
      if (m.t === 'commit') return onCommit(playing, m.hash);
      if (m.t === 'reveal') return onReveal(playing, playing.game, m.pick, m.salt);
    }
    outOfStep();
  }

  function onInvite(id: string, m: Record<string, unknown>): void {
    if (used.has(id) || used.size >= MAX_INVITES) return;
    used.add(id);
    const game = games.find((g) => g.id === m.game && g.edition === m.edition);
    // One this tab doesn't have, or has in another edition: one of the two is out of date.
    if (!game) return void tell({ t: 'decline', id, why: 'cant-play' });
    if (active()) return void tell({ t: 'decline', id, why: 'no' });
    // Both invited each other at the same moment. Seat a's stands, and both sides know that.
    if (view.invite?.from === 'me' && seat === 'a') return;
    offer(id, game, 'them');
  }

  function onMove(playing: Playing, value: unknown): void {
    if (playing.game.kind !== 'turn') return;
    const state: unknown = playing.game.apply(playing.state, value, other);
    if (state === 'illegal') return outOfStep();
    play({ state });
    if (playing.game.turn(state) === null) over('done');
  }

  function onCommit(playing: Playing, hash: unknown): void {
    // A second one would be a change of mind.
    if (theirCommit || typeof hash !== 'string' || !HASH.test(hash)) return outOfStep();
    theirCommit = hash;
    play({ theyPicked: true });
    if (playing.picked !== null) reveal();
  }

  function onReveal(playing: Playing, game: SecretGame, theirs: unknown, theirSalt: unknown): void {
    // Shown before both hashes were in, or not what was committed to.
    if (
      playing.picked === null ||
      !theirCommit ||
      typeof theirs !== 'string' ||
      !game.picks.includes(theirs) ||
      typeof theirSalt !== 'string' ||
      !SALT.test(theirSalt) ||
      commitment(chatId, playing.id, playing.rounds.length, other, theirs, theirSalt) !==
        theirCommit
    )
      return outOfStep();
    const round = { [seat]: playing.picked, [other]: theirs } as Round;
    const rounds = [...playing.rounds, round];
    nextRound();
    play({ rounds, picked: null, theyPicked: false });
    if (game.isOver(rounds)) over('done');
  }

  return {
    snapshot: () => view,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    invite,
    accept: () => answer(true),
    decline: () => answer(false),
    quit,
    move,
    pick,
    receive,
    /** The chat is over: nothing more is sent, and a game being played stops where it was. */
    close(): void {
      clearTimeout(inviteTimer);
      over('left');
      set({ invite: null });
      listeners.clear();
    },
  };
}

export type Table = ReturnType<typeof createTable>;
