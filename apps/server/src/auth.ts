import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';
import { prisma } from './db.js';

export const SESSION_COOKIE = 'rt_session';
export const SESSION_MAX_AGE_S = 60 * 60 * 24 * 7;

// HMAC-SHA-256 is symmetric, so quantum computers don't break it: with JWT_SECRET's 256-bit
// minimum it keeps 128-bit security even against Grover's algorithm (see config.ts).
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
const currentPepper = `${PEPPER_PREFIX}${pepperId(config.passwordPepper)}$`;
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
function openPasswordHash(stored: string, userId: string): string | null {
  if (!stored.startsWith(currentPepper)) return null;
  const raw = Buffer.from(stored.slice(currentPepper.length), 'base64url');
  if (raw.length < 12 + 16 + 1) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', config.passwordPepper, raw.subarray(0, 12));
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
// identifiers are registered.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword('not-a-real-password', 'nobody');
  await verifyPassword(await dummyHash, password, 'nobody');
}

/**
 * Run at startup. Seals any bare argon2id hash (accounts from before the pepper), which needs no
 * password because it's the hash that gets encrypted. Then refuses to start if any account's hash
 * was sealed under a different pepper: a wrong PASSWORD_PEPPER would otherwise lock everyone out
 * with "incorrect password". Returns how many hashes it sealed.
 */
export async function sealLegacyPasswordHashes(): Promise<number> {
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
  const foreign = await prisma.user.count({
    where: {
      AND: [
        { passwordHash: { startsWith: PEPPER_PREFIX } },
        { NOT: { passwordHash: { startsWith: currentPepper } } },
      ],
    },
  });
  if (foreign > 0)
    throw new Error(
      `${foreign} account(s) have passwords sealed under a different PASSWORD_PEPPER. ` +
        'Start with the pepper they were sealed with.',
    );
  return legacy.length;
}

export const signSession = (userId: string) =>
  new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_MAX_AGE_S}s`)
    .sign(secret);

/** Returns the user id for a valid, unexpired token; anything else behaves like "no token". */
export async function readSession(token: string | undefined | null): Promise<string | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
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

/**
 * The signed-in user for a request, or null. A validly signed token whose user no longer exists
 * (for example after the database was reset) counts as signed out, so clients fall back to the
 * sign-in screen instead of half-working with a ghost session.
 */
export async function sessionFromCookieHeader(header: string | undefined): Promise<string | null> {
  const userId = await readSession(parseCookies(header)[SESSION_COOKIE]);
  if (!userId) return null;
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  return user ? userId : null;
}
