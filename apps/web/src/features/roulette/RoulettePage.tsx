import { useQuery } from '@apollo/client';
import { ArrowLeft, Dices, Flag } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { Button, buttonClass } from '@/components/Button';
import { Wordmark } from '@/components/Wordmark';
import { ROULETTE } from '@/lib/gql';
import { spring } from '@/lib/motion';
import { InsecureBanner } from '../InsecureBanner';
import { OutdatedBanner } from '../OutdatedBanner';
import { useViewerOrGuest } from '../session/ViewerProvider';
import { ChatScreen } from './ChatScreen';
import type { Snapshot } from './live';
import { ReportDialog } from './ReportDialog';
import { guestLook, rollLook, type GuestLook } from './look';
import { StartScreen } from './StartScreen';
import { useRoulette } from './useRoulette';
import { WaitingScreen } from './WaitingScreen';

/**
 * Roulette: one page for the wait and the chat, at /roulette. Signed in, it sits in the main pane;
 * signed out, it fills the screen, and it is all a guest can use.
 */
export function RoulettePage() {
  const guest = useViewerOrGuest() === null;
  // Asked again on every visit: the server's owner can switch it off.
  const { data, loading, refetch } = useQuery(ROULETTE, { fetchPolicy: 'cache-and-network' });
  const body =
    data && !data.roulette.enabled ? (
      <Plain guest={guest} title="Roulette is off on this server" />
    ) : data ? (
      <Roulette guest={guest} online={data.roulette.online} onAskServer={() => void refetch()} />
    ) : loading ? (
      <div className="h-full" aria-busy />
    ) : (
      <Plain guest={guest} title="Can’t reach the server">
        <Button onClick={() => void refetch()}>Try again</Button>
      </Plain>
    );
  if (!guest) return <div className="h-full min-h-dvh bg-background md:min-h-0">{body}</div>;
  return (
    <div className="flex h-dvh flex-col bg-background">
      <InsecureBanner />
      <OutdatedBanner />
      <main className="min-h-0 flex-1">{body}</main>
    </div>
  );
}

const ASK_EVERY_MS = 15_000;

function Roulette({
  guest,
  online,
  onAskServer,
}: {
  guest: boolean;
  online: number;
  onAskServer: () => void;
}) {
  const viewer = useViewerOrGuest();
  const [guestsLook, setGuestsLook] = useState<GuestLook>(guestLook);
  const roulette = useRoulette(guest);
  const phase = roulette?.state.phase;
  const notice = roulette?.state.notice;

  // The number on the start screen, kept true while they look at it, and whether Roulette is still on
  // after a connection broke. Waiting, the server says both by itself.
  const ask = useRef(onAskServer);
  ask.current = onAskServer;
  useEffect(() => {
    if (phase !== 'start') return;
    ask.current();
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') ask.current();
    }, ASK_EVERY_MS);
    return () => clearInterval(t);
  }, [phase, notice]);

  // Reported, or not: said once, wherever they are by then.
  const report = roulette?.state.report;
  const [reporting, setReporting] = useState(false);
  const before = useRef(report);
  useEffect(() => {
    if (before.current === 'sending' && report === 'sent') toast.success('Report sent');
    if (before.current === 'sending' && report === 'none')
      toast.error('The report couldn’t be sent');
    before.current = report;
  }, [report]);

  if (!roulette) return <div className="h-full" aria-busy />;
  const { live, state, game } = roulette;
  const reportable = state.report === 'none' ? state.reportable : null;
  const look = viewer ? { avatar: viewer.avatar, color: viewer.avatarColor } : guestsLook;
  const start = () => void live.start(look);

  const dialog = state.reportable ? (
    <ReportDialog
      open={reporting && reportable !== null}
      onOpenChange={setReporting}
      live={live}
      name={state.reportable.them.name}
      lines={live.reportLines()}
      chatting={state.phase === 'chat'}
    />
  ) : null;
  // Out of the chat, the last one can still be reported for its 10 minutes.
  const reportLast = reportable ? (
    <Button variant="ghost" size="sm" className="mt-3" onClick={() => setReporting(true)}>
      <Flag className="size-4" aria-hidden /> Report {reportable.them.name}
    </Button>
  ) : null;

  switch (state.phase) {
    case 'chat':
    case 'ended':
      return (
        <>
          <ChatScreen live={live} state={state} game={game} onReport={() => setReporting(true)} />
          {dialog}
        </>
      );
    case 'joining':
    case 'waiting':
    case 'connecting':
      return (
        <Frame guest={guest}>
          <WaitingScreen
            state={state}
            look={look}
            member={!guest}
            onStop={() => void live.leave()}
          />
          {reportLast}
          {dialog}
        </Frame>
      );
    case 'refused':
      return (
        <Refused guest={guest} state={state} onRetry={start} onBack={() => void live.leave()} />
      );
    case 'start':
      return (
        <Frame guest={guest}>
          <StartScreen
            notice={state.notice}
            look={look}
            online={online}
            onRoll={guest ? () => setGuestsLook(rollLook()) : undefined}
            onStart={start}
          />
          {reportLast}
          {dialog}
        </Frame>
      );
  }
}

