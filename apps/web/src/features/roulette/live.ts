import { isOutdated } from '@/lib/outdated';
import type { FrameKind, Match, MatchHandlers, Seat } from './session';

/**
 * Roulette in one tab: the connection to `/roulette-live`, the wait, and the chat on it. No React in
 * here; the page reads `snapshot` and calls the actions. Everything lives in this object, in the
 * page's memory: no Apollo cache, no drafts, no IndexedDB.
 *
 * The socket is ordered, and the server moves someone on only when they ask to (`next`), so a frame
 * of one match can never arrive in the next one.
 */

/** What a person looks like to the other, as the server passes it on. */
export interface Look {
  name: string;
  /** An avatar recipe, or null for the default character. Untrusted: read it with `parseRecipe`. */
  avatar: string | null;
  color: string;
}

export interface Line {
  id: number;
  mine: boolean;
  text: string;
  at: number;
}

export type EndedWhy =
  /** They pressed Next or Leave, or their connection closed. */
  | 'left'
  /** The other side (or this one) stopped answering. */
  | 'dropped'
  /** Nobody said anything for five minutes. */
  | 'idle'
  /** This browser's own connection broke. */
  | 'lost'
  /** Something arrived that didn't open: the chat can't be trusted to go on. */
  | 'broken'
  /** You reported them. */
  | 'reported';

export type Notice =
  /** The tab was in the background for over a minute, so it stopped waiting. */
  | 'away'
  /** The connection broke while waiting. */
  | 'lost'
  /** Roulette was opened in another tab. */
  | 'elsewhere'
  /** Signed out, or the guest pass ran out. */
  | 'signed-out'
  /** This tab runs an older jessDek than the person it met. The app's own banner asks for the reload. */
  | 'outdated';

export type RefusedCode = 'banned' | 'slow_down' | 'full' | 'off';

export interface Snapshot {
  phase: 'start' | 'joining' | 'waiting' | 'connecting' | 'chat' | 'ended' | 'refused';
  /** People in Roulette, this one included: the server's real number. */
  online: number;
  /** When this wait began (ms). */
  since: number;
  /** The chat on screen, from the moment it opens until Next or Leave. */
  chat: { matchId: string; seat: Seat; you: Look; them: Look } | null;
  lines: readonly Line[];
  /** They're typing. */
  typing: boolean;
  why: EndedWhy | null;
  refused: { code: RefusedCode; until: number | null } | null;
  /** Why the start screen is showing, if it wasn't asked for. */
  notice: Notice | null;
  /** The last chat, while it can be reported: during it and for 10 minutes after. */
  reportable: { matchId: string; them: Look } | null;
  /** How far the report of `reportable` is. */
  report: 'none' | 'sending' | 'sent';
}

export type SendResult = 'sent' | 'too-fast' | 'not-sent';

export interface LiveOptions {
  connect(): WebSocket;
  /** Makes sure this browser may connect: gets a guest pass, or does nothing for someone signed in. */
  admit(): Promise<void>;
  /** Loads the encryption. Done before joining, so none of the 8 seconds goes on downloading it. */
  loadSession(): Promise<{
    openMatch(matchId: string, seat: Seat, handlers: MatchHandlers): Match;
  }>;
  /** A chat opened (the match sound). */
  onMatch?(): void;
  /** A sealed `game` frame arrived. */
  onGame?(body: string): void;
}

export const AWAY_MS = 60_000;
export const REPORT_FOR_MS = 10 * 60 * 1000;
export const REPORT_LINES = 20;
/** The server allows 40 frames per 10 seconds and then hangs up, so stay well under it. */
const FRAMES_WINDOW_MS = 10_000;
const MAX_FRAMES = 30;
/** Room kept for games on top of that: a lost move would end one. They queue when even this is full. */
const GAME_FRAMES = 8;
const GAME_RETRY_MS = 250;
const MAX_GAME_QUEUE = 20;
const TYPING_EVERY_MS = 3_000;
const TYPING_SHOWS_MS = 5_000;

const CLOSED = { auth: 4403, replaced: 4409, tooMany: 4429 };

const START: Snapshot = {
  phase: 'start',
  online: 0,
  since: 0,
  chat: null,
  lines: [],
  typing: false,
  why: null,
  refused: null,
  notice: null,
  reportable: null,
  report: 'none',
};

interface Current {
  id: string;
  seat: Seat;
  you: Look;
  them: Look;
  match: Match;
}

