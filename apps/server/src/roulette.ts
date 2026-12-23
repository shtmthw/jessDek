import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { clientAddress, networkOf } from './address.js';
import { config } from './config.js';
import { prisma } from './db.js';
import { deny, sameOrigin } from './origin.js';
import { RateLimiter } from './rateLimit.js';
import { blockedPeople } from './services/blocks.js';
import { guestTokenFrom, randomNames, readGuest } from './services/guests.js';
import { bannedUntil, fileReport, parseReport, reportedPeople } from './services/reports.js';
import { rouletteQueue } from './services/rouletteQueue.js';
import {
  checkSession,
  claimsFromCookieHeader,
  SESSION_ENDED_CLOSE,
  sessionFromCookieHeader,
  socketIsLive,
  trackSocket,
  untrackSocket,
} from './services/sessions.js';
import { parseAvatar } from './services/users.js';

/**
 * Roulette's live part: one WebSocket per person, `/roulette-live`. The server pairs people who are
 * waiting and passes their frames to each other *as they are*. The two browsers agree on a key of
 * their own for each match (CRYPTO.md §5), so what passes through here is ciphertext, held in memory
 * for as long as the other side takes to read it, never logged and never stored.
 *
 * Text frames are JSON between one browser and the server. Binary frames are for the other person.
 * Everything lives in memory, like presence and the relay: one server instance, and a restart ends
 * every wait and every chat.
 */

type Seat = 'a' | 'b';

/** What a stranger sees of someone: never a username, display name, card or account id. */
interface Look {
  avatar: string | null;
  color: string;
}

interface Person {
  /** `u:<user id>` or `g:<guest id>` (services/rouletteQueue.ts). */
  key: string;
  member: { userId: string; sessionId: string } | null;
  /** When a guest's pass runs out (ms): they finish the chat they're in, and start no other. */
  passUntil: number;
  /** Where they connect from (networkOf). */
  network: string;
  ws: WebSocket;
  /** They said they're 18 or over, on this connection. */
  adult: boolean;
  /** Waiting, chatting or just out of a chat: counted as in Roulette. */
  inside: boolean;
  look: Look | null;
  match: Match | null;
  /** Goes up with every join, next and leave, so a slow one can tell it's out of date. */
  turn: number;
  /** The number of people they were last told. */
  toldOnline: number;
  /** Answered the last ping. */
  alive: boolean;
}

interface Match {
  id: string;
  /** a waited longer and starts the handshake. */
  people: Record<Seat, Person>;
  /** Handshake frames passed so far, 0 to 3: a's HELLO, b's ACCEPT, a's first sealed frame. */
  step: number;
  timer?: ReturnType<typeof setTimeout>;
  over: boolean;
}

/** Who was in a chat, kept while it can be reported: during it and for 10 minutes after. */
interface Past {
  people: Record<Seat, { key: string; network: string }>;
  reportedBy: Set<Seat>;
}

type Why = 'left' | 'dropped' | 'idle';
type Refusal = 'banned' | 'slow_down' | 'full' | 'off';

export const ROULETTE_CLOSE = {
  /** A message that isn't one of ours, or `join` without the 18+ tick. */
  badMessage: 4400,
  /** Neither a session nor a guest pass (any more). */
  auth: SESSION_ENDED_CLOSE,
  /** Roulette was opened in another tab. */
  replaced: 4409,
  tooBig: 4413,
  tooMany: 4429,
} as const;

/** Mutable for tests. */
export const rouletteLimits = {
  /** All three handshake frames must have passed by then. */
  handshakeMs: 8_000,
  /** A chat in which neither side sends anything ends. */
  idleMs: 5 * 60 * 1000,
  pingMs: 25_000,
  /** How often waiting people are matched again without anyone arriving (a rest may have run out). */
  retryMs: 3_000,
  /** How often waiting people hear a changed number of people. */
  onlineMs: 2_000,
  /** A chat can be reported this long after it ended. */
  reportMs: 10 * 60 * 1000,
  socketsPerNetwork: 50,
  /** Unsent data to a receiver that doesn't read. */
  maxUnsent: 256 * 1024,
};
/** HELLO and ACCEPT are 1667 bytes, the largest sealed frame 1552. */
const MAX_FRAME = 2048;
/** A report carries up to 20 messages. */
const MAX_JSON = 64 * 1024;

