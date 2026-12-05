# HARDENING.md: sessions, abuse limits and trust marks

> **Status (2026-12-05):** built and tested. Follows the known limits in [CRYPTO.md](CRYPTO.md) §4
> left by CNSA_PLAN.md phases C1 and C2, plus a review of the server for abuse. Paths are relative
> to the repo root. The section numbers are cited from code comments.

## 1. Server-side sessions

**Why.** The session cookie was a signed token and nothing else, so signing out only cleared it in
that browser: a copy stayed valid for 7 days. Removing a device in Settings didn't sign its browser
out either; it just made a new key, and its contacts had to approve it again.

**What.** A `Session` row per sign-in (`apps/server/prisma/schema.prisma`, migration
`20261205120000_sessions`; `apps/server/src/services/sessions.ts`).

- The cookie's token carries `sub` (user) and `sid` (session, a random UUID v4). A token is only good
  while its session is live: not revoked, not expired, same user. A leaked `JWT_SECRET` alone is not
  enough to forge a cookie; it must also name a live session.
- **Ends when:** signing out; the browser's device is removed (from any session of the account); a
  new sign-in in the same browser; 30 days without use. Every use pushes the end back (written at
  most once an hour, with a fresh cookie). At most 50 live sessions per account; signing in beyond
  that ends the least recently used.
- **Ending one** revokes it, removes its device (contacts get `DeviceRemoved`), and closes its live
  WebSockets with 4403. Operations on a socket also check its session is still live, so a client
  that ignores the close gets nothing done, and it is cut off after a second.
- **Devices** are bound to the session that registered them and live exactly as long. One device per
  session (a browser that lost its key retires the old one). A live connection can only name its
  own session's device. Device lists count only devices whose session is live.
- **Sweeps** (`startSessionSweeps`, every 10 minutes): run-out sessions are ended properly; rows of
  sessions ended more than 30 days ago are deleted.
- **The browser** (`apps/web/src/lib/apollo.ts`, `sessionEndedCheck`): when the socket closes with
  4401/4403 and the server confirms the session is gone, the page wipes its device key, photos and
  videos as a sign-out does, rather than only showing the sign-in screen.
- **Upgrade:** cookies from before carry no session and stop working, so everyone signs in once
  more. Devices registered before are removed by the migration.

## 2. Addresses and rate limits

- **`TRUST_PROXY`** (`apps/server/src/config.ts`). The server trusted `X-Forwarded-For` from anyone
  (`trustProxy: true`), so any client could claim a new address per request and dodge every
  per-address limit. Now only loopback and private hops are believed by default.
- **Sign-in** (`services/users.ts`): failures per account per address (10 / 15 min, as before), per
  address across accounts (30 / 15 min), per account across addresses (100 / hour). The last can
  lock an account out for up to an hour; that is the price of slowing down guessing from many
  machines.
- **Sign-up:** `SIGNUPS_PER_HOUR` per address (default 20). Each runs argon2id.
- **Pepper rotation:** `PASSWORD_PEPPER_PREVIOUS` (README, "Rotating the pepper").
  `resealPasswordHashes` re-seals at startup; an old pepper never opens a hash at sign-in, and a
  damaged value under it is left alone with a warning instead of stopping the server.

## 3. Request limits

- **GraphQL** (`apps/server/src/limits.ts`, on HTTP and the WebSocket): depth 10, 1000 fields after
  fragments are expanded, 15 aliases, 10 top-level fields, 4000 tokens. Measuring is bounded, so a
  fragment bomb costs nothing. `apps/web/src/lib/gql.limits.test.ts` keeps every operation the app
  sends at half the limits or less (the largest, `EVENTS`, has 270 fields).
- **WebSocket:** 50 live sockets per account (more close with 4429), 100 operations at once per
  socket.
- **CSP:** `connect-src` allows this host's WebSockets only (it allowed any `ws:`/`wss:`), so script
  injected into the page can't open a socket elsewhere to send what it reads.

## 4. Trust on first look

The trust store (`apps/web/src/features/devices/trust.ts`) gained:

- **`verify(userId, deviceId)`:** trusted and marked `verified`, for when codes were compared and
  matched. `approve` alone doesn't verify; `reject` clears it; a changed key can't be verified.
- **Strict mode** (`setStrict`, `isStrict`, per signed-in user): the first look at someone trusts
  nothing, so even the devices they have then wait for approval. It only affects people first seen
  after it's turned on.

**Not built yet (UI):** Compare code's "They match · Approve" should call `verify`; a Verified mark
in Device codes and Settings; a strict-mode switch in Settings → Your devices. `testkit.ts` already
fakes `verify`, `isStrict` and `setStrict`.

## 5. Tests

- Server: `test/sessions.test.ts` (copied cookies after sign-out, legacy and forged tokens, renewal,
  expiry, sweeps, the session cap, a socket that ignores its close), `test/abuse.test.ts` (query
  bombs over HTTP and WebSocket, socket and operation caps, spoofed `X-Forwarded-For`, sign-in and
  sign-up floods), pepper rotation in `test/attacks.test.ts`, `test/config.test.ts`, and
  `test/devices.test.ts` updated for session-bound devices.
- Web: `gql.limits.test.ts`, `devices/trust.test.ts` (verify, strict mode).
- `scripts/crypto-canaries.py` breaks each defence above on purpose (44 breaks in all, crypto
  included) and fails unless a test catches every one.