export function createLive(options: LiveOptions) {
  let state = START;
  const listeners = new Set<() => void>();
  const set = (change: Partial<Snapshot>) => {
    state = { ...state, ...change };
    listeners.forEach((l) => l());
  };

  let ws: WebSocket | null = null;
  /** A connection on its way, shared by whoever asks meanwhile. */
  let opening: Promise<void> | null = null;
  /** The match being agreed or chatted in. */
  let current: Current | null = null;
  let session: Awaited<ReturnType<LiveOptions['loadSession']>> | null = null;
  /** What this tab last joined with: the 18+ tick is the page's to ask for. */
  let look: { avatar: string | null; color: string } | null = null;
  /** Goes up whenever the person changes their mind, so older work in progress gives up. */
  let turn = 0;
  let lineId = 0;
  let destroyed = false;
  /** When each frame of the last 10 seconds was handed over to be sealed and sent. */
  let sentAt: number[] = [];
  let typingSentAt = 0;
  /** Game messages waiting for room, in order. */
  let gameQueue: string[] = [];
  let gameTimer: ReturnType<typeof setTimeout> | undefined;
  let typingTimer: ReturnType<typeof setTimeout> | undefined;
  let awayTimer: ReturnType<typeof setTimeout> | undefined;
  let reportTimer: ReturnType<typeof setTimeout> | undefined;
  /** The lines of `reportable`, which outlive the chat on screen. */
  let reportLines: readonly Line[] = [];

  const tell = (message: Record<string, unknown>): boolean => {
    if (ws?.readyState !== 1) return false;
    ws.send(JSON.stringify(message));
    return true;
  };

  /** Room for one more frame? `spare` leaves some for what matters more; games use a bit extra. */
  const roomToSend = (spare = 0): boolean => {
    const from = Date.now() - FRAMES_WINDOW_MS;
    sentAt = sentAt.filter((t) => t > from);
    return sentAt.length < MAX_FRAMES - spare;
  };

  const countFrame = () => void sentAt.push(Date.now());

  // ---- the connection ----

  /** An open connection, made if there is none. Rejects when it can't be. */
  function connection(): Promise<void> {
    if (ws?.readyState === 1) return Promise.resolve();
    opening ??= connect().finally(() => (opening = null));
    return opening;
  }

  async function connect(): Promise<void> {
    await options.admit();
    if (destroyed) throw new Error('gone');
    const socket = options.connect();
    socket.binaryType = 'arraybuffer';
    ws = socket;
    socket.onmessage = (e: MessageEvent<string | ArrayBuffer>) => {
      if (ws !== socket) return;
      if (typeof e.data === 'string') onServer(JSON.parse(e.data) as Record<string, unknown>);
      else current?.match.receive(e.data);
    };
    return new Promise((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onclose = (e) => {
        reject(new Error('closed'));
        if (ws === socket) onClosed(e.code);
      };
    });
  }

  function onClosed(code: number): void {
    ws = null;
    turn += 1;
    const inChat = state.phase === 'chat';
    // The report may not have arrived: let them press it again.
    if (state.report === 'sending') set({ report: 'none' });
    void dropMatch().then((gone) => {
      // Moved on already: it was refused, ended, or started again.
      if (ws || destroyed) return;
      if (inChat && gone && state.chat?.matchId === gone) return ended('lost');
      if (!['joining', 'waiting', 'connecting'].includes(state.phase)) return;
      if (code === CLOSED.tooMany)
        return set({ phase: 'refused', refused: { code: 'slow_down', until: null } });
      toStart(
        code === CLOSED.replaced ? 'elsewhere' : code === CLOSED.auth ? 'signed-out' : 'lost',
      );
    });
  }

  function toStart(notice: Notice | null): void {
    clearChat();
    set({ phase: 'start', notice, refused: null, online: 0 });
  }

  // ---- what the server says ----

  function onServer(message: Record<string, unknown>): void {
    switch (message.type) {
      case 'waiting': {
        // Only to someone who is waiting to hear it: not after they pressed Stop.
        if (!['joining', 'waiting', 'connecting'].includes(state.phase)) return;
        // The other person never answered, so this one is back in the line.
        current?.match.close();
        current = null;
        const already = state.phase === 'waiting';
        set({
          phase: 'waiting',
          online: message.online as number,
          since: already ? state.since : Date.now(),
        });
        return watchAway();
      }
      case 'matched':
        return onMatched(message as unknown as Omit<Current, 'match'> & { matchId: string });
      case 'ended':
        return onEnded(message.why as EndedWhy);
      case 'refused': {
        const until = message.until ? Date.parse(message.until as string) : null;
        turn += 1;
        clearChat();
        return set({
          phase: 'refused',
          refused: { code: message.code as RefusedCode, until },
        });
      }
      case 'reported':
        if (state.reportable?.matchId !== message.matchId) return;
        // Not ok: its 10 minutes are over on the server, or the server restarted and forgot it.
        return set(message.ok ? { report: 'sent' } : { report: 'none', reportable: null });
    }
  }

  function onMatched(m: { matchId: string; seat: Seat; you: Look; them: Look }): void {
    // Pressed Stop just as it came: the `leave` on its way tells the server.
    if (state.phase !== 'waiting' && state.phase !== 'joining' && state.phase !== 'connecting')
      return;
    clearTimeout(awayTimer);
    current?.match.close();
    set({ phase: 'connecting' });
    const mine = (): boolean => current?.id === m.matchId;
    countFrame(); // HELLO or ACCEPT
    const match = session!.openMatch(m.matchId, m.seat, {
      send: (frame) => {
        if (ws?.readyState === 1) ws.send(frame as Uint8Array<ArrayBuffer>);
      },
      onOpen: () => {
        if (!mine()) return;
        if (m.seat === 'a') countFrame(); // `ready`
        clearTimeout(reportTimer);
        reportLines = [];
        gameQueue = [];
        set({
          phase: 'chat',
          chat: { matchId: m.matchId, seat: m.seat, you: m.you, them: m.them },
          lines: [],
          typing: false,
          why: null,
          reportable: { matchId: m.matchId, them: m.them },
          report: 'none',
        });
        options.onMatch?.();
      },
      onFrame: (kind, body) => mine() && onFrame(kind, body),
      onFail: (code) => {
        if (!mine()) return;
        current = null;
        if (code === 'FRAME') {
          tell({ type: 'leave' });
          return ended('broken');
        }
        // Another version answered. If this tab is the one behind (`session.ts` worked that out),
        // everyone it met would fail the same way, so it stops.
        if (code === 'VERSION' && isOutdated()) {
          tell({ type: 'leave' });
          return toStart('outdated');
        }
        // No chat came of it, so nothing is lost by meeting someone else.
        requeue();
      },
    });
    current = { id: m.matchId, seat: m.seat, you: m.you, them: m.them, match };
  }

  function requeue(): void {
    set({ phase: 'joining' });
    tell({ type: 'next' });
  }

  function onEnded(why: EndedWhy): void {
    if (state.phase === 'connecting') {
      const over = current;
      // The other person left while this side was still opening their first frame.
      if (why === 'left')
        return void dropMatch().then(() => {
          if (state.phase === 'chat' && state.chat?.matchId === over?.id) ended('left');
          else if (state.phase === 'connecting') requeue();
        });
      current?.match.close();
      current = null;
      return ended(why);
    }
    if (state.phase !== 'chat') return;
    const id = state.chat!.matchId;
    void dropMatch().then(() => {
      if (state.phase === 'chat' && state.chat?.matchId === id) ended(why);
    });
  }

  /** Ends the encryption once everything that arrived has been opened. Resolves to the match's id. */
  async function dropMatch(): Promise<string | null> {
    const over = current;
    if (!over) return null;
    await over.match.settled();
    over.match.close();
    if (current === over) current = null;
    return over.id;
  }

  function ended(why: EndedWhy): void {
    clearTimeout(typingTimer);
    current?.match.close();
    current = null;
    set({ phase: 'ended', why, typing: false });
    if (state.chat) keepReportable();
  }

  /** The chat leaves the screen. What can still be reported stays for its 10 minutes. */
  function clearChat(): void {
    clearTimeout(typingTimer);
    clearTimeout(awayTimer);
    if (state.phase === 'chat') keepReportable();
    current?.match.close();
    current = null;
    set({ chat: null, lines: [], typing: false, why: null });
  }

  function keepReportable(): void {
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => {
      reportLines = [];
      set({ reportable: null, report: 'none' });
    }, REPORT_FOR_MS);
  }

  // ---- the chat ----

  function addLine(mine: boolean, text: string): void {
    const lines = [...state.lines, { id: ++lineId, mine, text, at: Date.now() }];
    reportLines = lines.slice(-REPORT_LINES);
    set(mine ? { lines } : { lines, typing: false });
  }

  function onFrame(kind: FrameKind, body: string): void {
    if (kind === 'game') return options.onGame?.(body);
    clearTimeout(typingTimer);
    if (kind === 'text') return addLine(false, body);
    set({ typing: true });
    typingTimer = setTimeout(() => set({ typing: false }), TYPING_SHOWS_MS);
  }

  // ---- away ----

  /** A hidden tab may be a forgotten one, and its timers and keys are too slow to answer a match. */
  function watchAway(): void {
    clearTimeout(awayTimer);
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') return;
    if (state.phase !== 'waiting') return;
    awayTimer = setTimeout(() => {
      if (state.phase !== 'waiting' || document.visibilityState !== 'hidden') return;
      turn += 1;
      tell({ type: 'leave' });
      toStart('away');
    }, AWAY_MS);
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', watchAway);

  // ---- what the person does ----

  async function start(mine: { avatar: string | null; color: string }): Promise<void> {
    look = mine;
    const now = ++turn;
    clearChat();
    set({ phase: 'joining', notice: null, refused: null });
    try {
      session ??= await options.loadSession();
      await connection();
      if (now !== turn) return;
      tell({ type: 'join', adult: true, ...mine });
    } catch {
      // A close with a reason has said so already (`onClosed`).
      if (now === turn && state.phase === 'joining') toStart('lost');
    }
  }

  /** Ends the chat, if there is one, and waits for the next person. */
  async function next(): Promise<void> {
    if (state.phase !== 'chat' && state.phase !== 'ended') return;
    const now = ++turn;
    if (state.phase === 'chat') keepReportable();
    set({ phase: 'joining' });
    await dropMatch(); // a last word still being sealed goes out first
    if (now !== turn) return;
    clearChat();
    if (!tell({ type: 'next' }) && look) await start(look);
  }

  /** Stop, or Leave: back to the start screen. */
  async function leave(): Promise<void> {
    const now = ++turn;
    if (state.phase === 'chat') await dropMatch(); // as in `next`
    tell({ type: 'leave' });
    if (now === turn) toStart(null);
  }

  function send(text: string): SendResult {
    if (state.phase !== 'chat' || !current) return 'not-sent';
    if (!roomToSend()) return 'too-fast';
    countFrame();
    current.match.send('text', text);
    typingSentAt = 0;
    addLine(true, text);
    return 'sent';
  }

  /** Call on every keystroke: at most one goes out every few seconds. */
  function typing(): void {
    if (state.phase !== 'chat' || !current || !roomToSend(10)) return;
    if (Date.now() - typingSentAt < TYPING_EVERY_MS) return;
    typingSentAt = Date.now();
    countFrame();
    current.match.send('typing', '');
  }

  /**
   * A minigame's message. It waits its turn when a lot has just been sent, because the game can't go
   * on without it. False when there's no chat to send it in.
   */
  function sendGame(body: string): boolean {
    if (state.phase !== 'chat' || !current || gameQueue.length >= MAX_GAME_QUEUE) return false;
    gameQueue.push(body);
    flushGames();
    return true;
  }

  function flushGames(): void {
    clearTimeout(gameTimer);
    if (state.phase !== 'chat' || !current) return void (gameQueue = []);
    while (gameQueue.length && roomToSend(-GAME_FRAMES)) {
      countFrame();
      current.match.send('game', gameQueue.shift()!);
    }
    if (gameQueue.length) gameTimer = setTimeout(flushGames, GAME_RETRY_MS);
  }

  /**
   * Reports the chat on screen or the last one, with this browser's copy of its last 20 messages if
   * `withLines`. Reporting ends the chat; the other person only sees that you left.
   */
  async function report(reason: string, withLines: boolean): Promise<void> {
    const about = state.reportable;
    if (!about || state.report !== 'none') return;
    const lines = withLines ? reportLines.map(({ mine, text }) => ({ mine, text })) : null;
    set({ report: 'sending' });
    if (state.phase === 'chat' && state.chat?.matchId === about.matchId) ended('reported');
    try {
      await connection();
      if (!tell({ type: 'report', matchId: about.matchId, reason, lines })) throw new Error('lost');
    } catch {
      const now: Snapshot = state; // it changed since the check above
      if (now.reportable === about && now.report === 'sending') set({ report: 'none' });
    }
  }

  /** The page is going away: nothing of the chat stays. */
  function destroy(): void {
    destroyed = true;
    turn += 1;
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', watchAway);
    for (const t of [typingTimer, awayTimer, reportTimer, gameTimer]) clearTimeout(t);
    current?.match.close();
    current = null;
    reportLines = [];
    const socket = ws;
    ws = null;
    socket?.close(1000);
    state = START;
    listeners.clear();
  }

  return {
    snapshot: () => state,
    /** What a report of `reportable` would send: this browser's copy of its last messages. */
    reportLines: () => reportLines,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start,
    next,
    leave,
    send,
    typing,
    sendGame,
    report,
    destroy,
  };
}

export type Live = ReturnType<typeof createLive>;
