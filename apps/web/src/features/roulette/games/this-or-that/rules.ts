import type { Round, SecretGame } from '../types';

export const QUESTIONS_PER_GAME = 10;

/**
 * The questions. Both browsers pick the same ten from this list, by position, so any change to it
 * (a word, an order, one more) needs a new `edition` below.
 */
export const QUESTIONS: readonly (readonly [string, string])[] = [
  ['Cats', 'Dogs'],
  ['Sweet', 'Salty'],
  ['Early bird', 'Night owl'],
  ['Mountains', 'Beach'],
  ['Tea', 'Coffee'],
  ['Summer', 'Winter'],
  ['Books', 'Films'],
  ['City', 'Countryside'],
  ['Pizza', 'Pasta'],
  ['Texting', 'Calling'],
  ['Window seat', 'Aisle seat'],
  ['Comedy', 'Drama'],
  ['Cook at home', 'Eat out'],
  ['Sunrise', 'Sunset'],
  ['Past', 'Future'],
  ['Pancakes', 'Waffles'],
  ['Plan it all', 'Wing it'],
  ['Headphones', 'Speakers'],
  ['Rain', 'Snow'],
  ['Singing', 'Dancing'],
  ['Board games', 'Video games'],
  ['Train', 'Plane'],
  ['Spicy', 'Mild'],
  ['Forest', 'Desert'],
  ['Invisible', 'Able to fly'],
  ['Chocolate', 'Vanilla'],
  ['Morning shower', 'Evening shower'],
  ['Museum', 'Theme park'],
  ['Small party', 'Big party'],
  ['Puzzles', 'Trivia'],
  ['Crunchy', 'Smooth'],
  ['Handwritten', 'Typed'],
  ['Space', 'Deep sea'],
  ['Camping', 'Hotel'],
  ['Popcorn', 'Nachos'],
  ['Bike', 'Walk'],
  ['Dragons', 'Robots'],
  ['Old songs', 'New songs'],
  ['Lead', 'Follow'],
  ['Ice cream', 'Cake'],
  ['Autumn', 'Spring'],
  ['Bath', 'Shower'],
  ['Fiction', 'True stories'],
  ['Socks on', 'Socks off'],
  ['Breakfast', 'Dinner'],
  ['Talk', 'Listen'],
  ['Pen', 'Pencil'],
  ['Roller coaster', 'Ferris wheel'],
  ['Read the manual', 'Press all the buttons'],
  ['Meet your ancestors', 'Meet your descendants'],
];

/** The ten questions of one game: the same on both sides, because the game's id is. */
export function questionsFor(gameId: string): (readonly [string, string])[] {
  let seed = parseInt(gameId.slice(0, 8), 16) >>> 0;
  // mulberry32: this only has to look shuffled. Nothing is secret about the questions.
  const random = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const left = [...QUESTIONS];
  return Array.from(
    { length: QUESTIONS_PER_GAME },
    () => left.splice(Math.floor(random() * left.length), 1)[0]!,
  );
}

/** How many answers were the same. */
export const matched = (rounds: readonly Round[]): number =>
  rounds.filter((r) => r.a === r.b).length;

/** Ten questions, two answers each, picked in secret. Nobody wins: it counts what you share. */
export const thisOrThat: SecretGame = {
  id: 'this-or-that',
  edition: 1,
  kind: 'secret',
  /** The first answer or the second. */
  picks: ['0', '1'],
  isOver: (rounds) => rounds.length >= QUESTIONS_PER_GAME,
  winner: () => null,
};
