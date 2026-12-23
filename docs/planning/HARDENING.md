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
- **Sign-in timing:** a username or email nobody has still runs a full argon2id check (against a
  dummy hash, `burnPasswordCheck`), so it answers as slowly as a wrong password and the stopwatch
  doesn't say which accounts exist. The dummy hash is made at startup (`preparePasswordCheck`), not
  on the first such sign-in, which would otherwise take twice as long.
- **Sign-up:** `SIGNUPS_PER_HOUR` per address (default 20). Each runs argon2id.
- **WebSockets see the same address** (2026-12-23). They used the socket's own, which behind a proxy or
  tunnel is the proxy's for everyone, so sign-in attempts over the GraphQL socket all counted against
  one address. `clientAddress` (`apps/server/src/address.ts`) reads `X-Forwarded-For` under the same
  `TRUST_PROXY` rule as `req.ip`.
- **Roulette** (`apps/server/src/roulette.ts`, CRYPTO.md §5): 60 guest passes per address an hour and 50
  guest sockets at once, an IPv6 address counting as its first 64 bits; 40 frames per 10 seconds of at
  most 2 KiB each, 20 matches and 60 messages to the server a minute per person; a receiver that
  leaves 256 KiB unread is cut off.
- **Pepper rotation:** `PASSWORD_PEPPER_PREVIOUS` (docs/self-hosting/README.md, "Rotating the pepper").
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
- **Media relay** (`apps/server/src/relay.ts`): only the two devices it was opened for may join, each
  side once, from this site's own pages. The requester may send 64 KiB in all (control messages);
  the holder, the file's size plus framing and 64 KiB to spare (`maxRelayBytes`). Frames over 256 KiB, 30 s of silence, or either side's
  socket closing (signing out included) end it for both. 4 relays at once per account, 10 per 10 s.
- **A stalling holder** (`apps/web/src/features/media/fetch.ts`): any frame resets the 30 s idle
  timer, so a holder could keep a download (one of the tab's 3) open forever by sending a byte, or
  a control message, every 29 s. Now it must start (`head`) within 30 s of being asked, whatever
  else it sends; from then on each 30 s must move the file on by 512 KiB, or to its end, and `done`
  must follow the last byte within 30 s. Otherwise the holder is given up on (`SLOW`) and the
  download resumes from another, keeping what arrived. 512 KiB per 30 s is about 17 KiB/s. The
  window starts at `head`, not at the request, so a holder busy serving others can queue us first.
- **A stalling requester** (`apps/web/src/features/media/serve.ts`), the mirror image: a requester
  could hold the holder's channel open by never asking, or hold one of its 4 serve slots forever by
  never reading (or reading a byte now and then), so four of them stopped it sharing with anyone.
  Now it must ask within 30 s and then take the file at the same 512 KiB per 30 s, counted as bytes
  that left the holder's buffer; otherwise the holder lets go and the slot goes to the next in line.

## 4. Trust on first look

The trust store (`apps/web/src/features/devices/trust.ts`) gained:

- **`verify(userId, deviceId)`:** trusted and marked `verified`, for when codes were compared and
  matched. `approve` alone doesn't verify; `reject` clears it; a changed key can't be verified.
- **Strict mode** (`setStrict`, `isStrict`, per signed-in user): the first look at someone trusts
  nothing, so even the devices they have then wait for approval. It only affects people first seen
  after it's turned on.

**The screens** (`apps/web/src/features/devices/`):

- **Compare code:** "They match · Approve" calls `verify` (`verifyDevice` in `decisions.ts`, toast "Verified
  …"). The plain **Approve** buttons (chat banner, Device codes, Your devices) still only `approve`:
  nothing was compared there.
- **Verified mark** (`VerifiedMark.tsx`): beside the standing chip in Device codes (the card and Group
  info both open it) and in Settings → Your devices. Shown only while the device is trusted, its key
  hasn't changed and it's `verified`; it pops in when a device becomes verified while the list is open.
- **Approve every device myself** (`StrictSwitch.tsx`), under the list in Settings → Your devices. It
  reads `isStrict()` through `useStrict` (re-rendering on `onTrustChange`) and calls `setStrict`. The
  knob moves at once and slides back with a toast if saving fails.

## 5. Tests

- Server: `test/sessions.test.ts` (copied cookies after sign-out, legacy and forged tokens, renewal,
  expiry, sweeps, the session cap, a socket that ignores its close), `test/abuse.test.ts` (query
  bombs over HTTP and WebSocket, socket and operation caps, spoofed `X-Forwarded-For`, sign-in and
  sign-up floods), pepper rotation and sign-in timing in `test/attacks.test.ts`,
  `test/relay.attacks.test.ts` (the relay's rules above, attacked through the real server and its
  sockets), `test/config.test.ts`, and `test/devices.test.ts` updated for session-bound devices.
- Web: `gql.limits.test.ts`, `devices/trust.test.ts` (verify, strict mode), the stalling holder in
  `media/attacks.test.ts`, the stalling requester in `media/serve.attacks.test.ts`, and the
  screens' tests (`CompareDialog`, `DeviceCodes`, `YourDevices`, `DeviceNotices`, `VerifiedMark`,
  `StrictSwitch`) on `testkit.ts`.
- End to end: everything in Chromium, and the encryption, device and media specs in Firefox too.
- `scripts/crypto-canaries.py` breaks each defence above on purpose (60 breaks in all, crypto
  included) and fails unless a test catches every one. CI runs it before the tests (master pushes
  and pull requests).
