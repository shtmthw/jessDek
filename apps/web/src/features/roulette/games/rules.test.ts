import type { Seat } from '../session';
import { COLUMNS, fourInARow, ROWS, type FourState } from './four-in-a-row/rules';
import { rockPaperScissors, roundWinner, score } from './rock-paper-scissors/rules';
import {
  matched,
  QUESTIONS,
  QUESTIONS_PER_GAME,
  questionsFor,
  thisOrThat,
} from './this-or-that/rules';

/** Plays columns in turn, starting with seat a; every one must be allowed. */
function drop(columns: number[], first: Seat = 'a'): FourState {
  return columns.reduce((state, column) => {
    const next = fourInARow.apply(state, column, state.next);
    if (next === 'illegal') throw new Error(`column ${column} is illegal`);
    return next;
  }, fourInARow.start(first));
}

describe('Four in a row', () => {
  it('drops pieces to the bottom and takes turns', () => {
    const s = drop([3, 3, 2]);
    expect(s.cells[5 * COLUMNS + 3]).toBe('a');
    expect(s.cells[4 * COLUMNS + 3]).toBe('b');
    expect(s.cells[5 * COLUMNS + 2]).toBe('a');
    expect(s.next).toBe('b');
    expect(fourInARow.turn(s)).toBe('b');
  });

  it('is won across, down and on both diagonals', () => {
    const across = drop([0, 0, 1, 1, 2, 2, 3]);
    expect(across.winner).toBe('a');
    expect(across.line).toEqual([35, 36, 37, 38]);
    expect(fourInARow.turn(across)).toBeNull();
    expect(drop([0, 1, 0, 1, 0, 1, 0]).line).toEqual([14, 21, 28, 35]);
    expect(drop([0, 1, 1, 2, 2, 3, 2, 3, 3, 6, 3]).winner).toBe('a');
    expect(drop([6, 5, 5, 4, 4, 3, 4, 3, 3, 0, 3]).winner).toBe('a');
    expect(drop([6, 0, 0, 1, 1, 2, 2, 3], 'a').winner).toBe('b');
  });

  it('doesn’t win around the edge of the board', () => {
    // Columns 5 and 6 of one row, then 0 and 1 of the next: neighbours only in the list of cells.
    const cells = new Array<Seat | null>(COLUMNS * ROWS).fill(null);
    for (const n of [35, 26, 27]) cells[n] = 'a';
    const state: FourState = {
      ...fourInARow.start('a'),
      cells: cells.map((c, i) => (i >= 36 ? 'b' : c)),
    };
    const next = fourInARow.apply(state, 1, 'a') as FourState; // lands on 29
    expect(next.last).toBe(29);
    expect(next.winner).toBeNull();
  });

  it('is a draw when the board is full', () => {
    const full = drop(
      ([] as number[]).concat(
        // Two columns at a time, swapping who starts, so no four line up.
        [0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1],
        [2, 3, 2, 3, 3, 2, 3, 2, 2, 3, 2, 3],
        [4, 5, 4, 5, 5, 4, 5, 4, 4, 5, 4, 5],
        [6, 6, 6, 6, 6, 6],
      ),
    );
    expect(full.cells.every(Boolean)).toBe(true);
    expect(full.winner).toBe('draw');
  });

  it('fails: a full column, a column that isn’t one, out of turn, after the end', () => {
    const tall = drop([0, 0, 0, 0, 0, 0]);
    const start = fourInARow.start('a');
    expect(fourInARow.apply(tall, 0, tall.next)).toBe('illegal');
    for (const bad of [-1, 7, 1.5, NaN, '3', null, undefined, [3], { valueOf: () => 3 }])
      expect(fourInARow.apply(start, bad as number, 'a')).toBe('illegal');
    expect(fourInARow.apply(start, 0, 'b')).toBe('illegal');
    const won = drop([0, 0, 1, 1, 2, 2, 3]);
    expect(fourInARow.apply(won, 3, 'b')).toBe('illegal');
    expect(fourInARow.apply(won, 3, 'a')).toBe('illegal');
  });

  it('never changes the state it was given', () => {
    const start = Object.freeze({ ...fourInARow.start('a') });
    Object.freeze(start.cells);
    expect(fourInARow.apply(start, 0, 'a')).not.toBe('illegal');
    expect(start.cells.every((c) => c === null)).toBe(true);
  });
});

describe('Rock paper scissors', () => {
  it('knows what beats what', () => {
    expect(roundWinner({ a: 'rock', b: 'scissors' })).toBe('a');
    expect(roundWinner({ a: 'rock', b: 'paper' })).toBe('b');
    expect(roundWinner({ a: 'paper', b: 'rock' })).toBe('a');
    expect(roundWinner({ a: 'scissors', b: 'paper' })).toBe('a');
    expect(roundWinner({ a: 'rock', b: 'rock' })).toBe('draw');
  });

  it('is first to three, and a draw counts for nobody', () => {
    const win = { a: 'rock', b: 'scissors' };
    const lose = { a: 'rock', b: 'paper' };
    const draw = { a: 'rock', b: 'rock' };
    const rounds = [win, draw, lose, win, lose, draw];
    expect(score(rounds)).toEqual({ a: 2, b: 2 });
    expect(rockPaperScissors.isOver(rounds)).toBe(false);
    expect(rockPaperScissors.isOver([...rounds, lose])).toBe(true);
    expect(rockPaperScissors.winner([...rounds, lose])).toBe('b');
  });
});

describe('This or that', () => {
  it('asks both sides the same ten different questions, and others in another game', () => {
    const id = '0123456789abcdef0123456789abcdef';
    const ten = questionsFor(id);
    expect(ten).toEqual(questionsFor(id));
    expect(new Set(ten).size).toBe(QUESTIONS_PER_GAME);
    expect(ten).not.toEqual(questionsFor('f'.repeat(32)));
    for (const q of ten) expect(QUESTIONS).toContain(q);
  });

  it('counts what they have in common after ten', () => {
    const rounds = Array.from({ length: 10 }, (_, i) => ({ a: '0', b: i < 7 ? '0' : '1' }));
    expect(matched(rounds)).toBe(7);
    expect(thisOrThat.isOver(rounds.slice(1))).toBe(false);
    expect(thisOrThat.isOver(rounds)).toBe(true);
    expect(thisOrThat.winner(rounds)).toBeNull();
  });

  // Two tabs with different lists must not play each other (types.ts, `edition`).
  it('has a new edition whenever a question changes', () => {
    const text = QUESTIONS.map((q) => q.join('/')).join('|');
    let hash = 0;
    for (const c of text) hash = (Math.imul(hash, 31) + c.codePointAt(0)!) | 0;
    expect([thisOrThat.edition, QUESTIONS.length, hash]).toMatchInlineSnapshot(`
      [
        1,
        50,
        1292677864,
      ]
    `);
  });
});
