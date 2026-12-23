import type { Seat } from '../../session';
import type { Round, SecretGame } from '../types';

export const WINS = 3;
export const RPS_PICKS = ['rock', 'paper', 'scissors'] as const;
const BEATS: Record<string, string> = { rock: 'scissors', paper: 'rock', scissors: 'paper' };

/** Who won one round. */
export const roundWinner = (round: Round): Seat | 'draw' =>
  round.a === round.b ? 'draw' : BEATS[round.a] === round.b ? 'a' : 'b';

export const score = (rounds: readonly Round[]): Record<Seat, number> => ({
  a: rounds.filter((r) => roundWinner(r) === 'a').length,
  b: rounds.filter((r) => roundWinner(r) === 'b').length,
});

/** First to three. A drawn round counts for nobody. */
export const rockPaperScissors: SecretGame = {
  id: 'rock-paper-scissors',
  edition: 1,
  kind: 'secret',
  picks: RPS_PICKS,
  isOver: (rounds) => Math.max(...Object.values(score(rounds))) >= WINS,
  winner(rounds) {
    const { a, b } = score(rounds);
    return a >= WINS ? 'a' : b >= WINS ? 'b' : null;
  },
};
