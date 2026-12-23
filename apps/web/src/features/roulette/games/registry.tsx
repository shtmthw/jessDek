import { Grid3x3, Scissors, Split, type LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import { FourBoard } from './four-in-a-row/Board';
import { fourInARow } from './four-in-a-row/rules';
import { RpsBoard } from './rock-paper-scissors/Board';
import { rockPaperScissors } from './rock-paper-scissors/rules';
import { ThisOrThatBoard } from './this-or-that/Board';
import { thisOrThat } from './this-or-that/rules';
import type { BoardProps, Game } from './types';

/** A minigame as the chat shows it: its rules, and what Play and the board need. */
export interface GameEntry {
  rules: Game;
  name: string;
  /** One line under the name, in Play. */
  about: string;
  icon: LucideIcon;
  Board: ComponentType<BoardProps>;
}

/** Every minigame, in the order Play shows them. Adding one is a folder here and a line below. */
export const ENTRIES: readonly GameEntry[] = [
  {
    rules: thisOrThat,
    name: 'This or that',
    about: 'Ten quick questions. See how many you share.',
    icon: Split,
    Board: ThisOrThatBoard,
  },
  {
    rules: rockPaperScissors,
    name: 'Rock paper scissors',
    about: 'Pick in secret. First to three.',
    icon: Scissors,
    Board: RpsBoard,
  },
  {
    rules: fourInARow,
    name: 'Four in a row',
    about: 'Take turns dropping pieces.',
    icon: Grid3x3,
    Board: FourBoard,
  },
];

export const GAMES: readonly Game[] = ENTRIES.map((e) => e.rules);

export const entryOf = (game: Game): GameEntry => ENTRIES.find((e) => e.rules.id === game.id)!;
