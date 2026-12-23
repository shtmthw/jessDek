import type { WebSocket } from 'ws';
import {
  parseCookies,
  readSession,
  SESSION_COOKIE,
  SESSION_IDLE_S,
  signSession,
  type SessionClaims,
} from '../auth.js';
import { prisma } from '../db.js';
import { retireSessionDevices } from './devices.js';
import { sweepReports } from './reports.js';

/**
 * Server-side sessions (HARDENING.md §1). The session cookie is a signed token naming a row here,
 * and a token is only good while that row is live, so a session can be ended from the server:
 *
 * - **Signing out** ends the session the request came with.
 * - **Removing a device** ends the session that registered it, so that browser is signed out for
 *   real instead of quietly registering a new key (a device lives exactly as long as its session).
 * - **30 days without use.** Every use pushes the end back (written at most once an hour).
 * - **A new sign-in** in a browser ends the session that browser had.
 *
 * Ending a session closes its live sockets (code 4403), so nothing it opened keeps working, and
 * its device's contacts hear the device is gone.
 */

export const SESSION_IDLE_MS = SESSION_IDLE_S * 1000;
/** How stale `lastSeenAt` may get before a request writes it (and re-issues the cookie). */
export const RENEW_AFTER_MS = 60 * 60 * 1000;
/** Live sessions per account; signing in beyond this ends the least recently used. */
export const MAX_SESSIONS = 50;
/** An ended session's row is kept this long, then deleted. */
const KEEP_ENDED_MS = 30 * 24 * 60 * 60 * 1000;
/** The close code a socket gets when its session ends. The browser then checks who it is. */
export const SESSION_ENDED_CLOSE = 4403;

export interface ActiveSession {
  userId: string;
  sessionId: string;
  /** Set when the session was just renewed: the fresh cookie to send back. */
  renewedToken?: string;
}

/** Starts a session for someone who just signed up or in. Returns its id and cookie token. */
export async function createSession(userId: string): Promise<{ sessionId: string; token: string }> {
  const now = Date.now();
  const session = await prisma.session.create({
    data: { userId, lastSeenAt: new Date(now), expiresAt: new Date(now + SESSION_IDLE_MS) },
  });
  const surplus = await prisma.session.findMany({
    where: { userId, revokedAt: null, expiresAt: { gt: new Date(now) } },
    orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    skip: MAX_SESSIONS,
    select: { id: true },
  });
  for (const s of surplus) await endSession(s.id);
  return { sessionId: session.id, token: await signSession(userId, session.id) };
}

/**
 * The live session a request's cookie names, or null: a forged or expired token, one from before
 * sessions existed, or one whose session has ended. A session last used over an hour ago is
 * renewed (another 30 days from now) and comes with a fresh cookie token.
 */
export async function sessionFromCookieHeader(
  header: string | undefined,
): Promise<ActiveSession | null> {
  const claims = await claimsFromCookieHeader(header);
  return claims ? checkSession(claims) : null;
}

/** What a request's cookie claims (signature and expiry checked), before the database says yes. */
export const claimsFromCookieHeader = (header: string | undefined) =>
  readSession(parseCookies(header)[SESSION_COOKIE]);

/** Whether the session a genuine token names is live, renewing it if it's due. */
export async function checkSession(claims: SessionClaims): Promise<ActiveSession | null> {
  const session = await prisma.session.findUnique({
    where: { id: claims.sessionId },
    select: { userId: true, lastSeenAt: true, expiresAt: true, revokedAt: true },
  });
  const now = Date.now();
  if (
    !session ||
    session.userId !== claims.userId ||
    session.revokedAt ||
    session.expiresAt.getTime() <= now
  )
    return null;
  const live = { userId: claims.userId, sessionId: claims.sessionId };
  if (now - session.lastSeenAt.getTime() < RENEW_AFTER_MS) return live;
  // Only if it's still live at this moment: a sign-out racing this request wins.
  const { count } = await prisma.session.updateMany({
    where: { id: claims.sessionId, revokedAt: null, expiresAt: { gt: new Date(now) } },
    data: { lastSeenAt: new Date(now), expiresAt: new Date(now + SESSION_IDLE_MS) },
  });
  if (count === 0) return null;
  return { ...live, renewedToken: await signSession(claims.userId, claims.sessionId) };
}

/**
 * Ends a session: its cookie stops working, its device is removed (its contacts are told), and its
 * live sockets are closed. Safe to call twice. Returns false if it had already ended.
 */
export async function endSession(sessionId: string): Promise<boolean> {
  const { count } = await prisma.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  await retireSessionDevices(sessionId);
  closeSessionSockets(sessionId);
  return count > 0;
}

/**
 * Ends every session that ran out (30 days unused) and deletes the rows of sessions that ended
 * long ago. Runs at startup and every few minutes (`startSessionSweeps`). Returns how many ended.
 */
export async function sweepSessions(now = new Date()): Promise<number> {
  const expired = await prisma.session.findMany({
    where: { revokedAt: null, expiresAt: { lte: now } },
    select: { id: true },
  });
  for (const s of expired) await endSession(s.id);
  const longAgo = new Date(now.getTime() - KEEP_ENDED_MS);
  await prisma.session.deleteMany({
    where: { OR: [{ revokedAt: { lt: longAgo } }, { expiresAt: { lt: longAgo } }] },
  });
  return expired.length;
}

let sweepTimer: ReturnType<typeof setInterval> | undefined;

/** The server's own schedule for `sweepSessions`, and for Roulette's old reports and bans. */
export function startSessionSweeps(onError: (err: unknown) => void): void {
  const run = () => {
    void sweepSessions().catch(onError);
    void sweepReports().catch(onError);
  };
  run();
  sweepTimer = setInterval(run, 10 * 60 * 1000);
  sweepTimer.unref();
}

export function stopSessionSweeps(): void {
  clearInterval(sweepTimer);
  sweepTimer = undefined;
}

// ---- live sockets per session (in memory, like presence: one server instance) ----

const socketsBySession = new Map<string, Set<WebSocket>>();

export function trackSocket(sessionId: string, socket: WebSocket): void {
  let set = socketsBySession.get(sessionId);
  if (!set) socketsBySession.set(sessionId, (set = new Set()));
  set.add(socket);
}

export function untrackSocket(sessionId: string, socket: WebSocket): void {
  const set = socketsBySession.get(sessionId);
  set?.delete(socket);
  if (set?.size === 0) socketsBySession.delete(sessionId);
}

/**
 * Whether `socket` still speaks for a live session. Checked on every operation over it, so a
 * client that ignores the close frame gets nothing done in the moment before it's cut off.
 */
export const socketIsLive = (sessionId: string, socket: WebSocket): boolean =>
  socketsBySession.get(sessionId)?.has(socket) ?? false;

function closeSessionSockets(sessionId: string): void {
  const set = socketsBySession.get(sessionId);
  if (!set) return;
  socketsBySession.delete(sessionId);
  for (const socket of set) {
    try {
      socket.close(SESSION_ENDED_CLOSE, 'Session ended');
    } catch {
      /* already closed */
    }
    // A client that never answers the close is cut off anyway.
    setTimeout(() => socket.terminate(), 1000).unref();
  }
}

/** Tests only. */
export function clearSessionSockets(): void {
  socketsBySession.clear();
}
