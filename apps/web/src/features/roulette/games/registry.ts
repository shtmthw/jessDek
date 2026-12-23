import { fourInARow } from './fourInARow';
import { rockPaperScissors } from './rockPaperScissors';
import { thisOrThat } from './thisOrThat';
import type { Game } from './types';

/** Every minigame, in the order Play shows them. */
export const GAMES: readonly Game[] = [thisOrThat, rockPaperScissors, fourInARow];
