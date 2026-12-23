import { randomInt, randomUUID } from 'node:crypto';
import { jwtVerify, SignJWT } from 'jose';
import { networkOf } from '../address.js';
import { parseCookies } from '../auth.js';
import { config } from '../config.js';
import { fail } from '../errors.js';
import { RateLimiter } from '../rateLimit.js';

/**
 * Roulette guests (CRYPTO.md §5). A guest is a signed cookie and nothing else: no row in the
 * database, no session, no account. The GraphQL API never takes one for a signed-in user, so a guest
 * reaches exactly what a signed-out visitor does, plus the Roulette socket.
 */

export const GUEST_COOKIE = 'rt_guest';
export const GUEST_LIFE_S = 60 * 60 * 24;
/**
 * Passes are signed with the session cookie's secret, so what they say has to keep the two apart: a
 * pass names this audience and has no `sub` or `sid`, which `readSession` needs, and a session token
 * has no audience, which `readGuest` needs.
 */
const AUDIENCE = 'jessdek-guest';
const secret = new TextEncoder().encode(config.jwtSecret);
const GUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface Guest {
  guestId: string;
  /** When the pass runs out (ms). */
  expiresAt: number;
}

/** A new guest's pass. `now` is for tests. */
export const signGuest = (guestId: string = randomUUID(), now = Date.now()): Promise<string> => {
  const seconds = Math.floor(now / 1000);
  return new SignJWT({ gid: guestId })
    .setProtectedHeader({ alg: 'HS256' })
    .setAudience(AUDIENCE)
    .setIssuedAt(seconds)
    .setExpirationTime(seconds + GUEST_LIFE_S)
    .sign(secret);
};

/** The guest a genuine, unexpired pass names; anything else is "no pass". */
export async function readGuest(token: string | undefined | null): Promise<Guest | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ['HS256'],
      audience: AUDIENCE,
      requiredClaims: ['exp'],
    });
    const guestId = typeof payload.gid === 'string' ? payload.gid : '';
    return GUEST_ID.test(guestId) ? { guestId, expiresAt: payload.exp! * 1000 } : null;
  } catch {
    return null;
  }
}

export const guestTokenFrom = (cookieHeader: string | undefined): string | null =>
  parseCookies(cookieHeader)[GUEST_COOKIE] ?? null;

/** New passes per network per hour (GUESTS_PER_HOUR). */
export const guestLimiter = new RateLimiter(config.roulette.guestsPerHour, 60 * 60 * 1000);

/** A pass to set, or null when the one the browser has is still good: a guest stays one guest. */
export async function newGuestPass(current: string | null, ip: string): Promise<string | null> {
  if (await readGuest(current)) return null;
  const network = networkOf(ip);
  if (!guestLimiter.allow(network))
    throw fail('RATE_LIMITED', 'Too many new guests from here. Try again later.');
  guestLimiter.hit(network);
  return signGuest();
}

// ---- names ----

const ADJECTIVES = [
  'Sunny',
  'Brave',
  'Cosmic',
  'Fuzzy',
  'Gentle',
  'Jolly',
  'Lucky',
  'Mellow',
  'Nimble',
  'Quiet',
  'Rapid',
  'Silly',
  'Snowy',
  'Witty',
  'Zesty',
  'Breezy',
  'Dreamy',
  'Golden',
  'Happy',
  'Misty',
  'Plucky',
  'Rustic',
  'Sleepy',
  'Spicy',
  'Swift',
  'Tiny',
  'Velvet',
  'Wild',
  'Cozy',
  'Bold',
] as const;
const ANIMALS = [
  'Otter',
  'Panda',
  'Fox',
  'Koala',
  'Lynx',
  'Heron',
  'Badger',
  'Moose',
  'Gecko',
  'Raven',
  'Walrus',
  'Falcon',
  'Beaver',
  'Kitten',
  'Puffin',
  'Lemur',
  'Bison',
  'Yak',
  'Newt',
  'Owl',
  'Tiger',
  'Whale',
  'Crane',
  'Hare',
  'Mole',
  'Seal',
  'Wombat',
  'Robin',
  'Llama',
  'Squid',
] as const;

const pick = <T>(list: readonly T[]): T => list[randomInt(list.length)]!;

/**
 * Two random names for one match, such as "Sunny Otter", never the same animal. They come from
 * nothing about the person, because `searchUsers` finds people by their real display name.
 */
export function randomNames(): [string, string] {
  const first = pick(ANIMALS);
  const second = pick(ANIMALS.filter((a) => a !== first));
  return [`${pick(ADJECTIVES)} ${first}`, `${pick(ADJECTIVES)} ${second}`];
}