/** Frames to the other person: 40 per 10 seconds each, then the socket closes. */
export const frameLimiter = new RateLimiter(40, 10_000);
/** `join` and `next`: 20 a minute, then `slow_down`. */
export const turnLimiter = new RateLimiter(20, 60_000);
/** Every message to the server, `leave` and refused ones included, then the socket closes. */
export const jsonLimiter = new RateLimiter(60, 60_000);

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_JSON });
/** Everyone connected, by key. */
const people = new Map<string, Person>();
/** Chats that can be reported, by match id. */
const chats = new Map<string, Past>();
let log: FastifyBaseLogger | undefined;

export function setRouletteLogger(logger: FastifyBaseLogger): void {
  log = logger;
}

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const other = (seat: Seat): Seat => (seat === 'a' ? 'b' : 'a');
const seatOf = (match: Match, person: Person): Seat => (match.people.a === person ? 'a' : 'b');

/** The real number of people in Roulette: everyone who pressed Start and hasn't stopped. */
export function rouletteOnline(): number {
  let n = 0;
  for (const p of people.values()) if (p.inside) n += 1;
  return n;
}

function send(person: Person, message: Record<string, unknown>): void {
  if (person.ws.readyState === person.ws.OPEN) person.ws.send(JSON.stringify(message));
}

const refuse = (person: Person, code: Refusal, until: number | null = null) =>
  send(person, { type: 'refused', code, until: until && new Date(until).toISOString() });

/** Whether this connection still speaks for whoever opened it: not replaced, not signed out. */
const speaksFor = (person: Person): boolean =>
  people.get(person.key) === person &&
  (!person.member || socketIsLive(person.member.sessionId, person.ws));

function tellWaiting(person: Person): void {
  person.toldOnline = rouletteOnline();
  send(person, { type: 'waiting', online: person.toldOnline });
}

// ---- waiting ----

/** Puts someone in the line and pairs whoever can be. */
function wait(person: Person, apart: Iterable<string>, front = false): void {
  rouletteQueue.join(person.key, apart, front);
  tellWaiting(person);
  pair();
}

function pair(): void {
  for (let next = rouletteQueue.next(); next; next = rouletteQueue.next()) {
    const [a, b] = next.map((key) => people.get(key));
    const here = [a, b].filter((p) => p !== undefined && speaksFor(p)) as Person[];
    if (here.length === 2) startMatch(here[0]!, here[1]!);
    // One is being signed out at this moment: the other keeps their place.
    else if (here.length === 1) void backToFront(here[0]!);
  }
}

/** Everyone this person must not meet: a block between two accounts or a recent report, either way. */
async function peopleToAvoid(person: Person): Promise<string[]> {
  const [blocked, reported] = await Promise.all([
    person.member ? blockedPeople(person.member.userId) : [],
    reportedPeople(person.key),
  ]);
  return [...[...blocked].map((id) => `u:${id}`), ...reported];
}

/**
 * Start and Next: takes this person's look, reads who they mustn't meet, and waits. Anything they
 * press meanwhile (`turn`) wins over it.
 */
async function enter(person: Person, look: Look | null): Promise<void> {
  if (!person.member && person.passUntil <= Date.now()) return person.ws.close(ROULETTE_CLOSE.auth);
  if (!turnLimiter.allow(person.key)) {
    stop(person);
    return refuse(person, 'slow_down', turnLimiter.resetAt(person.key));
  }
  turnLimiter.hit(person.key);
  if (!config.roulette.enabled) {
    stop(person);
    return refuse(person, 'off');
  }
  if (!person.inside && rouletteOnline() >= config.roulette.max) return refuse(person, 'full');
  person.inside = true;
  const turn = ++person.turn;
  // A member's look is their account's, whatever the browser says.
  if (person.member) {
    const user = await prisma.user.findUnique({
      where: { id: person.member.userId },
      select: { avatar: true, avatarColor: true },
    });
    if (!user) return person.ws.close(ROULETTE_CLOSE.auth);
    look = { avatar: user.avatar, color: user.avatarColor };
  }
  const [apart, banned] = await Promise.all([
    peopleToAvoid(person),
    bannedUntil(person.key, person.network),
  ]);
  if (person.turn !== turn || !speaksFor(person)) return;
  if (banned) {
    stop(person);
    return refuse(person, 'banned', banned);
  }
  person.look = look;
  announceOnline();
  wait(person, apart);
}

