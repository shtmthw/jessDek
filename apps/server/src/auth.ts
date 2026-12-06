import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';
import { prisma } from './db.js';

export const SESSION_COOKIE = 'rt_session';
/**
 * A session ends after 30 days without use (HARDENING.md §1). Every use pushes that back, so a
 * browser in regular use stays signed in, and its device key, which lives exactly as long as the
 * session, doesn't have to be approved again by everyone it talks to.
 */
export const SESSION_IDLE_S = 60 * 60 * 24 * 30;

// HMAC-SHA-256 is symmetric, so quantum computers don't break it: with a random 256-bit secret
// (`openssl rand -hex 32`, or the one the Docker image makes) it keeps 128-bit security even
// against Grover's algorithm. config.ts checks the length only, not the randomness.
const secret = new TextEncoder().encode(config.jwtSecret);

/**
 * Passwords, in two layers. argon2id (memory-hard, salted) turns the password into a hash; then
 * AES-256-GCM encrypts that hash under the pepper, a key kept outside the database
 * (PASSWORD_PEPPER). A stolen database alone is then useless for cracking: each guess needs the
 * pepper first. Both layers are symmetric, so they stay strong against quantum computers (Grover
 * halves AES-256 to 128 bits). The account id is bound in as associated data, so a stored value
 * copied onto another account doesn't open there.
 *
 * Stored form: `$jessdek-pepper$v1$<key id>$<base64url(nonce ‖ ciphertext ‖ tag)>`. The key id is
 * 8 bytes of SHA-384 over the pepper, so a wrong pepper is noticed at startup
 * (`sealLegacyPasswordHashes`) instead of as everyone's "wrong password".
 */
const PEPPER_PREFIX = '$jessdek-pepper$v1$';
const pepperId = (key: Buffer) =>
  createHash('sha384').update('jessdek/v1/pepper-id\0').update(key).digest('hex').slice(0, 16);
const prefixFor = (key: Buffer) => `${PEPPER_PREFIX}${pepperId(key)}$`;
const currentPepper = prefixFor(config.passwordPepper);
/** Peppers being rotated out (PASSWORD_PEPPER_PREVIOUS): only ever used to re-seal, at startup. */
const previousPeppers = config.previousPeppers
  .filter((key) => !key.equals(config.passwordPepper))
  .map((key) => ({ key, prefix: prefixFor(key) }));
const passwordAad = (userId: string) => Buffer.from(`jessdek/v1/password\0${userId}`, 'utf8');

/** Layer 1: argon2id alone (seeds hash one password once, then seal it per account). */
export const argon2Hash = (password: string) => hash(password);

