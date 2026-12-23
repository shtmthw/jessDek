import { fourInARow } from './four-in-a-row/rules';
import { rockPaperScissors } from './rock-paper-scissors/rules';
import { thisOrThat } from './this-or-that/rules';
import type { Game } from './types';

/** Every minigame, in the order Play shows them. */
export const GAMES: readonly Game[] = [thisOrThat, rockPaperScissors, fourInARow];
