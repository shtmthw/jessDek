# CRYPTO.md: jessDek's cryptography

> **The rule:** every cryptographic job in jessDek is post-quantum and uses **one shared suite**,
> `apps/web/src/lib/pqc.ts`: a **CNSA 1.0 + 2.0 hybrid** of the NSA's algorithm suites (ML-KEM-1024
> and ML-DSA-87 from CNSA 2.0, P-384 from CNSA 1.0, AES-256 and SHA-384 from both). Nothing picks
> its own algorithm or library. That includes **chat-message encryption, which is not built yet**:
> when it is, it must follow §3.

## 1. The suite

| Job | Algorithm | In `pqc.ts` |
| --- | --- | --- |
| Key exchange | **ML-KEM-1024** (FIPS 203, CNSA 2.0) **+ ECDH P-384** (CNSA 1.0), as the CFRG's MLKEM1024-P384 hybrid; breaking it takes breaking both | `kem` |
| Key derivation | **HKDF-SHA-384** (RFC 5869), separated by job: `kdf(context, secret, extra)` with the info `jessdek/v1/<context>` ‖ 0x00 ‖ `extra`, where the context is `'media'` or `'message'` | `kdf`, `transcriptHash` |
| Encryption | **AES-256-GCM** (WebCrypto; the same cipher in JavaScript on plain-HTTP pages) | `aes256gcm` |
| Hashing | **SHA-384** (file hashes; `digest.ts` below) | `fileHash`, re-exported from `lib/digest.ts` |
| Signatures | **ML-DSA-87** (FIPS 204, CNSA 2.0): each device's key ([CNSA_PLAN.md](CNSA_PLAN.md) phase C1), separated by job like `kdf` (the FIPS 204 context string is `jessdek/v1/<context>`) | `sign` |
| Fingerprints | SHA-384 of a label, the user id, the device id and the device's public key, shown as 30 digits in six groups of five | `fingerprint` |
| Signed or hashed lists of values | Each field length-prefixed (4 bytes, big-endian), so no two lists encode the same | `encodeFields` |

