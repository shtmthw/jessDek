import { fail } from './errors.js';

/** Mutated by resolvers; the HTTP layer turns it into Set-Cookie headers. */
export interface SessionChange {
  /** string = set this token, null = clear the cookie, undefined = leave as is. */
  token?: string | null;
  /** The same for the Roulette guest pass (services/guests.ts). */
  guest?: string | null;
}

export interface Context {
  userId: string | null;
  /** The live session the request came with (services/sessions.ts); set whenever userId is. */
  sessionId: string | null;
  ip: string;
  /**
   * The request's Roulette guest pass, unchecked. It makes nobody signed in: only the `guestPass`
   * mutation looks at it here (to keep a valid one), and `userId` stays null.
   */
  guestToken: string | null;
  session: SessionChange;
  /** The browser tab's peer id, only on a graphql-ws connection that sent a valid one. */
  peerId: string | null;
  /** That tab's registered device (its signing key), only if it sent a valid, active one. */
  deviceId: string | null;
}

export function requireUser(ctx: Context): string {
  if (!ctx.userId) throw fail('UNAUTHENTICATED', 'Please sign in to continue');
  return ctx.userId;
}

/** The signed-in user and the session the request came with. */
export function requireSession(ctx: Context): { userId: string; sessionId: string } {
  const userId = requireUser(ctx);
  if (!ctx.sessionId) throw fail('UNAUTHENTICATED', 'Please sign in to continue');
  return { userId, sessionId: ctx.sessionId };
}

export function requirePeer(ctx: Context): string {
  if (!ctx.peerId)
    throw fail(
      'BAD_USER_INPUT',
      'Photos and videos need a live connection. Reconnect and try again.',
    );
  return ctx.peerId;
}

/**
 * Photos and videos move only between devices with a registered key: their handshakes are signed
 * (CNSA_PLAN.md phase C1), so a tab without one couldn't complete any.
 */
export function requireDevice(ctx: Context): { peerId: string; deviceId: string } {
  const peerId = requirePeer(ctx);
  if (!ctx.deviceId)
    throw fail(
      'BAD_USER_INPUT',
      'This device isn’t set up for photos and videos yet. Reload the page and try again.',
    );
  return { peerId, deviceId: ctx.deviceId };
}
