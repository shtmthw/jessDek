import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

// Treat empty strings (e.g. from `${VAR:-}` in compose) as "not set".
const blankToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.preprocess(blankToUndefined, z.coerce.number().int().min(1).max(65535).default(4000)),
  HOST: z.preprocess(blankToUndefined, z.string().default('0.0.0.0')),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  // The HMAC-SHA-256 key that signs session cookies. A token must also name a live server-side
  // session (HARDENING.md §1), so a leaked secret alone can't forge a cookie. Only the length is
  // checked (32 characters or more, below), not the randomness, so make it random:
  // `openssl rand -hex 32` gives 64 hex characters = 256 random bits, which keep 128-bit security
  // against Grover's algorithm. Given directly or in a file (JWT_SECRET_FILE); the Docker image
  // makes one in its own volume. Unset: a random secret per start, so everyone is signed out on
  // every restart.
  JWT_SECRET: z.preprocess(blankToUndefined, z.string().optional()),
  JWT_SECRET_FILE: z.preprocess(blankToUndefined, z.string().optional()),
  // The password pepper: an AES-256-GCM key that encrypts every stored argon2id hash. It lives
  // outside the database, so a leaked database alone can't be cracked. Exactly 32 random bytes as
  // 64 hex characters (`openssl rand -hex 32`), given directly or in a file (Docker secrets; the
  // image makes one in its own volume). Keep it safe and keep it: without it nobody can sign in.
  PASSWORD_PEPPER: z.preprocess(blankToUndefined, z.string().optional()),
  PASSWORD_PEPPER_FILE: z.preprocess(blankToUndefined, z.string().optional()),
  // Peppers being rotated out, comma-separated: at startup every hash sealed under one of them is
  // re-sealed under PASSWORD_PEPPER. Remove them once the server has started once.
  PASSWORD_PEPPER_PREVIOUS: z.preprocess(blankToUndefined, z.string().optional()),
  // Which hops may tell us the client's address in X-Forwarded-For (Fastify's trustProxy). By
  // default only private and loopback addresses, i.e. a reverse proxy on the same machine or
  // network. Trusting everyone ("true") lets any client pick its own address and so dodge every
  // per-address limit (sign-in attempts above all). "false", a hop count, or addresses and CIDRs.
  TRUST_PROXY: z.preprocess(blankToUndefined, z.string().default('loopback,linklocal,uniquelocal')),
  // New accounts per address per hour. Each sign-up runs argon2id, which is slow on purpose.
  SIGNUPS_PER_HOUR: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(100_000).default(20),
  ),
  // Roulette: live, end-to-end encrypted chats between two strangers, guests included. Off unless
  // asked for, because someone has to read the reports. Also the off switch.
  ROULETTE_ENABLED: z.preprocess(blankToUndefined, z.enum(['true', 'false']).default('false')),
  // New guest passes (Roulette without an account) per address per hour.
  GUESTS_PER_HOUR: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(100_000).default(60),
  ),
  // People in Roulette at once; more are told it's full.
  ROULETTE_MAX: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(2).max(100_000).default(500),
  ),
  WEB_DIST: z.preprocess(
    blankToUndefined,
    z.string().default(fileURLToPath(new URL('../../web/dist', import.meta.url))),
  ),
  // Set to "true" when the app is served over HTTPS so the session cookie is marked Secure.
  COOKIE_SECURE: z.preprocess(blankToUndefined, z.enum(['true', 'false']).default('false')),
  // Photos and videos travel device to device; the server only stores metadata and passes signals.
  MEDIA_ENABLED: z.preprocess(blankToUndefined, z.enum(['true', 'false']).default('true')),
  MEDIA_RELAY: z.preprocess(blankToUndefined, z.enum(['true', 'false']).default('true')),
  MEDIA_MAX_IMAGE_MB: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(100).default(20),
  ),
  MEDIA_MAX_VIDEO_MB: z.preprocess(
    blankToUndefined,
    z.coerce.number().int().min(1).max(1024).default(100),
  ),
  // JSON array of RTCIceServer. Blank → public STUN. "[]" → host candidates only (LAN / tests).
  ICE_SERVERS: z.preprocess(
    blankToUndefined,
    z.string().default('[{"urls":"stun:stun.l.google.com:19302"}]'),
  ),
});