/** The page around everything but the chat, which has a header of its own. */
function Frame({ guest, children }: { guest: boolean; children: ReactNode }) {
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-[calc(4rem+env(safe-area-inset-top))] shrink-0 items-center gap-2 px-4 pt-[env(safe-area-inset-top)] md:px-6">
        {guest ? (
          <>
            <h1 className="flex flex-1 items-center">
              <Wordmark height={30} />
              <span className="sr-only">Roulette</span>
            </h1>
            <Link to="/" className={buttonClass('ghost', 'sm')}>
              Sign in
            </Link>
          </>
        ) : (
          <>
            <Link
              to="/"
              aria-label="Back to chats"
              className="-ml-2 inline-flex size-11 items-center justify-center rounded-xl text-foreground transition-colors hover:bg-muted md:hidden"
            >
              <ArrowLeft className="size-5" />
            </Link>
            <h1 className="min-w-0 flex-1 truncate text-[17px] font-semibold tracking-tight md:text-lg">
              Roulette
            </h1>
          </>
        )}
      </header>
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <motion.div
          className="m-auto flex w-full max-w-sm flex-col items-center px-6 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-4 text-center"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={spring.soft}
        >
          {children}
        </motion.div>
      </div>
    </div>
  );
}

/** A page with one thing to say. */
function Plain({
  guest,
  title,
  text,
  children,
}: {
  guest: boolean;
  title: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <Frame guest={guest}>
      <span className="inline-flex size-16 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Dices className="size-7" aria-hidden />
      </span>
      <h2 className="mt-5 text-xl font-semibold tracking-tight">{title}</h2>
      {text ? <p className="mt-1.5 text-[15px] text-muted-foreground">{text}</p> : null}
      {children ? <div className="mt-6 flex flex-col items-center gap-2">{children}</div> : null}
    </Frame>
  );
}

const SECOND = 1000;
const DAY = 24 * 60 * 60 * SECOND;

/** "in 12 seconds", "at 14:05" or "on Tuesday at 14:05". */
function whenAgain(until: number, now: number): string {
  const left = until - now;
  if (left < 90 * SECOND) {
    const s = Math.max(1, Math.ceil(left / SECOND));
    return `in ${s} second${s === 1 ? '' : 's'}`;
  }
  const at = new Date(until);
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (at.toDateString() === new Date(now).toDateString()) return `at ${time}`;
  const day = at.toLocaleDateString(
    [],
    left < 6 * DAY ? { weekday: 'long' } : { day: 'numeric', month: 'long' },
  );
  return `on ${day} at ${time}`;
}

function Refused({
  guest,
  state,
  onRetry,
  onBack,
}: {
  guest: boolean;
  state: Snapshot;
  onRetry: () => void;
  onBack: () => void;
}) {
  const { code, until } = state.refused!;
  const [now, setNow] = useState(() => Date.now());
  const waiting = until !== null && until > now;
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNow(Date.now()), SECOND);
    return () => clearInterval(t);
  }, [waiting]);

  const again = waiting ? `You can come back ${whenAgain(until, now)}.` : undefined;
  const said = {
    off: { title: 'Roulette is off on this server' },
    full: { title: 'Roulette is full right now', text: 'Try again in a little while.' },
    slow_down: {
      title: 'Slow down a little',
      text: again ?? 'You moved on very quickly a few times.',
    },
    banned: {
      title: 'You can’t use Roulette for now',
      // Also seen by someone whose ban was made by hand, or by another guest at a banned address.
      text: [
        'This follows reports about chats from here, or a decision by whoever runs this site.',
        again,
      ]
        .filter(Boolean)
        .join(' '),
    },
  }[code] as { title: string; text?: string };

  return (
    <Plain guest={guest} {...said}>
      {code === 'off' ? null : (
        <Button onClick={onRetry} disabled={waiting}>
          Try again
        </Button>
      )}
      {code === 'off' ? null : (
        <Button variant="ghost" onClick={onBack}>
          Back
        </Button>
      )}
    </Plain>
  );
}