/** Out of the line and out of Roulette. The connection stays, for Start again. */
function stop(person: Person): void {
  person.turn += 1;
  person.inside = false;
  rouletteQueue.leave(person.key);
  announceOnline();
}

let onlineTimer: ReturnType<typeof setTimeout> | undefined;
/** Tells the people waiting how many are here, at most every couple of seconds. */
function announceOnline(): void {
  if (onlineTimer) return;
  onlineTimer = setTimeout(() => {
    onlineTimer = undefined;
    const online = rouletteOnline();
    for (const p of people.values())
      if (p.toldOnline !== online && rouletteQueue.has(p.key)) tellWaiting(p);
  }, rouletteLimits.onlineMs);
  onlineTimer.unref();
}

// ---- matches ----

function startMatch(a: Person, b: Person): void {
  const match: Match = { id: randomUUID(), people: { a, b }, step: 0, over: false };
  a.match = b.match = match;
  match.timer = setTimeout(() => noAnswer(match), rouletteLimits.handshakeMs);
  match.timer.unref();
  const [nameA, nameB] = randomNames();
  const looks = { a: { name: nameA, ...a.look }, b: { name: nameB, ...b.look } };
  for (const seat of ['a', 'b'] as const)
    send(match.people[seat], {
      type: 'matched',
      matchId: match.id,
      seat,
      you: looks[seat],
      them: looks[other(seat)],
    });
}

function finish(match: Match): void {
  match.over = true;
  clearTimeout(match.timer);
  match.people.a.match = null;
  match.people.b.match = null;
  if (chats.has(match.id))
    setTimeout(() => chats.delete(match.id), rouletteLimits.reportMs).unref();
}

/** Both had to say something within 8 seconds. Whoever's turn it was is out; the other waits on. */
function noAnswer(match: Match): void {
  const silent: Seat = match.step === 1 ? 'b' : 'a';
  finish(match);
  const gone = match.people[silent];
  stop(gone);
  send(gone, { type: 'ended', why: 'dropped' });
  void backToFront(match.people[other(silent)]);
}

/** Someone whose match never became a chat goes on waiting, ahead of everyone. */
async function backToFront(person: Person): Promise<void> {
  const turn = ++person.turn;
  const apart = await peopleToAvoid(person).catch(() => null);
  if (person.turn !== turn || !speaksFor(person)) return;
  if (apart) wait(person, apart, true);
  else person.ws.close(1011);
}

/**
 * `person` is done with their match, if they have one: they pressed Next or Leave, or their
 * connection closed. The other person is told, or, when the handshake wasn't over, waits on.
 */
function leaveMatch(person: Person, why: Why = 'left'): void {
  const match = person.match;
  if (!match) return;
  const rest = match.people[other(seatOf(match, person))];
  const started = match.step === 3;
  finish(match);
  if (started) send(rest, { type: 'ended', why });
  else void backToFront(rest);
}

/** The chat is over for both. */
function endMatch(match: Match, why: Why): void {
  if (match.over) return;
  finish(match);
  for (const p of Object.values(match.people)) send(p, { type: 'ended', why });
}

/** The handshake is over: from here on it can be reported. */
function startChat(match: Match): void {
  const who = ({ key, network }: Person) => ({ key, network });
  chats.set(match.id, {
    people: { a: who(match.people.a), b: who(match.people.b) },
    reportedBy: new Set(),
  });
  bumpIdle(match);
}

function bumpIdle(match: Match): void {
  clearTimeout(match.timer);
  match.timer = setTimeout(() => endMatch(match, 'idle'), rouletteLimits.idleMs);
  match.timer.unref();
}