Why these: quantum computers break today's public-key cryptography (RSA, elliptic curves) outright,
so key exchange and signatures need the new lattice algorithms. They only halve the strength of
symmetric cryptography (Grover's algorithm), so AES and SHA need 256- and 384-bit sizes. CNSA 2.0
asks for the strongest parameter sets of each: ML-KEM-1024, ML-DSA-87, AES-256, SHA-384.

**This is not a pure CNSA 2.0 suite.** CNSA 2.0 specifies ML-KEM-1024 on its own; P-384 is a CNSA
1.0 algorithm. We keep it beside ML-KEM on purpose (see the note about the ML-KEM library's audit below), so the suite is a
CNSA 1.0 + 2.0 hybrid.

`fileHash` lives in `apps/web/src/lib/digest.ts`, not in `pqc.ts` itself, and `pqc.ts` re-exports it. The
reason is bundle size: hashing runs in the first page's worker and composer, while `pqc.ts` pulls in
ML-KEM and loads with the first transfer. Code that runs early imports `digest.ts`; the import
never points back from `digest.ts` to `pqc.ts`.

**The handshake is signed by both devices (version 4).** Every browser has an ML-DSA-87 device key
(`apps/web/src/features/devices`). The requester signs its HELLO and the holder its ACCEPT, each over
a *binding* of the request id and both users' and devices' ids, and the holder's signature also
covers the whole HELLO. Each side checks the other's signature with the key its own trust store
holds for that device, and sends nothing to, or answers nothing from, a device it doesn't trust.
See "Device keys" below.

**Keys are bound to their session.** A transfer's key comes from the shared secret and the SHA-384
hash of the binding and the whole handshake (the HELLO and ACCEPT frames in full, signatures
included), so a handshake altered in transit, or one meant for another request or device, ends in
two different keys.

**Known-answer tests** run the primitives against third-party vectors (`apps/web/src/lib/vectors/`,
with their sources in its README): Wycheproof's AES-GCM vectors against both `aes256gcm` backends,
NIST ACVP's ML-KEM-1024 encapsulation and decapsulation vectors against `ml_kem1024`, and the CFRG
concrete hybrid KEMs draft's MLKEM1024-P384 vectors against the suite's own `kem` (so the step that
combines the two secrets is checked too), and NIST ACVP's ML-DSA-87 key generation and signature
verification vectors (the external, pure interface with context strings, which `sign` uses).

**Attack tests** play an attacker against each job, and every attack must fail:
`apps/web/src/lib/pqc.attacks.test.ts` (the primitives, including a quantum computer breaking either
half of the key exchange, and forged ML-DSA signatures), `apps/web/src/features/media/attacks.test.ts`
(eavesdroppers, an active pipe, handshake downgrades, a malicious holder, the man-in-the-middle by
an active relay, forged and replayed signatures, unapproved devices, a key changing under a known
device id) and `apps/server/test/attacks.test.ts` (session tokens and passwords, the pepper
included). The man-in-the-middle used to succeed and was marked KNOWN GAP; since phase C1 it fails,
and its control shows the same attack *with* both devices' private keys succeeds, so the signatures
are what stop it. `scripts/crypto-canaries.py` breaks the crypto on purpose, one way at a time, and
fails unless an attack test (or the server's device tests) catches each break. Run it after any
change to the suite.

The ML-KEM code (`@noble/post-quantum`) hasn't had an independent audit yet. The P-384 half comes
from the audited `@noble/curves`, so a bug on the ML-KEM side still leaves today's protection.

### Device keys

- **One key per signed-in user per browser profile.** Made after sign-in; only its 32-byte seed is
  kept, in IndexedDB `jessdek-device`. The public half (2592 bytes) is registered with the server,
  which tells everyone who shares a chat, a message request or a group invite with that user. The
  live connection names its device, and the server stamps that device on every media request and
  signal (`fromDeviceId`). The server never checks a signature; the browsers do.
- **A device lives exactly as long as its session** ([HARDENING.md](HARDENING.md) §1). Signing out,
  removing the device in Settings, signing in as someone else in that browser, or 30 days without
  use ends the session; its key is then refused everywhere and its open connections close. A
  removed device's browser is signed out, so it can't come back with a new key. A session has one
  device at a time, and a live connection can only name its own session's device.
- **Who is trusted** (per browser, per signed-in user, wiped on sign-out): the first time a browser
  looks at a person (at sign-in for your own account, otherwise the first time it needs them), their
  devices at that moment are trusted. A device added after that is **pending** until approved here.
  A known device id that comes back with a different key is refused for good: ids are never reused,
  so that can't happen honestly. Photos and videos never go to or come from a device that isn't
  trusted: a holder doesn't answer it, a requester skips it (`UNTRUSTED_DEVICE`).
- **Fingerprints** let two people check a device in person or on a call: 30 digits in six groups of
  five (SHA-384 of the user id, device id and key). A device's code is on its owner's card and in
  Group info (**Device codes**), and your own devices' codes are in **Settings → Your devices**.
- **The screens.** A chat with someone who has a new device shows a banner: *"Bob has a new device ·
  added 2 min ago. Photos and videos won't go to or from it until you approve."* with **Compare
  code** (their code and your device's), **Approve**, **Not now** (until the page is reloaded) and
  **Reject** in its menu. A device whose key changed gets a warning with nothing to approve. A photo
  or video waiting on a device says so on its tile ("Approve Bob's new device to get this"). When a
  chat opens, this browser looks at every other member's devices, so the devices they have *then*
  are the ones it trusts. **Settings → Your devices** lists your own with when each was added and
  last seen, marks this one, and can remove any (removing this one signs you out). A toast tells
  you when your own account gains a device.

## 2. Every job, and where it stands

| Job | What it uses | Post-quantum | CNSA 2.0 |
| --- | --- | --- | --- |
| Photo and video transfers, direct (WebRTC) and through the relay | The suite: a fresh key per transfer, bound to its handshake, every frame sealed, the handshake signed by both devices' ML-DSA-87 keys (`apps/web/src/features/media/secure.ts`) | Yes | Partly: ML-KEM-1024, ML-DSA-87, HKDF-SHA-384, AES-256-GCM and SHA-384 are; the P-384 half of the key exchange is CNSA 1.0, kept on purpose |
| Device keys | **ML-DSA-87**, one per signed-in browser (`apps/web/src/features/devices`); public keys on the server (`Device`) | Yes | Yes |
| File hashes (integrity of photos and videos) | **SHA-384** for every new file (`apps/web/src/lib/digest.ts`). Files sent before keep their SHA-256 hash: the server never had the bytes, so it can't re-hash them. A digest is lowercase hex, and its length says which algorithm made it: 96 characters is SHA-384, 64 is SHA-256 (`digestAlgorithm`). The server accepts only 96 on a new upload, and receivers check each file with its own algorithm | Yes (SHA-256 keeps 128-bit security even against quantum search) | Yes for new files. Files sent before still use SHA-256 |
| Session cookies | HMAC-SHA-256 with a `JWT_SECRET` of at least 32 characters, naming a server-side session (a random UUID) that must still be live ([HARDENING.md](HARDENING.md) §1) | Yes (128-bit against Grover's algorithm) | No, on purpose: HMAC-SHA-384 would add no real security here, because the key's length is what limits it |
| Passwords | Two layers (`apps/server/src/auth.ts`): **argon2id**, then the hash is encrypted with **AES-256-GCM** under a *pepper*, a key kept outside the database (`PASSWORD_PEPPER`, or a file; the Docker image keeps it in its own volume). The account id is bound in as associated data. A stolen database alone can't be cracked: every guess needs the pepper first. Older hashes are sealed at startup; a bare argon2id hash is never accepted, and the server won't start if hashes were sealed under another pepper. The pepper can be rotated (`PASSWORD_PEPPER_PREVIOUS`: hashes move to the new one at startup, and the old one never opens a hash at sign-in) | Yes: both layers are symmetric (Grover halves AES-256 to 128 bits) | argon2id isn't covered by CNSA 2.0 (its approved alternative, PBKDF2, is weaker against cracking on graphics cards, so argon2id stays); AES-256 is |
| Random ids and secrets | The browser's and Node's secure random generators | Yes | — |
| HTTPS (your reverse proxy) | At best `X25519MLKEM768` | Yes, when the proxy offers it (README, "Behind a reverse proxy") | Not possible yet: browsers offer no ML-KEM-1024 key exchange and accept no ML-DSA certificates. Prefer the AES-256 cipher suite where the proxy allows it (nginx: `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384;`) |
| WebRTC's own encryption (DTLS) | The browser's elliptic-curve key exchange | No | No. This is why transfers carry their own layer on top |

## 3. Chat messages: rules for when they're encrypted

Message encryption is a separate piece of work. Whoever builds it must follow these rules:

- **Every message in the database is post-quantum ciphertext.** The server keeps only what it needs
  to route: ids, conversation, sender, time. "Message" means the body, captions, reply quotes and
  attachment details (file name, blurred preview, file hash, poster hash). Reactions and any
  future edits follow the same rule.
- **Every message on the WebSocket is that same ciphertext**, never a plain copy. HTTPS alone isn't
  enough, because browsers can't do CNSA 2.0 TLS. Typing, presence and other metadata still rely on
  HTTPS.
- **Same suite, imported from `apps/web/src/lib/pqc.ts`:** the KEM to each recipient device's
  published key, HKDF-SHA-384 through `kdf('message', …)`, AES-256-GCM with a unique nonce per
  message. **Message keys must use the `'message'` context** (never `'media'`), so a key derived for
  a message can't equal one derived for a transfer, even from the same secret. Each message is signed
  by the sending device with ML-DSA-87 (the device keys from phase C), so the server can't alter or
  forge one.
- **Groups get a new key whenever someone leaves or is removed**, so former members can't read
  what comes after.
- **Server features that read message text move into the browser** (chat-list previews, request
  previews, anything else that reads a body today).

## 4. Known limits

- **Trust on first look.** The devices a person has when a browser first looks at them (when a chat
  with them opens) are trusted without a check, so a server that was already malicious at that
  moment could slip in a device of its own then. Comparing codes (card, Group info) is the check,
  and nothing makes anyone do it. Every device added later is held back until approved. A person
  with no device at that moment counts as looked at too, so their first device later shows up as a
  banner rather than being trusted quietly. The trust store can mark a device *verified* once codes
  matched, and has a strict mode in which first look trusts nothing (`verify`, `setStrict`); the
  screens for both aren't built yet.
- **The device key's seed can be read by script on the page** (browsers have no ML-DSA in WebCrypto,
  so it can't be a non-extractable key). Script injected into the page could read the chats anyway.
- **A browser whose session ended while no tab was open** keeps that account's device seed, photos
  and videos on disk: opening it again just shows the sign-in screen. The server already refuses
  that device, and the same account signing in there replaces the key. Only an open tab (or signing
  out) wipes them.
- **The pepper only helps if it stays apart from the database.** If an attacker gets both, it is
  argon2id alone. Back the pepper up with the database: without it nobody can sign in. A different
  pepper stops the server at startup rather than locking everyone out; README, "Rotating the
  pepper", says how to change it.
- **Plain HTTP is insecure.** The page's own code arrives unauthenticated there, so anyone on the
  path can swap in code that reads everything. Encryption on plain HTTP only stops passive
  recording. Serve jessDek over HTTPS.
- Plain-HTTP pages also have no WebCrypto, so they encrypt with the JavaScript AES, about 20×
  slower.
