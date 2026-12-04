import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { hashPassword, readSession, signSession, verifyPassword } from '../src/auth.js';
import { config } from '../src/config.js';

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

  it('control: the right password verifies', async () => {
    expect(await verifyPassword(await hashPassword(password), password)).toBe(true);
  });

  it('fails: a wrong, truncated or differently-cased password', async () => {
    const stored = await hashPassword(password);
    for (const guess of [
      'correct horse battery stapl',
      'Correct horse battery staple',
      '',
      password + ' ',
    ]) {
      expect(await verifyPassword(stored, guess)).toBe(false);
    }
  });

  it('fails: finding the password, or a reusable value, in the stored hash', async () => {
    const one = await hashPassword(password);
    const two = await hashPassword(password);
    expect(one).toMatch(/^\$argon2id\$/);
    expect(one).not.toContain(password);
    expect(one).not.toBe(two); // salted: no precomputed table works, and equal passwords don't show
  });

  it('fails: a tampered stored hash accepting the password', async () => {
    const stored = await hashPassword(password);
    const bent = stored.slice(0, -4) + (stored.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    expect(await verifyPassword(bent, password)).toBe(false);
  });
});
