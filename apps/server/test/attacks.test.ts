import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { verify as argon2Verify } from '@node-rs/argon2';
import { SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  argon2Hash,
  hashPassword,
  preparePasswordCheck,
  readSession,
  resealPasswordHashes,
  signSession,
  verifyPassword,
} from '../src/auth.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';
import { signIn, signUp } from '../src/services/users.js';

/**
 * Fail checks for the server's cryptography: each test plays an attacker, and the attack must
 * FAIL. A control shows the same path accepts the genuine article, so a rejection means the check
 * worked, not that the path is broken.
 */

const USER = 'user-under-attack';
const SID = '0f8c1d2e-3b4a-4c5d-8e6f-708192a3b4c5';
const secret = new TextEncoder().encode(config.jwtSecret);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

describe('attack: forge or bend a session cookie', () => {
  it('control: a genuine session token is accepted', async () => {
    expect(await readSession(await signSession(USER, SID))).toEqual({
      userId: USER,
      sessionId: SID,
    });
  });

  it('fails: a genuine token from before sessions (no session id), or one naming a malformed id', async () => {
    for (const claims of [
      {},
      { sid: '' },
      { sid: 'not-a-uuid' },
      { sid: SID.toUpperCase() },
      { sid: 7 },
    ]) {
      const old = await new SignJWT(claims)
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(USER)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(secret);
      expect(await readSession(old)).toBeNull();
    }
  });

  it('fails: a token signed with any other secret', async () => {
    for (const guess of ['change-me-to-a-long-random-string', 'secret', config.jwtSecret + 'x']) {
      const forged = await new SignJWT({ sid: SID })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(USER)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(guess));
      expect(await readSession(forged)).toBeNull();
    }
  });

  it('fails: an unsigned token ("alg": "none")', async () => {
    const forged = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: USER, sid: SID, iat: now(), exp: now() + 3600 })}.`;
    expect(await readSession(forged)).toBeNull();
  });

  it('fails: a genuine token with its user swapped', async () => {
    const [header, , signature] = (await signSession('someone-else', SID)).split('.');
    const bent = `${header}.${b64({ sub: USER, sid: SID, iat: now(), exp: now() + 3600 })}.${signature}`;
    expect(await readSession(bent)).toBeNull();
  });

  it('fails: the right secret under another algorithm (algorithm confusion)', async () => {
    for (const alg of ['HS384', 'HS512']) {
      const forged = await new SignJWT({ sid: SID })
        .setProtectedHeader({ alg })
        .setSubject(USER)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(secret);
      expect(await readSession(forged)).toBeNull();
    }
  });

  it('fails: replaying an expired token', async () => {
    const expired = await new SignJWT({ sid: SID })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER)
      .setIssuedAt(now() - 7200)
      .setExpirationTime(now() - 3600)
      .sign(secret);
    expect(await readSession(expired)).toBeNull();
  });

  it('fails: garbage, truncation and an empty subject', async () => {
    const genuine = await signSession(USER, SID);
    for (const bad of [genuine.slice(0, -2), 'a.b.c', '', genuine + '.extra']) {
      expect(await readSession(bad)).toBeNull();
    }
    const noSubject = await new SignJWT({ sid: SID })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('')
      .setExpirationTime('1h')
      .sign(secret);
    expect(await readSession(noSubject)).toBeNull();
  });
});

describe('attack: get at a password through its stored hash', () => {
  const password = 'correct horse battery staple';
  const ID = 'account-under-attack';

  it('control: the right password verifies', async () => {
    expect(await verifyPassword(await hashPassword(password, ID), password, ID)).toBe(true);
  });

  it('fails: a wrong, truncated or differently-cased password', async () => {
    const stored = await hashPassword(password, ID);
    for (const guess of [
      'correct horse battery stapl',
      'Correct horse battery staple',
      '',
      password + ' ',
    ]) {
      expect(await verifyPassword(stored, guess, ID)).toBe(false);
    }
  });

  it('fails: finding the password, the argon2id hash or a reusable value in what is stored', async () => {
    const one = await hashPassword(password, ID);
    const two = await hashPassword(password, ID);
    expect(one).toMatch(/^\$jessdek-pepper\$v1\$[0-9a-f]{16}\$[A-Za-z0-9_-]+$/);
    expect(one).not.toContain(password);
    expect(one).not.toContain('argon2'); // the hash itself is encrypted
    expect(one).not.toBe(two); // salted and freshly sealed: equal passwords don't show
  });

  it('fails: cracking a stolen database without the pepper', async () => {
    const stored = await hashPassword(password, ID);
    const raw = Buffer.from(stored.split('$').at(-1)!, 'base64url');
    // Control: with the real pepper, the attacker's own decryption gets the argon2id hash.
    const open = (key: Buffer) => {
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      d.setAAD(Buffer.from(`jessdek/v1/password\0${ID}`));
      d.setAuthTag(raw.subarray(raw.length - 16));
      return Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString();
    };
    expect(open(config.passwordPepper)).toMatch(/^\$argon2id\$/);
    // Without it: no other key opens it, so there's no hash to run guesses against…
    for (const guess of [
      Buffer.alloc(32),
      randomBytes(32),
      Buffer.from('7e57'.repeat(16), 'hex').reverse(),
    ])
      expect(() => open(guess)).toThrow();
    // …and the stored value isn't something argon2 can check a guess against either.
    await expect(argon2Verify(stored, password)).rejects.toThrow();
  });

  it('fails: copying a sealed hash onto another account', async () => {
    const mine = await hashPassword('attacker-password', 'attacker-account');
    expect(await verifyPassword(mine, 'attacker-password', 'attacker-account')).toBe(true);
    expect(await verifyPassword(mine, 'attacker-password', ID)).toBe(false);
  });

  it('fails: planting a bare argon2id hash (made without the pepper)', async () => {
    const bare = await argon2Hash(password);
    expect(await verifyPassword(bare, password, ID)).toBe(false);
  });

  it('fails: a tampered stored value accepting the password', async () => {
    const stored = await hashPassword(password, ID);
    for (const at of [stored.length - 2, stored.lastIndexOf('$') + 3, 20]) {
      const c = stored[at] === 'A' ? 'B' : 'A';
      const bent = stored.slice(0, at) + c + stored.slice(at + 1);
      expect(await verifyPassword(bent, password, ID)).toBe(false);
    }
  });

  it('fails: a value sealed under another pepper, and the server refuses to start with it', async () => {
    const stored = await hashPassword(password, ID);
    const otherKey = stored.replace(/^(\$jessdek-pepper\$v1\$)[0-9a-f]{16}/, '$10000000000000000');
    expect(await verifyPassword(otherKey, password, ID)).toBe(false);

    const user = await prisma.user.create({
      data: {
        username: `pepper_${Date.now() % 1e9}`,
        email: `pepper_${Date.now()}@example.com`,
        displayName: 'Pepper',
        passwordHash: otherKey,
      },
    });
    try {
      await expect(resealPasswordHashes()).rejects.toThrow(/different PASSWORD_PEPPER/);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('control: an account from before the pepper is sealed at startup and still signs in', async () => {
    const user = await prisma.user.create({
      data: {
        username: `legacy_${Date.now() % 1e9}`,
        email: `legacy_${Date.now()}@example.com`,
        displayName: 'Legacy',
        passwordHash: await argon2Hash(password),
      },
    });
    try {
      expect((await resealPasswordHashes()).sealed).toBeGreaterThanOrEqual(1);
      const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(passwordHash).toMatch(/^\$jessdek-pepper\$/);
      expect(await verifyPassword(passwordHash, password, user.id)).toBe(true);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});

describe('rotating the pepper (PASSWORD_PEPPER_PREVIOUS)', () => {
  const password = 'correct horse battery staple';
  const OLD = Buffer.from('aced'.repeat(16), 'hex'); // the test config's previous pepper

  /** A hash sealed the way the server sealed it under the old pepper. */
  async function sealedUnderOld(userId: string, argon?: string) {
    const id = createHash('sha384')
      .update('jessdek/v1/pepper-id\0')
      .update(OLD)
      .digest('hex')
      .slice(0, 16);
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', OLD, iv);
    c.setAAD(Buffer.from(`jessdek/v1/password\0${userId}`));
    const body = Buffer.concat([
      c.update(argon ?? (await argon2Hash(password)), 'utf8'),
      c.final(),
      c.getAuthTag(),
    ]);
    return `$jessdek-pepper$v1$${id}$${Buffer.concat([iv, body]).toString('base64url')}`;
  }

  async function account(passwordHash: (id: string) => Promise<string> | string) {
    const n = `${Date.now() % 1e9}${Math.floor(Math.random() * 1e4)}`;
    const user = await prisma.user.create({
      data: {
        username: `rot_${n}`,
        email: `rot_${n}@example.com`,
        displayName: 'R',
        passwordHash: '!',
      },
    });
    return prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await passwordHash(user.id) },
    });
  }

  it('fails: signing in with a hash still under the old pepper (only the current one opens)', async () => {
    const user = await account((id) => sealedUnderOld(id));
    try {
      expect(await verifyPassword(user.passwordHash, password, user.id)).toBe(false);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('control: at startup it moves to the current pepper, and then signs in', async () => {
    const user = await account((id) => sealedUnderOld(id));
    try {
      expect((await resealPasswordHashes()).resealed).toBeGreaterThanOrEqual(1);
      const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(passwordHash).not.toBe(user.passwordHash);
      expect(await verifyPassword(passwordHash, password, user.id)).toBe(true);
      // Nothing is left under the old pepper, so it can be thrown away.
      expect(passwordHash.split('$')[3]).not.toBe(user.passwordHash.split('$')[3]);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });

  it('fails: a damaged value under the old pepper (left as it is; the server still starts)', async () => {
    const user = await account(async (id) => {
      const good = await sealedUnderOld(id);
      return good.slice(0, -3) + (good.at(-3) === 'A' ? 'B' : 'A') + good.slice(-2);
    });
    const copied = await account(async () => sealedUnderOld('someone-else')); // another account's
    try {
      await expect(resealPasswordHashes()).resolves.toBeDefined();
      for (const u of [user, copied]) {
        const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
        expect(passwordHash).toBe(u.passwordHash);
        expect(await verifyPassword(passwordHash, password, u.id)).toBe(false);
      }
    } finally {
      await prisma.user.deleteMany({ where: { id: { in: [user.id, copied.id] } } });
    }
  });
});

/**
 * Timing. An attacker who learns nothing from the answer can still time it. Sign-in says
 * "Incorrect username/email or password" either way (api.test.ts), but if it skipped argon2id for an
 * account that doesn't exist, it would answer in about a millisecond instead of tens, and so tell
 * which usernames and emails are registered. Runs are interleaved and their medians compared, so one
 * slow moment on a busy machine can't decide the result. (The ciphers and signatures themselves
 * can't be timed meaningfully from JavaScript; CRYPTO.md says why.)
 */
describe('attack: tell which accounts exist from how long sign-in takes', () => {
  const password = 'test-password-1';
  const username = `timing_${Date.now() % 1e9}`;
  let ip = 0;
  const nextIp = () => `10.77.${(++ip >> 8) & 255}.${ip & 255}`; // stays under the sign-in limits
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  async function time(identifier: string, guess: string) {
    const start = performance.now();
    await signIn({ identifier, password: guess }, nextIp()).catch(() => undefined);
    return performance.now() - start;
  }

  /** Median milliseconds for each kind of attempt, nine of each, taken in turn. */
  let ms: { wrongPassword: number; noAccount: number; noCheck: number };
  beforeAll(async () => {
    await signUp({ username, email: `${username}@test.dev`, password }, '10.77.255.254');
    await preparePasswordCheck(); // as the server does at startup
    const runs = {
      wrongPassword: [] as number[],
      noAccount: [] as number[],
      noCheck: [] as number[],
    };
    for (let i = 0; i < 9; i++) {
      runs.wrongPassword.push(await time(username, 'wrong-password'));
      runs.noAccount.push(await time(`nobody_${i}_${Date.now() % 1e6}`, 'wrong-password'));
      runs.noCheck.push(await time(username, '')); // refused before any lookup or password check
    }
    ms = {
      wrongPassword: median(runs.wrongPassword),
      noAccount: median(runs.noAccount),
      noCheck: median(runs.noCheck),
    };
  });
  afterAll(() => prisma.user.deleteMany({ where: { username } }));

  it('control: the stopwatch tells an attempt that skips the password check from one that runs it', () => {
    expect(ms.noCheck).toBeLessThan(ms.wrongPassword / 4);
  });

  it('fails: an account that doesn’t exist answers as slowly as a wrong password', () => {
    const ratio = ms.noAccount / ms.wrongPassword;
    expect(ratio, JSON.stringify(ms)).toBeGreaterThan(0.5);
    expect(ratio, JSON.stringify(ms)).toBeLessThan(2);
  });
});