/** Passes one frame to the other person, unread. */
function forward(person: Person, frame: Buffer): void {
  if (frame.length > MAX_FRAME) return person.ws.close(ROULETTE_CLOSE.tooBig);
  if (!frameLimiter.allow(person.key)) return person.ws.close(ROULETTE_CLOSE.tooMany);
  frameLimiter.hit(person.key);
  const match = person.match;
  // Nobody to pass it to: sent before a match, or on its way when the chat ended.
  if (!match) return;
  const from = seatOf(match, person);
  if (match.step < 3) {
    // The handshake goes a, b, a. Anything else isn't passed on, so nobody can answer for the other.
    if (from !== (match.step === 1 ? 'b' : 'a')) return;
    match.step += 1;
    if (match.step === 3) startChat(match);
  } else bumpIdle(match);

  const to = match.people[other(from)];
  if (to.ws.bufferedAmount + frame.length > rouletteLimits.maxUnsent) {
    // They stopped reading. Cutting them off frees what is waiting for them.
    endMatch(match, 'dropped');
    return to.ws.terminate();
  }
  to.ws.send(frame, { binary: true });
}

// ---- reports ----

/**
 * Reports the other person in a chat this one was in, and ends that chat if it's still on: they only
 * see that this person left. Who they are comes from the server's memory of the chat, never from the
 * message. A chat this person wasn't in and one that ended too long ago get the same answer.
 */
async function report(person: Person, message: Record<string, unknown>): Promise<void> {
  const parsed = parseReport(message);
  if (!parsed) return person.ws.close(ROULETTE_CLOSE.badMessage);
  const { matchId, reason, lines } = parsed;
  const chat = chats.get(matchId);
  const seat = chat && (['a', 'b'] as const).find((s) => chat.people[s].key === person.key);
  if (!chat || !seat) return send(person, { type: 'reported', matchId, ok: false });
  if (person.match?.id === matchId) leaveMatch(person);
  // Pressing it twice files one report.
  if (!chat.reportedBy.has(seat)) {
    chat.reportedBy.add(seat);
    try {
      const reporter = chat.people[seat];
      const reported = chat.people[other(seat)];
      const filed = await fileReport({ reporter, reported, reason, lines });
      log?.warn({ report: filed.id, reason, banned: filed.banned }, 'roulette report');
    } catch (err) {
      chat.reportedBy.delete(seat);
      throw err;
    }
  }
  send(person, { type: 'reported', matchId, ok: true });
}

// ---- messages from the browser ----

function onMessage(person: Person, data: RawData, isBinary: boolean): void {
  if (!speaksFor(person)) return person.ws.close(ROULETTE_CLOSE.auth);
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
  if (isBinary) return forward(person, bytes);

  if (!jsonLimiter.allow(person.key)) return person.ws.close(ROULETTE_CLOSE.tooMany);
  jsonLimiter.hit(person.key);
  let message: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object') throw new TypeError();
    message = parsed as Record<string, unknown>;
  } catch {
    return person.ws.close(ROULETTE_CLOSE.badMessage);
  }

  const failed = () => person.ws.close(1011);
  switch (message.type) {
    case 'join': {
      if (message.adult !== true) return person.ws.close(ROULETTE_CLOSE.badMessage);
      // Already in: a second press of Start.
      if (person.inside && (person.match || rouletteQueue.has(person.key))) return;
      const look = person.member ? null : guestLook(message);
      if (!person.member && !look) return person.ws.close(ROULETTE_CLOSE.badMessage);
      person.adult = true;
      return void enter(person, look).catch(failed);
    }
    case 'next':
      // Only after `join`, which is where they say they're 18 or over.
      if (!person.adult) return person.ws.close(ROULETTE_CLOSE.badMessage);
      if (rouletteQueue.has(person.key)) return; // already waiting: they keep their place
      leaveMatch(person);
      return void enter(person, person.look).catch(failed);
    case 'leave':
      leaveMatch(person);
      return stop(person);
    case 'report':
      return void report(person, message).catch(failed);
    default:
      return person.ws.close(ROULETTE_CLOSE.badMessage);
  }
}

/** A guest's avatar and colour, checked the way an account's are; null when they aren't valid. */
function guestLook(message: Record<string, unknown>): Look | null {
  const { avatar, color } = message;
  if (typeof color !== 'string' || !HEX_COLOR.test(color)) return null;
  try {
    return { avatar: parseAvatar(avatar), color };
  } catch {
    return null;
  }
}

// ---- connections ----

function onClose(person: Person): void {
  if (person.member) untrackSocket(person.member.sessionId, person.ws);
  leaveMatch(person);
  // A newer tab may have taken this key over: then the line is that tab's.
  if (people.get(person.key) !== person) return;
  stop(person);
  people.delete(person.key);
}

