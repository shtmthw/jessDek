import type { Seat } from '../session';
import type { Playing } from './table';

/**
 * What a minigame is. Games run in the two browsers and nowhere else: the server never learns that
 * one is being played, so it can't referee, and each browser checks everything the other sends. A
 * game knows nothing of sockets or chats, only its own rules, so other chats can carry it later.
 *
 * To add one: a folder here with its rules and its board, and an entry in `registry.tsx`.
 */
interface GameInfo {
  /** Part of the protocol: never reuse or rename one. */
  id: string;
  /**
   * Raise it with any change to the rules, or to a list both sides must share (questions). Two tabs
   * with different editions don't play each other, rather than fall out of step half way.
   */
  edition: number;
}

/** Players take turns, and both see everything. */
export interface TurnGame<State = unknown, Move = unknown> extends GameInfo {
  kind: 'turn';
  start(first: Seat): State;
  /** Whose move it is; null when the game is over. */
  turn(state: State): Seat | null;
  /** The state after `seat` plays `move`, or 'illegal'. Pure. `move` is untrusted. */
  apply(state: State, move: Move, seat: Seat): State | 'illegal';
  winner(state: State): Seat | 'draw' | null;
}

/** What both picked in one round. */
export type Round = Record<Seat, string>;

/** Each round, both pick in secret, then both picks are shown. */
export interface SecretGame extends GameInfo {
  kind: 'secret';
  /** What may be picked. */
  picks: readonly string[];
  /** Given the rounds so far, is that all? */
  isOver(rounds: readonly Round[]): boolean;
  /** Null for a game nobody wins. */
  winner(rounds: readonly Round[]): Seat | 'draw' | null;
}

export type Game = TurnGame | SecretGame;

/** What a board gets. It shows the game and passes on what you do; the rules stay with the table. */
export interface BoardProps {
  playing: Playing;
  /** Your seat. */
  seat: Seat;
  /** The other person's random name. */
  them: string;
  /** Your move in a turn game. */
  onMove(move: unknown): void;
  /** Your secret pick in this round. */
  onPick(pick: string): void;
}
