import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Avatar } from '@/components/Avatar';
import { Button } from '@/components/Button';
import { exit, spring } from '@/lib/motion';
import { useSoundsEnabled } from '@/lib/sounds';
import type { Snapshot } from './live';

/** After this long, say that it's quiet rather than leave them wondering. */
export const QUIET_MS = 30_000;

export function WaitingScreen({
  state,
  look,
  member,
  onStop,
}: {
  state: Snapshot;
  look: { avatar: string | null; color: string };
  /** Signed in: there is more of jessDek to go to meanwhile. */
  member: boolean;
  onStop: () => void;
}) {
  const { phase, since, online } = state;
  const waiting = phase === 'waiting';
  const [quiet, setQuiet] = useState(false);
  const [sounds] = useSoundsEnabled();
  useEffect(() => {
    setQuiet(false);
    if (!waiting) return;
    const t = setTimeout(() => setQuiet(true), Math.max(0, since + QUIET_MS - Date.now()));
    return () => clearTimeout(t);
  }, [waiting, since]);

  const title = phase === 'connecting' ? 'Found someone…' : 'Looking for someone…';
  return (
    <>
      <div className="relative flex size-36 items-center justify-center">
        {/* Rings going out from you while you wait. Still when motion is reduced. */}
        {[0, 1].map((i) => (
          <motion.span
            key={i}
            aria-hidden
            className="absolute inset-0 rounded-full border border-brand-text/40"
            initial={{ scale: 0.55, opacity: 0 }}
            animate={{ scale: 1, opacity: [0, 0.8, 0] }}
            transition={{ duration: 2.8, delay: i * 1.4, repeat: Infinity, ease: 'easeOut' }}
          />
        ))}
        <Avatar
          name="You"
          color={look.color}
          avatar={look.avatar}
          size="lg"
          className="scale-110"
        />
      </div>
      <div role="status" className="mt-6 grid justify-items-center">
        <AnimatePresence initial={false} mode="wait">
          <motion.h2
            key={title}
            className="text-xl font-semibold tracking-tight"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6, transition: exit.fast }}
            transition={spring.soft}
          >
            {title}
          </motion.h2>
        </AnimatePresence>
        <p className="tabular mt-1.5 text-[15px] text-muted-foreground">
          {online <= 1 ? '1 person here right now: you' : `${online} people here right now`}
        </p>
      </div>
      {quiet ? (
        <motion.p
          role="status"
          className="mt-5 rounded-xl bg-muted px-3.5 py-2.5 text-sm"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={spring.soft}
        >
          {/* In view, not just open: a tab in the background stops waiting after a minute. */}
          Quiet right now. Keep this tab in view
          {sounds ? ' and we’ll chime when someone comes.' : ': someone may come any moment.'}
          {member ? (
            <>
              {' '}
              Or see who shares your interests in{' '}
              <Link to="/discover" className="font-medium text-brand-text hover:underline">
                Discover
              </Link>
              .
            </>
          ) : null}
        </motion.p>
      ) : null}
      <Button variant="secondary" className="mt-7 min-w-32" onClick={onStop}>
        Stop
      </Button>
    </>
  );
}
