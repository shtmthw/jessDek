import { createDecipheriv, randomBytes } from 'node:crypto';
import { verify as argon2Verify } from '@node-rs/argon2';
import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  argon2Hash,
  hashPassword,
  readSession,
  sealLegacyPasswordHashes,
  signSession,
  verifyPassword,
} from '../src/auth.js';
import { config } from '../src/config.js';
import { prisma } from '../src/db.js';

/**
 * Fail checks for the server's cryptography: each test plays an attacker, and the attack must
 * FAIL. A control shows the same path accepts the genuine article, so a rejection means the check
 * worked, not that the path is broken.
 */

const USER = 'user-under-attack';
const secret = new TextEncoder().encode(config.jwtSecret);
const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

describe('attack: forge or bend a session cookie', () => {
  it('control: a genuine session token is accepted', async () => {
    expect(await readSession(await signSession(USER))).toBe(USER);
  });

  it('fails: a token signed with any other secret', async () => {
    for (const guess of ['change-me-to-a-long-random-string', 'secret', config.jwtSecret + 'x']) {
      const forged = await new SignJWT({})
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(USER)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(guess));
      expect(await readSession(forged)).toBeNull();
    }
  });

  it('fails: an unsigned token ("alg": "none")', async () => {
    const forged = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: USER, iat: now(), exp: now() + 3600 })}.`;
    expect(await readSession(forged)).toBeNull();
  });

  it('fails: a genuine token with its user swapped', async () => {
    const [header, , signature] = (await signSession('someone-else')).split('.');
    const bent = `${header}.${b64({ sub: USER, iat: now(), exp: now() + 3600 })}.${signature}`;
    expect(await readSession(bent)).toBeNull();
  });

  it('fails: the right secret under another algorithm (algorithm confusion)', async () => {
    for (const alg of ['HS384', 'HS512']) {
      const forged = await new SignJWT({})
        .setProtectedHeader({ alg })
        .setSubject(USER)
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(secret);
      expect(await readSession(forged)).toBeNull();
    }
  });

  it('fails: replaying an expired token', async () => {
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER)
      .setIssuedAt(now() - 7200)
      .setExpirationTime(now() - 3600)
      .sign(secret);
    expect(await readSession(expired)).toBeNull();
  });

  it('fails: garbage, truncation and an empty subject', async () => {
    const genuine = await signSession(USER);
    for (const bad of [genuine.slice(0, -2), 'a.b.c', '', genuine + '.extra']) {
      expect(await readSession(bad)).toBeNull();
    }
    const noSubject = await new SignJWT({})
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
      await expect(sealLegacyPasswordHashes()).rejects.toThrow(/different PASSWORD_PEPPER/);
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
      expect(await sealLegacyPasswordHashes()).toBeGreaterThanOrEqual(1);
      const { passwordHash } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(passwordHash).toMatch(/^\$jessdek-pepper\$/);
      expect(await verifyPassword(passwordHash, password, user.id)).toBe(true);
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
