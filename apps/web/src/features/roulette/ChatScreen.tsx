import { Flag, Gamepad2, LogOut, SkipForward } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { Avatar } from '@/components/Avatar';
import { Button } from '@/components/Button';
import { isDialogOpen } from '@/lib/keys';
import { exit, spring } from '@/lib/motion';
import { GamePanel } from './games/GamePanel';
import { InviteCard } from './games/InviteCard';
import { PlayDialog } from './games/PlayDialog';
import { Lines } from './Lines';
import type { EndedWhy, Live, Snapshot } from './live';
import { MessageBox } from './MessageBox';
import type { GameState } from './useRoulette';

const ENDED: Record<EndedWhy, string> = {
  left: 'They left',
  dropped: 'The connection to them dropped',
  idle: 'Nobody said anything for 5 minutes, so the chat ended',
  lost: 'Your connection dropped',
  broken: 'Something didn’t arrive intact, so the chat ended',
  reported: 'You ended the chat. They only see that you left',
};

/** The second Esc has to come within this. */
const ESC_AGAIN_MS = 2500;

/** Esc twice leaves the chat. Once is too easy to hit by accident. */
function useEscapeTwice(active: boolean, onLeave: () => void): boolean {
  const [armed, setArmed] = useState(false);
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => {
    if (!active) return setArmed(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.repeat || isDialogOpen()) return;
      e.preventDefault();
      if (armed) leave.current();
      else setArmed(true);
    };
    window.addEventListener('keydown', onKey);
    const t = armed ? setTimeout(() => setArmed(false), ESC_AGAIN_MS) : undefined;
    return () => {
      window.removeEventListener('keydown', onKey);
      clearTimeout(t);
    };
  }, [active, armed]);
  return armed;
}

/** The chat, and what is left of it to read once it has ended. */
export function ChatScreen({
  live,
  state,
  game = null,
  onReport,
}: {
  live: Live;
  state: Snapshot;
  /** The minigame table, while the chat is on. */
  game?: GameState | null;
  onReport: () => void;
}) {
  const { chat, lines, typing, why } = state;
  const on = state.phase === 'chat';
  const leave = () => void live.leave();
  const next = () => void live.next();
  const [choosing, setChoosing] = useState(false);
  const canInvite = Boolean(
    game && !game.view.invite && (!game.view.playing || game.view.playing.over),
  );
  const escArmed = useEscapeTwice(on, leave);

  return (
    <div className="relative flex h-full flex-col bg-background">
      <header className="flex h-[calc(4rem+env(safe-area-inset-top))] shrink-0 items-center gap-3 border-b border-border/80 px-4 pt-[env(safe-area-inset-top)] md:px-6">
        {chat ? (
          <>
            <Avatar name={chat.them.name} color={chat.them.color} avatar={chat.them.avatar} />
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-[16px] font-semibold leading-tight tracking-tight">
                {chat.them.name}
              </h1>
              <p className="truncate text-xs text-muted-foreground">
                {on ? (typing ? 'typing…' : 'A stranger') : 'Chat ended'}
              </p>
            </div>
          </>
        ) : (
          <h1 className="min-w-0 flex-1 text-[17px] font-semibold tracking-tight">Roulette</h1>
        )}
        <div className="-mr-1.5 flex items-center gap-1">
          {/* It stays after the chat has ended: the worst people leave first. */}
          {state.reportable && state.report === 'none' ? (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Report"
              title={`Report ${state.reportable.them.name}`}
              onClick={onReport}
            >
              <Flag className="size-[18px]" />
            </Button>
          ) : null}
          <Button variant="ghost" size="icon" aria-label="Leave" title="Leave" onClick={leave}>
            <LogOut className="size-[18px]" />
          </Button>
          {on ? (
            <Button size="sm" onClick={next} title="End this chat and meet someone else">
              Next <SkipForward className="size-4" aria-hidden />
            </Button>
          ) : null}
        </div>
      </header>

      {on && game?.view.playing ? (
        <GamePanel
          table={game.table}
          playing={game.view.playing}
          seat={chat!.seat}
          them={chat!.them.name}
          canInvite={canInvite}
        />
      ) : null}

      {chat ? (
        <Lines
          lines={lines}
          typing={on && typing}
          intro={
            <p className="mx-auto mb-2 max-w-xs text-pretty text-center text-xs text-muted-foreground">
              You met {chat.them.name}. They know you as {chat.you.name}. What you say is encrypted
              between the two of you, and gone once you move on.
            </p>
          }
        >
          {on && game ? <InviteCard table={game.table} view={game.view} /> : null}
        </Lines>
      ) : (
        <div className="flex-1" />
      )}

      <AnimatePresence>
        {escArmed ? (
          <motion.p
            key="esc"
            role="status"
            className="pointer-events-none absolute inset-x-0 bottom-24 z-10 mx-auto w-fit rounded-full bg-foreground px-3.5 py-2 text-sm font-medium text-background shadow-md"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, transition: exit.fast }}
            transition={spring.snappy}
          >
            Press Esc again to leave
          </motion.p>
        ) : null}
      </AnimatePresence>

      {on ? (
        <MessageBox
          key={chat?.matchId}
          onSend={(text) => live.send(text)}
          onTyping={() => live.typing()}
          before={
            <button
              type="button"
              aria-label="Play a game"
              title="Play a game"
              disabled={!canInvite}
              onClick={() => setChoosing(true)}
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors enabled:hover:bg-muted enabled:hover:text-foreground disabled:opacity-40 md:size-9"
            >
              <Gamepad2 className="size-5" />
            </button>
          }
        />
      ) : (
        <motion.div
          className="chat-column shrink-0 border-t border-border/80 pb-[max(1rem,env(safe-area-inset-bottom))] pt-4 text-center"
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={spring.soft}
        >
          <p role="status" className="text-[15px] font-medium">
            {/* No chat came of it: this side was too slow to answer. */}
            {chat ? ENDED[why ?? 'left'] : 'It took too long to connect to someone'}
          </p>
          <div className="mt-3 flex justify-center gap-2">
            <Button variant="secondary" onClick={leave}>
              Leave
            </Button>
            <Button onClick={next}>
              Next <SkipForward className="size-4" aria-hidden />
            </Button>
          </div>
        </motion.div>
      )}
      <PlayDialog
        open={choosing && on}
        onOpenChange={setChoosing}
        them={chat?.them.name ?? ''}
        onInvite={(id) => game?.table.invite(id)}
      />
    </div>
  );
}
