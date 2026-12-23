import { Check, Dices, RefreshCw } from 'lucide-react';
import { motion } from 'motion/react';
import { useState } from 'react';
import { Avatar } from '@/components/Avatar';
import { Button } from '@/components/Button';
import { cn } from '@/lib/cn';
import { spring } from '@/lib/motion';
import type { Notice } from './live';
import { saidAdult, setSaidAdult } from './look';

/** Why they're back here, when they didn't ask to be. */
const NOTICES: Record<Notice, string> = {
  away: 'You stopped waiting because this tab was in the background for a minute.',
  lost: 'Couldn’t stay connected. Check your connection and press Start.',
  elsewhere: 'Roulette is open in another tab now.',
  'signed-out': 'You were away for a while. Press Start to go on.',
  outdated: 'jessDek was updated. Reload this page to go on.',
};

export function StartScreen({
  notice,
  look,
  online,
  onRoll,
  onStart,
}: {
  notice: Notice | null;
  look: { avatar: string | null; color: string };
  /** People in Roulette now. */
  online: number;
  /** Guests only: another random avatar. */
  onRoll?: () => void;
  onStart: () => void;
}) {
  const [adult, setAdult] = useState(saidAdult);
  return (
    <>
      <div className="relative">
        <motion.div
          // Each roll pops the new face in.
          key={look.avatar}
          initial={{ scale: 0.8, opacity: 0.4 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={spring.pop}
        >
          <Avatar
            name="You"
            color={look.color}
            avatar={look.avatar}
            size="lg"
            className="scale-125"
          />
        </motion.div>
        {onRoll ? (
          <button
            type="button"
            onClick={onRoll}
            aria-label="Another avatar"
            title="Another avatar"
            className="absolute -bottom-3 -right-5 inline-flex size-9 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className="size-4" />
          </button>
        ) : null}
      </div>
      <h2 className="mt-8 text-2xl font-bold tracking-tight">Meet someone new</h2>
      <p className="mt-2 text-pretty text-[15px] text-muted-foreground">
        A live chat with a stranger, with minigames. You both get a random name, and nothing is
        saved unless one of you reports the chat.
      </p>

      {notice ? (
        <p role="status" className="mt-5 w-full rounded-xl bg-muted px-3.5 py-2.5 text-sm">
          {NOTICES[notice]}
        </p>
      ) : null}

      <label className="mt-6 flex w-full cursor-pointer select-none items-center gap-3 rounded-xl border border-border px-3.5 py-3 text-left text-[15px] transition-colors hover:bg-muted/60">
        <input
          type="checkbox"
          checked={adult}
          onChange={(e) => {
            setAdult(e.target.checked);
            setSaidAdult(e.target.checked);
          }}
          className="peer sr-only"
        />
        <span
          aria-hidden
          className={cn(
            'inline-flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors',
            'peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand-text',
            adult ? 'border-brand bg-brand text-brand-foreground' : 'border-muted-foreground/50',
          )}
        >
          {adult ? <Check className="size-3.5" strokeWidth={3} /> : null}
        </span>
        I’m 18 or over
      </label>
      {notice === 'outdated' ? (
        <Button className="mt-3 w-full" onClick={() => location.reload()}>
          <RefreshCw className="size-4" aria-hidden /> Reload
        </Button>
      ) : (
        <Button className="mt-3 w-full" disabled={!adult} onClick={onStart}>
          <Dices className="size-4" aria-hidden /> Start
        </Button>
      )}
      <p className="tabular mt-4 text-sm text-muted-foreground">
        {online === 0
          ? 'Nobody is here right now.'
          : online === 1
            ? '1 person is here right now.'
            : `${online} people are here right now.`}
      </p>
    </>
  );
}
