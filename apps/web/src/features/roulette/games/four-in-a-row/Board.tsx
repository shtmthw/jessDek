import { motion } from 'motion/react';
import { cn } from '@/lib/cn';
import type { BoardProps } from '../types';
import { COLUMNS, ROWS, type FourState } from './rules';

/** Each column is one button: press anywhere in it to drop a piece there. */
export function FourBoard({ playing, seat, onMove }: BoardProps) {
  const state = playing.state as FourState;
  const yourTurn = !playing.over && state.next === seat;
  return (
    <div
      className="mx-auto grid w-full grid-cols-7 overflow-hidden rounded-2xl bg-muted p-1"
      style={{ maxWidth: `min(20rem, calc(38dvh * ${COLUMNS} / ${ROWS}))` }}
    >
      {Array.from({ length: COLUMNS }, (_, column) => {
        const cells = Array.from({ length: ROWS }, (_, row) => row * COLUMNS + column);
        const full = state.cells[column] !== null;
        const said = cells
          .filter((n) => state.cells[n])
          .reverse()
          .map((n) => (state.cells[n] === seat ? 'you' : 'them'));
        return (
          <button
            key={column}
            type="button"
            disabled={!yourTurn || full}
            onClick={() => onMove(column)}
            aria-label={`Column ${column + 1}: ${said.length ? `from the bottom ${said.join(', ')}` : 'empty'}`}
            className="group rounded-xl transition-colors enabled:hover:bg-brand/10"
          >
            {cells.map((n, row) => {
              const owner = state.cells[n];
              const mine = owner === seat;
              const won = state.line.includes(n);
              return (
                <span key={n} className="block p-[7%]">
                  <span className="relative block aspect-square rounded-full bg-background">
                    {owner ? (
                      <motion.span
                        data-piece={mine ? 'mine' : 'theirs'}
                        className={cn(
                          'absolute inset-0 rounded-full',
                          mine ? 'bg-brand' : 'bg-amber-400',
                          state.line.length > 0 && !won && 'opacity-35',
                        )}
                        // Falls from above the board to its place.
                        initial={n === state.last ? { y: `${-(row + 1) * 115}%` } : false}
                        animate={{ y: 0 }}
                        transition={{ type: 'spring', visualDuration: 0.32, bounce: 0.25 }}
                      >
                        {/* Told apart by shape as well as by colour. */}
                        <span
                          className={cn(
                            'absolute inset-[24%] rounded-full',
                            mine ? 'bg-white/25' : 'border-2 border-black/25',
                          )}
                        />
                      </motion.span>
                    ) : null}
                  </span>
                </span>
              );
            })}
          </button>
        );
      })}
    </div>
  );
}
