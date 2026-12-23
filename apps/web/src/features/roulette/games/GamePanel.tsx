import { ChevronDown, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { Reveal } from '@/components/Reveal';
import { cn } from '@/lib/cn';
import { spring } from '@/lib/motion';
import type { Seat } from '../session';
import { entryOf } from './registry';
import type { Playing, Table } from './table';

/** Where the game stands, in a few words. */
function standing(playing: Playing, seat: Seat): string {
  const { game, over, state, rounds, picked, theyPicked } = playing;
  if (over === 'out-of-step') return 'That game got out of step';
  if (over === 'left') return 'They closed the game';
  if (over === 'done') {
    const winner = game.kind === 'turn' ? game.winner(state) : game.winner(rounds);
    if (winner === null) return 'That’s all of them';
    return winner === 'draw' ? 'It’s a draw' : winner === seat ? 'You won!' : 'They won';
  }
  if (game.kind === 'turn') return game.turn(state) === seat ? 'Your turn' : 'Their turn';
  if (picked !== null) return 'Waiting for their pick…';
  return theyPicked ? 'They’ve picked. Your turn' : 'Pick one';
}

/** The game being played, between the header and the messages. The chat goes on below it. */
export function GamePanel({
  table,
  playing,
  seat,
  them,
  canInvite,
}: {
  table: Table;
  playing: Playing;
  seat: Seat;
  them: string;
  /** No invite is waiting already. */
  canInvite: boolean;
}) {
  const { rules, name, icon: Icon, Board } = entryOf(playing.game);
  const [folded, setFolded] = useState(false);
  // A new game always opens.
  useEffect(() => setFolded(false), [playing.id]);

  return (
    <motion.section
      aria-label={name}
      className="shrink-0 border-b border-border/80 bg-surface"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={spring.soft}
    >
      <div className="flex h-14 items-center gap-3 pl-4 pr-2 md:pl-6 md:pr-4">
        <Icon className="size-[18px] shrink-0 text-brand-text" aria-hidden />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-sm font-semibold">{name}</p>
          <p role="status" className="truncate text-xs text-muted-foreground">
            {standing(playing, seat)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setFolded((f) => !f)}
          aria-expanded={!folded}
          aria-label={folded ? 'Show the board' : 'Fold the board away'}
          className="inline-flex size-11 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:size-9"
        >
          <ChevronDown
            className={cn('size-[18px] transition-transform duration-300', !folded && 'rotate-180')}
          />
        </button>
        <button
          type="button"
          onClick={() => table.quit()}
          aria-label="Close the game"
          className="inline-flex size-11 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:size-9"
        >
          <X className="size-[18px]" />
        </button>
      </div>
      <AnimatePresence initial={false}>
        {folded ? null : (
          <Reveal key="board" className="px-4 pb-4 md:px-6">
            <Board
              playing={playing}
              seat={seat}
              them={them}
              onMove={(move) => table.move(move)}
              onPick={(pick) => table.pick(pick)}
            />
            {playing.over ? (
              <div className="mt-3 flex justify-center">
                <Button size="sm" disabled={!canInvite} onClick={() => table.invite(rules.id)}>
                  Play again
                </Button>
              </div>
            ) : null}
          </Reveal>
        )}
      </AnimatePresence>
    </motion.section>
  );
}
