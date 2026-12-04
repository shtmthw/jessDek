# CNSA_PLAN.md: CNSA 2.0 cryptography and device keys

> **Status (2026-12-04):** phases A (16ac3cb), B (4e37cb1), the review fixes of §3a (3fcde0a) and
> the hardening of §3b are done and committed. Phases C1 and C2 are planned below. [CRYPTO.md](CRYPTO.md) describes
> the result and the rules every job follows. Paths are relative to the repo root.

## 0. In one minute

- jessDek moves to the NSA's **CNSA 2.0** algorithms, in one shared suite (`apps/web/src/lib/pqc.ts`):
  ML-KEM-1024 + P-384 key exchange, HKDF-SHA-384, AES-256-GCM, SHA-384, ML-DSA-87. Strictly it is a
  **CNSA 1.0 + 2.0 hybrid**: CNSA 2.0 specifies ML-KEM-1024 alone, and P-384 is CNSA 1.0 (kept on
  purpose, see the review fixes in §3a).
- **A (done):** photo and video transfers use the suite.
- **B (done):** new photo and video hashes become SHA-384. Old ones stay SHA-256.
- **C:** every device gets an ML-DSA-87 key and signs its side of each transfer's handshake. A
  device someone hasn't approved gets nothing, so a server can't slip in a fake device. People can
  compare fingerprints, and manage their devices in Settings.
- Chat-message encryption is **not** part of this plan, but it must use the same suite and the
  device keys from C (CRYPTO.md §3).

## 1. Decisions (asked 2026-12-04)

| Question | Answer |
| --- | --- |
| Key exchange | ML-KEM-1024 + P-384 hybrid (not pure ML-KEM-1024) |
| SHA-384 file hashes | Now (not deferred to message encryption) |
| Session cookies to HMAC-SHA-384/512 | Skipped: no real security gain (the key length is what limits it) |
| Who builds device keys | This plan (Claude), now |
| A contact's new device | **Ask before trusting**: nothing goes to or from it until approved |
| Device key on sign-out | **Deleted** (and removed on the server), like the media wipe |
| Fingerprints | Yes |
| "Your devices" in Settings | Yes, with Remove |

**Consequence to know:** with "ask" plus "delete on sign-out", each time someone signs out and back
in, the people they chat with approve the new device before media flows again. Lists stay short,
because sign-out removes the old device.

