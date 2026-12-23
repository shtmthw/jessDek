import type { Seat } from '../../session';
import type { TurnGame } from '../types';

export const COLUMNS = 7;
export const ROWS = 6;

export interface FourState {
  /** Row by row from the top left; null is empty. */
  cells: readonly (Seat | null)[];
  next: Seat;
  winner: Seat | 'draw' | null;
  /** The four (or more) cells that won. */
  line: readonly number[];
  /** Where the last piece landed. */
  last: number | null;
}

const at = (row: number, column: number) => row * COLUMNS + column;

/** Every cell in a row of four or more through `cell`, all `seat`'s. */
function lineThrough(cells: FourState['cells'], cell: number, seat: Seat): number[] {
  const row = Math.floor(cell / COLUMNS);
  const column = cell % COLUMNS;
  const won = new Set<number>();
  for (const [dr, dc] of [
    [0, 1],
    [1, 0],
    [1, 1],
    [1, -1],
  ] as const) {
    const run = [cell];
    for (const way of [1, -1])
      for (let i = 1; ; i++) {
        const r = row + dr * i * way;
        const c = column + dc * i * way;
        if (r < 0 || r >= ROWS || c < 0 || c >= COLUMNS || cells[at(r, c)] !== seat) break;
        run.push(at(r, c));
      }
    if (run.length >= 4) run.forEach((n) => won.add(n));
  }
  return [...won].sort((a, b) => a - b);
}

/** Drop a piece in a column; four in a row wins. A move is the column, 0 to 6. */
export const fourInARow: TurnGame<FourState, number> = {
  id: 'four-in-a-row',
  edition: 1,
  kind: 'turn',
  start: (first) => ({
    cells: new Array<null>(COLUMNS * ROWS).fill(null),
    next: first,
    winner: null,
    line: [],
    last: null,
  }),
  turn: (state) => (state.winner ? null : state.next),
  apply(state, column, seat) {
    if (state.winner || state.next !== seat) return 'illegal';
    if (!Number.isInteger(column) || column < 0 || column >= COLUMNS) return 'illegal';
    let row = ROWS - 1;
    while (row >= 0 && state.cells[at(row, column)]) row -= 1;
    if (row < 0) return 'illegal'; // the column is full
    const cells = [...state.cells];
    const last = at(row, column);
    cells[last] = seat;
    const line = lineThrough(cells, last, seat);
    const winner = line.length ? seat : cells.every(Boolean) ? 'draw' : null;
    return { cells, next: seat === 'a' ? 'b' : 'a', winner, line, last };
  },
  winner: (state) => state.winner,
};
