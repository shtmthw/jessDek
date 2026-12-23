import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/Button';
import { exit, spring } from '@/lib/motion';
import { entryOf } from './registry';
import type { Declined, Table, TableSnapshot } from './table';

const DECLINED: Record<Declined, string> = {
  no: 'They’d rather not play right now',
  lapsed: 'They didn’t answer your invite',
  'cant-play': 'They can’t play that one: one of you has an older jessDek open',
};
/** How long "they'd rather not" stays in the chat. */
const DECLINED_MS = 8_000;

/** An invite in the chat, yours or theirs, or what became of yours. */
export function InviteCard({ table, view }: { table: Table; view: TableSnapshot }) {
  const { invite, declined } = view;
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    setHidden(false);
    if (!declined) return;
    const t = setTimeout(() => setHidden(true), DECLINED_MS);
    return () => clearTimeout(t);
  }, [declined, invite]);

  if (!invite) {
    if (!declined || hidden) return null;
    return (
      <p role="status" className="mt-4 text-center text-xs text-muted-foreground">
        {DECLINED[declined]}
      </p>
    );
  }
  const { name, icon: Icon } = entryOf(invite.game);
  const theirs = invite.from === 'them';
  return (
    <motion.div
      role="group"
      aria-label={`Invite to ${name}`}
      className="mx-auto mt-4 flex w-full max-w-sm items-center gap-3 rounded-2xl border border-border bg-background p-3 shadow-sm"
      initial={{ opacity: 0, y: 10, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, transition: exit.fast }}
      transition={spring.soft}
    >
      <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand/10 text-brand-text">
        <Icon className="size-5" aria-hidden />
      </span>
      <p role="status" className="min-w-0 flex-1 text-sm">
        <span className="block truncate font-semibold">{name}</span>
        <span className="block text-muted-foreground">
          {theirs ? 'They want to play' : 'Waiting for their answer…'}
        </span>
      </p>
      <span className="flex shrink-0 gap-1.5">
        {theirs ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => table.decline()}>
              Not now
            </Button>
            <Button size="sm" onClick={() => table.accept()}>
              Play
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => table.quit()}>
            Cancel
          </Button>
        )}
      </span>
    </motion.div>
  );
}