**Added by the plan (not asked):** the *first* time a device sees a person, it trusts that person's
current devices (there's nothing to compare against yet; fingerprints are how to check). "Ask"
applies to devices that appear after that. Otherwise a freshly signed-in browser would have to
approve every contact.

## 2. Phase A: the shared suite (done)

- `apps/web/src/lib/pqc.ts`: `kem` (ML-KEM-1024 + P-384, `ml_kem1024_p384` from
  `@noble/post-quantum`), `kdf` (HKDF-SHA-384), `aes256gcm` (WebCrypto, JS fallback on plain HTTP).
  Tested in `pqc.test.ts`, including HKDF against WebCrypto's own HKDF-SHA-384.
- `apps/web/src/features/media/secure.ts` uses it. Handshake frames are now
  `tag ‖ version ‖ body` (1665-byte public key and ciphertext), version 1 (2 after §3a, 3 after §3b).
- Cost: the lazy `secure` chunk is 21.5 KB gzipped (was 18.5 KB with X-Wing). A handshake is about
  15 ms of CPU. SHA-384 already sits in the main bundle (+2.4 KB gzipped) because phase B needs it
  there.

## 3. Phase B: SHA-384 file hashes (mechanical: Sonnet) — done 2026-12-04

Every new photo, video and poster is hashed with SHA-384. Files sent before keep their SHA-256
hash forever: the server never had the bytes, so it can't re-hash them. Receivers check each file
with the algorithm its hash belongs to.

**B1. Names.** `sha256` → `digest` and `posterSha256` → `posterDigest` everywhere: database,
Prisma, GraphQL, web types, IndexedDB records, tests. The names no longer say which algorithm, so
the next change needs no rename.

**B2. Format.** Lowercase hex. 96 characters = SHA-384 (every new file). 64 characters = SHA-256
(older files, read-only). Add a helper `digestAlgorithm(hex): 'SHA-384' | 'SHA-256' | null`.

**B3. Database.** New migration `apps/server/prisma/migrations/<timestamp>_digest_sha384/migration.sql`:
`ALTER TABLE "Attachment" RENAME COLUMN "sha256" TO "digest";` and the same for `posterSha256` →
`posterDigest`. Data is kept.

**B4. Server validation** (`apps/server/src/services/messages.ts`): a *new* attachment's `digest`
and `posterDigest` must match `/^[0-9a-f]{96}$/`. A tab still sending SHA-256 gets
`BAD_USER_INPUT`. Rows already stored keep 64-character values and are read as before.

**B5. GraphQL** (`apps/server/src/schema.ts`, `types.ts`, `services/media.ts`,
`apps/web/src/lib/gql.ts`): `Attachment.digest`, `Attachment.posterDigest`,
`AttachmentInput.digest` / `posterDigest`, `MediaRequested.digest`. Remove the `sha256` fields.

**B6. Hashing module.** New `apps/web/src/lib/digest.ts` exporting `fileHash` (SHA-384),
`legacyFileHash` (SHA-256) and `digestAlgorithm`. `pqc.ts` re-exports `fileHash` so the suite
stays listed in one place. **Don't** import `pqc.ts` from `ops.ts`, the worker or anything else
in the main bundle: it would pull ML-KEM into the first page load. Keep the import direction
`pqc.ts → digest.ts`. `ops.ts` `hashBlob` uses `fileHash`.

**B7. Receiving.** The worker's sink must hash with the algorithm of the *expected* digest. Pass
`digestAlgorithm(expected.digest)` to the sink with the first chunk (`fetch.ts` → `worker.ts` →
`ops.ts sinkWrite`). An unknown length fails as `HASH`.

**B8. IndexedDB** (`apps/web/src/features/media/store.ts`): records become `{ digest, … }`. Bump
the database version from 1 to 2. In the upgrade, create a store `files` (keyPath `digest`, same
`byConversation` index), copy every record from `blobs` (renaming the field), then delete `blobs`.
All of that runs inside the version-change transaction, so it either fully completes or changes
nothing. Rename the field in the BroadcastChannel messages too.

**B9. Everything else** is a rename: `ChatView`, `items`, `MediaGrid`, `MediaTile`, `MediaViewer`,
`tileState`, `MessageList`, `ReplyQuote`, `downloads`, `serve`, `signals`, `prepare`,
`lib/messages`.

**B10. Tests.**
- Fixture hashes go from 64 to 96 characters.
- New: the server refuses a 64-character digest on a new upload.
- New: an old row inserted with Prisma (64 characters) is still listed and can be requested.
- New: `fetchOver` verifies an old SHA-256 file and a new SHA-384 file, and fails a mismatch for
  each.
- New: the IndexedDB upgrade keeps version-1 records (with `fake-indexeddb`).
- Then server, web and e2e (`media`, `encryption`) all pass.

**B11. Docs.** In DIRCOM.md, step 2, step 8 and the "Hashing" row. In CRYPTO.md, the hashing rows.
Leave MEDIA_PLAN.md (historical).

**As built (2026-12-04).** B1–B11 as written, plus:
- `lib/digest.ts` exports `fileHash`, `legacyFileHash`, `digestAlgorithm` and `newHasher(algorithm)`
  (a streaming hasher). `pqc.ts` re-exports `fileHash`. Nothing in the main bundle imports `pqc.ts`.
  Checked with a production build: the lazy `secure` chunk is byte for byte the same size as before
  (57,467 B), the main chunk grew 0.6 KB and the media worker 5 KB (SHA-384 shares SHA-512's core).
- The sink gets the algorithm with every chunk: `sinkWrite(key, chunk, algorithm)`; the first one
  starts the hasher. `SinkResult.sha256` became `digest`. A digest of an unknown length fails
  `fetchOver` as `HASH` before it asks the holder for anything. If nothing arrived, `digest` is `''`
  (the size check fails first anyway).
- IndexedDB: version 2, store `files` (keyPath `digest`, same `byConversation` index).
  `upgradeDatabase()` in `store.ts` copies the old `blobs` records one at a time with a cursor,
  then deletes `blobs`, all in the version-change transaction. On any error it aborts, so the
  database stays at version 1 exactly as it was and the next page load tries again. BroadcastChannel
  messages carry `digest`; ones from a tab still on the old version (`sha`) are ignored.
  A tab left open on the old version can't open the version-2 database until it is reloaded.
- Tests added: server refuses 64-character and uppercase digests on upload; an old row (inserted
  with Prisma) is still listed and still requestable; `fetchOver` verifies SHA-384 and SHA-256
  files, fails a mismatch for each, and fails an unknown length as `HASH` (`transfer.test.ts`);
  `digest.test.ts` (against WebCrypto); `store.upgrade.test.ts` (keeps version-1 records, rolls
  back when the copy fails, creates version 2 on a fresh browser). The upgrade was also run by hand
  in headless Chromium: three 4 MiB files and a poster, 30 ms, and a forced failure left version 1
  untouched.
- `e2e/tests/media.spec.ts` reads IndexedDB directly, so it now opens the `files` store.
- Verified: typecheck, lint, server (168) and web (273) tests, e2e `media` and `encryption` (8).

**Costs:** JS SHA-384 measured 97 MiB/s against 224 MiB/s for SHA-256. It runs in the worker, so
big videos take longer to prepare and verify but the page doesn't stutter. Tabs left open across
the deploy can't send media until reloaded. A file sent both before and after is stored twice.

## 3a. Review fixes to the media crypto (Sonnet) — done 2026-12-04

From a review of phases A and B, applied in one change:

- **The key is bound to the handshake.** `info` = `jessdek/v1/media` ‖ SHA-384(HELLO frame ‖
  ACCEPT frame), the frames whole (tag and version included). Handshake version 1 → 2. Any change to
  either frame gives a different key (`sessionKey` in `secure.ts`).
- **Domain separation by API.** `kdf(context: 'media' | 'message', secret, extra)` builds the info
  from the label `jessdek/v1/<context>` followed by `extra`. Media uses `'media'`; CRYPTO.md §3 says
  message encryption must use `'message'`. `transcriptHash(...frames)` is the SHA-384 of the parts.
- **Known-answer tests** (`pqc.kat.test.ts`, vectors in `apps/web/src/lib/vectors/`): Wycheproof
  AES-GCM (the 256-bit-key, 12-byte-IV group; the 48 vectors without AAD) against both `aes256gcm`
  backends, and NIST ACVP ML-KEM-1024 encapsulation (10) and decapsulation (10) against
  `ml_kem1024`. Also: a HELLO or ACCEPT whose P-384 part is not a valid point fails the handshake
  with `PROTOCOL`.
- **Wording.** The suite is a "CNSA 1.0 + 2.0 hybrid" (ML-KEM-1024 from CNSA 2.0, P-384 from CNSA
  1.0). Docs no longer say "end-to-end encrypted" without the caveat that, until device keys
  (phase C1), a server that actively rewrites the handshake could intercept. Plain HTTP is labelled
  insecure: the page's code arrives unauthenticated there, so encryption only stops passive
  recording.

## 3b. Hardening after the review of §3a (Opus) — done 2026-12-04

- **A zero byte ends the key-derivation label.** `info` = `jessdek/v1/<context>` ‖ 0x00 ‖ `extra`.
  The two labels were only kept apart by happening to differ early ("media" and "message"); with the
  separator, no label and `extra` can run together into another label's input, whatever contexts
  come later. Handshake version 2 → 3, exported as `HANDSHAKE_VERSION`.
- **Known-answer vectors for the suite's own KEM.** The 10 MLKEM1024-P384 vectors from the CFRG
  concrete hybrid KEMs draft (`vectors/cfrg/mlkem1024_p384.json`) check key generation,
  encapsulation and decapsulation of `kem` itself, so the step that combines ML-KEM's and P-384's
  secrets is checked too, not only ML-KEM. All 10 matched on the first run.

## 4. Phase C1: device keys, protocol and data (crypto: Opus)

**Suite.** `pqc.ts` gains `sign` (ML-DSA-87, FIPS 204, from `@noble/post-quantum/ml-dsa.js`) and
`fingerprint(userId, deviceId, publicKey)`. A fingerprint is SHA-384 of a label and those three
values, shown as 30 digits in groups of 5 (about 100 bits, like Signal's safety numbers). Measured:
keygen 2 ms, sign 6 ms, verify 2 ms. The public key is 2592 bytes and a signature 4627 bytes.

**Identity on the device.**
- One ML-DSA-87 key per signed-in user per browser profile. Only the 32-byte seed is stored, in
  IndexedDB `jessdek-device`.
- It's created after sign-in and registered with the server before the device takes part in
  transfers.
- **Sign-out** removes it on the server, then deletes it locally, next to the existing media wipe.
- Browsers don't offer ML-DSA in WebCrypto yet, so the seed can't be a non-extractable key. A
  script running on the page (XSS) could read it; it could read the chats anyway.

**Server.**
- Prisma `Device { id, userId, publicKey (unique), createdAt, lastSeenAt, removedAt? }` plus a
  migration.
- `registerDevice(publicKey)` validates that the key is 2592 bytes.
- `removeDevice(id)` works only on your own devices and sets `removedAt`; that key is then refused
  everywhere.
- `myDevices`.
- `devices(userId)`, only for people you share a chat, request or invite with. It returns active
  devices.
- Live events `DeviceAdded` / `DeviceRemoved` go to those people.
- The graphql-ws `connectionParams` gain `deviceId`. The server checks it belongs to the user and
  isn't removed, binds it to the peer, and stamps `fromDeviceId` on every media request and signal.
- The server never needs the signatures. Each identity is bound inside the signed data, so
  registering someone else's public key gains nothing.

**Trust store** (per browser, per signed-in user; wiped on sign-out). It maps
`contactUserId → { deviceId → { publicKey, state: 'trusted' | 'pending' | 'rejected', firstSeen } }`.
- First sight of a person: their current devices become `trusted`.
- A device added later: `pending` until approved.
- A known device id arriving with a different key: always refused, with a warning. It can't happen
  honestly, because ids are never reused.
- Your own other devices follow the same rule.
- The store exposes a small API for C2: list per person, `approve`, `reject`, `fingerprint`,
  `pendingFor(userId)`, and change events.

**Handshake version 4** (`secure.ts`; 2 is §3a's key binding, 3 is §3b's separator).
- HELLO = `tag ‖ 4 ‖ KEM public key ‖ signature`. ACCEPT = `tag ‖ 4 ‖ KEM ciphertext ‖ signature`.
- The requester signs `"jessDek media hello v2" ‖ requestId ‖ requester user and device ‖ holder
  user and device ‖ KEM public key`.
- The holder signs the hash of that data plus the KEM ciphertext.
- Each side checks the other's signature with the device key from the directory. If that device
  isn't `trusted` there, the handshake is refused: a holder doesn't serve, a requester skips that
  holder and reports `UNTRUSTED_DEVICE`.
- The key already depends on the hash of the whole handshake (§3a), so the signatures, being part
  of the frames, are bound into it too. Frames are about 6.3 KB, within
  every limit (relay requester budget 64 KiB, data-channel messages ≥ 16 KiB).

**Tests.**
- Unit: signing, tampering, the trust transitions, a key changing under a known id.
- Server: registration, removal, who can list whose devices, peer binding, events.
- e2e: two browsers. A new device is pending and gets no media; after approval it does; a removed
  device is refused.

## 5. Phase C2: device keys, screens (UI: Sonnet)

- **Approval banner** in chats with that person: "Bob has a new device · added 2 min ago. Photos and
  videos won't go to or from it until you approve." Actions: **Compare code**, **Approve**,
  **Not now**, and **Reject** in the menu. Photo tiles waiting on it say so.
- **Fingerprints** on the person's card and in Group info: each device's code, plus your own in
  Settings.
- **Settings → Your devices**: when each was added and last seen, "this device", and **Remove**.
- A toast when one of your accounts signs in on a new device.
- e2e for each, then docs: CRYPTO.md (signatures row, known limits), DIRCOM.md, README.

## 6. Order

1. ~~Commit phase A (with the earlier post-quantum work).~~ Done (16ac3cb).
2. ~~B on Sonnet.~~ Done (4e37cb1), then the review fixes (3fcde0a) and hardening (§3b).
3. C1 on Opus.
4. C2 on Sonnet.

B and C1 touch some of the same files (`schema.prisma`, `gql.ts`, `signals.ts`), so run them one
after the other, not in parallel.