const iceServersSchema = z.array(
  z.object({
    urls: z.union([z.string(), z.array(z.string()).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  }),
);

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
  console.error(`Invalid configuration:\n${lines.join('\n')}`);
  process.exit(1);
}

const env = parsed.data;

let iceServers: { urls: string[]; username?: string; credential?: string }[] = [];
try {
  const list = iceServersSchema.parse(JSON.parse(env.ICE_SERVERS));
  iceServers = list.map((s) => ({ ...s, urls: Array.isArray(s.urls) ? s.urls : [s.urls] }));
} catch {
  console.error(
    'Invalid configuration:\n  - ICE_SERVERS: must be a JSON array of {urls, username?, credential?}',
  );
  process.exit(1);
}
let pepperHex = env.PASSWORD_PEPPER;
if (!pepperHex && env.PASSWORD_PEPPER_FILE) {
  try {
    pepperHex = readFileSync(env.PASSWORD_PEPPER_FILE, 'utf8').trim();
  } catch {
    console.error(
      `Invalid configuration:\n  - PASSWORD_PEPPER_FILE: can't read ${env.PASSWORD_PEPPER_FILE}`,
    );
    process.exit(1);
  }
}
if (!pepperHex || !/^[0-9a-fA-F]{64}$/.test(pepperHex)) {
  console.error(
    `Invalid configuration:\n  - PASSWORD_PEPPER: ${pepperHex ? 'must be 64 hex characters (32 random bytes)' : 'is required'}. Make one with: openssl rand -hex 32`,
  );
  process.exit(1);
}

const HEX_KEY = /^[0-9a-fA-F]{64}$/;
const previousPeppers = (env.PASSWORD_PEPPER_PREVIOUS ?? '').split(/[\s,]+/).filter(Boolean);
if (previousPeppers.some((p) => !HEX_KEY.test(p))) {
  console.error(
    'Invalid configuration:\n  - PASSWORD_PEPPER_PREVIOUS: each pepper must be 64 hex characters, separated by commas',
  );
  process.exit(1);
}

/** Fastify's trustProxy from TRUST_PROXY: true/false, a hop count, or a list of addresses. */
function parseTrustProxy(
  raw: string,
): boolean | string[] | ((address: string, hop: number) => boolean) {
  const value = raw.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    return (_address, hop) => hop < hops;
  }
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Values that ship in the repo as examples. Anyone can read them, so they are never a secret. */
const REFUSED_JWT_SECRETS = ['change-me-to-a-long-random-string'];

// JWT_SECRET wins over JWT_SECRET_FILE, like the pepper. Either way the value must be long enough.
let jwtSecret = env.JWT_SECRET;
if (jwtSecret === undefined && env.JWT_SECRET_FILE) {
  try {
    jwtSecret = readFileSync(env.JWT_SECRET_FILE, 'utf8').trim();
  } catch {
    console.error(`Invalid configuration:\n  - JWT_SECRET_FILE: can't read ${env.JWT_SECRET_FILE}`);
    process.exit(1);
  }
}
if (jwtSecret === undefined) {
  if (env.NODE_ENV === 'production') {
    console.warn(
      '[config] JWT_SECRET is not set. Using a random secret: everyone is signed out on every restart. The Docker image keeps one in /app/secrets; otherwise set JWT_SECRET or JWT_SECRET_FILE (openssl rand -hex 32).',
    );
  }
  jwtSecret = randomBytes(32).toString('hex');
} else if (jwtSecret.length < 32) {
  console.error(
    'Invalid configuration:\n  - JWT_SECRET must be at least 32 characters (make one with: openssl rand -hex 32)',
  );
  process.exit(1);
} else if (REFUSED_JWT_SECRETS.includes(jwtSecret)) {
  console.error(
    'Invalid configuration:\n  - JWT_SECRET: still the example value from .env.example. Make one with: openssl rand -hex 32',
  );
  process.exit(1);
}

export const config = {
  nodeEnv: env.NODE_ENV,
  isProd: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  host: env.HOST,
  databaseUrl: env.DATABASE_URL,
  jwtSecret,
  passwordPepper: Buffer.from(pepperHex, 'hex'),
  previousPeppers: previousPeppers.map((p) => Buffer.from(p, 'hex')),
  trustProxy: parseTrustProxy(env.TRUST_PROXY),
  signupsPerHour: env.SIGNUPS_PER_HOUR,
  roulette: {
    enabled: env.ROULETTE_ENABLED === 'true',
    guestsPerHour: env.GUESTS_PER_HOUR,
    max: env.ROULETTE_MAX,
  },
  webDist: env.WEB_DIST,
  cookieSecure: env.COOKIE_SECURE === 'true',
  media: {
    enabled: env.MEDIA_ENABLED === 'true',
    relay: env.MEDIA_RELAY === 'true',
    maxAttachments: 10,
    maxImageBytes: env.MEDIA_MAX_IMAGE_MB * 1024 * 1024,
    maxVideoBytes: env.MEDIA_MAX_VIDEO_MB * 1024 * 1024,
    maxPosterBytes: 512 * 1024,
    iceServers,
  },
};