/** Upgrade handler for /roulette-live: this site only, a live session first, then a guest pass. */
export async function handleRouletteUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  if (!sameOrigin(req)) return deny(socket);
  const network = networkOf(clientAddress(req));
  const session = await sessionFromCookieHeader(req.headers.cookie);
  const guest = session ? null : await readGuest(guestTokenFrom(req.headers.cookie));
  if (!session && !guest) return deny(socket);

  wss.handleUpgrade(req, socket, head, (ws) => {
    const person: Person = {
      key: session ? `u:${session.userId}` : `g:${guest!.guestId}`,
      member: session && { userId: session.userId, sessionId: session.sessionId },
      passUntil: guest?.expiresAt ?? 0,
      network,
      ws,
      adult: false,
      inside: false,
      look: null,
      match: null,
      turn: 0,
      toldOnline: 0,
      alive: true,
    };
    ws.on('error', () => undefined); // 'close' follows
    // Nothing is read until the checks below are done.
    ws.pause();
    void admit(person, req).catch(() => turnAway(ws, 1011));
  });
}

/** Closes a connection that is still paused: it has to read again, or it never sees the reply. */
function turnAway(ws: WebSocket, code: number): void {
  ws.resume();
  ws.close(code);
}

async function admit(person: Person, req: IncomingMessage): Promise<void> {
  const { ws, member, key, network } = person;
  if (!config.roulette.enabled) {
    refuse(person, 'off');
    return turnAway(ws, 1000);
  }
  if (member) {
    // Tracked first, then checked again: a sign-out from here on closes this socket, and one that
    // came between the check above and now is seen here.
    trackSocket(member.sessionId, ws);
    const claims = await claimsFromCookieHeader(req.headers.cookie);
    if (!claims || !(await checkSession(claims))) {
      untrackSocket(member.sessionId, ws);
      return turnAway(ws, ROULETTE_CLOSE.auth);
    }
  } else {
    const here = [...people.values()].filter((p) => !p.member && p.network === network);
    if (here.length >= rouletteLimits.socketsPerNetwork && !people.has(key)) {
      refuse(person, 'full');
      return turnAway(ws, ROULETTE_CLOSE.tooMany);
    }
  }
  if (ws.readyState !== ws.OPEN) {
    if (member) untrackSocket(member.sessionId, ws);
    return;
  }
  // One tab at a time. The older one's chat ends as if they had left.
  const older = people.get(key);
  if (older) {
    onClose(older);
    older.ws.close(ROULETTE_CLOSE.replaced);
    setTimeout(() => older.ws.terminate(), 1000).unref();
  }
  people.set(key, person);
  ws.on('message', (data, isBinary) => onMessage(person, data, isBinary));
  ws.on('pong', () => (person.alive = true));
  ws.on('close', () => onClose(person));
  startClock();
  ws.resume();
}

let pings: ReturnType<typeof setInterval> | undefined;
let retries: ReturnType<typeof setInterval> | undefined;

/** Runs while anyone is connected: finds dead connections, and pairs people whose rest ran out. */
function startClock(): void {
  if (pings) return;
  pings = setInterval(() => {
    if (people.size === 0) return stopClock();
    for (const p of people.values()) {
      if (!p.alive) {
        p.ws.terminate();
        continue;
      }
      p.alive = false;
      p.ws.ping();
    }
  }, rouletteLimits.pingMs);
  retries = setInterval(() => {
    if (rouletteQueue.size > 1) pair();
  }, rouletteLimits.retryMs);
  pings.unref();
  retries.unref();
}

function stopClock(): void {
  clearInterval(pings);
  clearInterval(retries);
  clearTimeout(onlineTimer);
  pings = retries = onlineTimer = undefined;
}

/** The server is stopping: every wait and chat ends. */
export function closeRoulette(): void {
  stopClock();
  for (const person of [...people.values()]) {
    if (person.match) finish(person.match);
    if (person.member) untrackSocket(person.member.sessionId, person.ws);
    person.ws.close(1001);
  }
  people.clear();
  chats.clear();
  rouletteQueue.clear();
  for (const client of wss.clients) client.terminate();
}

/** Tests only. */
export function resetRoulette(): void {
  closeRoulette();
  frameLimiter.clear();
  turnLimiter.clear();
  jsonLimiter.clear();
}