/** Layer 2: encrypts an argon2id hash under the pepper, bound to the account. */
export function sealPasswordHash(argon: string, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', config.passwordPepper, iv);
  cipher.setAAD(passwordAad(userId));
  const body = Buffer.concat([cipher.update(argon, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return currentPepper + Buffer.concat([iv, body]).toString('base64url');
}

/** The argon2id hash inside a sealed value, or null if it isn't one sealed for this account. */
function openPasswordHash(
  stored: string,
  userId: string,
  key = config.passwordPepper,
  prefix = currentPepper,
): string | null {
  if (!stored.startsWith(prefix)) return null;
  const raw = Buffer.from(stored.slice(prefix.length), 'base64url');
  if (raw.length < 12 + 16 + 1) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAAD(passwordAad(userId));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([
      decipher.update(raw.subarray(12, raw.length - 16)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/** Both layers: what goes in `User.passwordHash`. */
export const hashPassword = async (password: string, userId: string) =>
  sealPasswordHash(await argon2Hash(password), userId);

/**
 * Only sealed values verify: a bare argon2id hash planted in the database (by someone without the
 * pepper) is refused. Older bare hashes are sealed at startup (`sealLegacyPasswordHashes`).
 */
export async function verifyPassword(
  stored: string,
  password: string,
  userId: string,
): Promise<boolean> {
  const argon = openPasswordHash(stored, userId);
  if (!argon) return false;
  try {
    return await verify(argon, password);
  } catch {
    return false;
  }
}

// Verified against when the account does not exist, so response time doesn't reveal which
// identifiers are registered (the timing attack in test/attacks.test.ts).
let dummyHash: Promise<string> | undefined;
const dummy = () => (dummyHash ??= hashPassword('not-a-real-password', 'nobody'));
export async function burnPasswordCheck(password: string): Promise<void> {
  await verifyPassword(await dummy(), password, 'nobody');
}

/**
 * Makes the dummy hash at startup. Otherwise the first sign-in for a missing account would also
 * pay for hashing it, taking twice as long as any other, and so say the account doesn't exist.
 */
export const preparePasswordCheck = async (): Promise<void> => void (await dummy());

/**
 * Run at startup, before the server takes requests. Seals any bare argon2id hash (accounts from
 * before the pepper) and re-seals every hash sealed under a pepper listed in
 * PASSWORD_PEPPER_PREVIOUS with the current one (rotation). Neither needs a password: it's the
 * hash that gets encrypted. Then refuses to start if any account's hash was sealed under a pepper
 * it doesn't know: a wrong PASSWORD_PEPPER would otherwise lock everyone out with "incorrect
 * password". Returns how many hashes it sealed and re-sealed.
 */
export async function resealPasswordHashes(): Promise<{ sealed: number; resealed: number }> {
  const legacy = await prisma.user.findMany({
    where: { passwordHash: { startsWith: '$argon2' } },
    select: { id: true, passwordHash: true },
  });
  for (const u of legacy) {
    await prisma.user.updateMany({
      where: { id: u.id, passwordHash: u.passwordHash },
      data: { passwordHash: sealPasswordHash(u.passwordHash, u.id) },
    });
  }
  let resealed = 0;
  let unreadable = 0;
  for (const { key, prefix } of previousPeppers) {
    const old = await prisma.user.findMany({
      where: { passwordHash: { startsWith: prefix } },
      select: { id: true, passwordHash: true },
    });
    for (const u of old) {
      const argon = openPasswordHash(u.passwordHash, u.id, key, prefix);
      // Damaged, or copied from another account: it never verified anyway. Left as it is.
      if (!argon) {
        unreadable += 1;
        continue;
      }
      const { count } = await prisma.user.updateMany({
        where: { id: u.id, passwordHash: u.passwordHash },
        data: { passwordHash: sealPasswordHash(argon, u.id) },
      });
      resealed += count;
    }
  }
  if (unreadable > 0)
    console.warn(
      `[auth] ${unreadable} password hash(es) under a previous pepper can't be opened; those accounts can't sign in`,
    );
  const foreign = await prisma.user.count({
    where: {
      AND: [
        { passwordHash: { startsWith: PEPPER_PREFIX } },
        { NOT: { passwordHash: { startsWith: currentPepper } } },
        ...previousPeppers.map(({ prefix }) => ({ NOT: { passwordHash: { startsWith: prefix } } })),
      ],
    },
  });
  if (foreign > 0)
    throw new Error(
      `${foreign} account(s) have passwords sealed under a different PASSWORD_PEPPER. ` +
        'Start with the pepper they were sealed with (or list it in PASSWORD_PEPPER_PREVIOUS to rotate).',
    );
  return { sealed: legacy.length, resealed };
}

/** A session's id is a random UUID v4 (Prisma's uuid()). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * The cookie's token: who (`sub`) and which session (`sid`), signed. The signature alone doesn't
 * make it valid: the session must also still be live in the database (services/sessions.ts).
 */
export const signSession = (userId: string, sessionId: string) =>
  new SignJWT({ sid: sessionId })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_IDLE_S}s`)
    .sign(secret);

export interface SessionClaims {
  userId: string;
  sessionId: string;
}

/**
 * The user and session a genuine, unexpired token names; anything else behaves like "no token".
 * Tokens from before sessions existed (no `sid`) are refused.
 */
export async function readSession(token: string | undefined | null): Promise<SessionClaims | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    const userId = typeof payload.sub === 'string' ? payload.sub : '';
    const sessionId = typeof payload.sid === 'string' ? payload.sid : '';
    return userId && SESSION_ID.test(sessionId) ? { userId, sessionId } : null;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore malformed cookie */
    }
  }
  return out;
}
