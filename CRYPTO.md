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
| Signatures | **ML-DSA-87** (FIPS 204; planned: [CNSA_PLAN.md](CNSA_PLAN.md) phase C) | — |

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

**Keys are bound to their session.** A transfer's key comes from the shared secret and the SHA-384
hash of the whole handshake (the HELLO and ACCEPT frames in full, tag and version included), so a
handshake altered in transit ends in two different keys. The handshake version is 2 for that
reason.

**Known-answer tests** run the primitives against third-party vectors (`apps/web/src/lib/vectors/`,
with their sources in its README): Wycheproof's AES-GCM vectors against both `aes256gcm` backends,
NIST ACVP's ML-KEM-1024 encapsulation and decapsulation vectors against `ml_kem1024`, and the CFRG
concrete hybrid KEMs draft's MLKEM1024-P384 vectors against the suite's own `kem` (so the step that
combines the two secrets is checked too).

**Attack tests** play an attacker against each job, and every attack must fail:
`apps/web/src/lib/pqc.attacks.test.ts` (the primitives, including a quantum computer breaking either
half of the key exchange), `apps/web/src/features/media/attacks.test.ts` (eavesdroppers, an active
pipe, handshake downgrades, a malicious holder) and `apps/server/test/attacks.test.ts` (session
tokens and passwords). One test there is marked KNOWN GAP: a man-in-the-middle by an active relay
still succeeds until device keys (phase C1), and must be inverted then. `scripts/crypto-canaries.py`
breaks the crypto on purpose, one way at a time, and fails unless an attack test catches each break.
Run it after any change to the suite.

The ML-KEM code (`@noble/post-quantum`) hasn't had an independent audit yet. The P-384 half comes
from the audited `@noble/curves`, so a bug on the ML-KEM side still leaves today's protection.

## 2. Every job, and where it stands

| Job | What it uses | Post-quantum | CNSA 2.0 |
| --- | --- | --- | --- |
| Photo and video transfers, direct (WebRTC) and through the relay | The suite: a fresh key per transfer, bound to its handshake, every frame sealed (`apps/web/src/features/media/secure.ts`) | Yes | Partly: ML-KEM-1024, HKDF-SHA-384, AES-256-GCM and SHA-384 are; the P-384 half of the key exchange is CNSA 1.0, kept on purpose. And the handshake isn't authenticated until phase C1, so a server that actively rewrites it could intercept |
| File hashes (integrity of photos and videos) | **SHA-384** for every new file (`apps/web/src/lib/digest.ts`). Files sent before keep their SHA-256 hash: the server never had the bytes, so it can't re-hash them. A digest is lowercase hex, and its length says which algorithm made it: 96 characters is SHA-384, 64 is SHA-256 (`digestAlgorithm`). The server accepts only 96 on a new upload, and receivers check each file with its own algorithm | Yes (SHA-256 keeps 128-bit security even against quantum search) | Yes for new files. Files sent before still use SHA-256 |
| Session cookies | HMAC-SHA-256 with a `JWT_SECRET` of at least 32 characters | Yes (128-bit against Grover's algorithm) | No, on purpose: HMAC-SHA-384 would add no real security here, because the key's length is what limits it |
| Passwords | argon2id | Yes | Not covered by CNSA 2.0. Its approved alternative, PBKDF2, is weaker against cracking on graphics cards, so argon2id stays |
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

- **The media handshake isn't authenticated yet**, so don't read "encrypted" as "end-to-end
  secure". A server that actively rewrote the handshake could sit in the middle and read a
  transfer; one that only watches or records (the relay, the network, a future quantum computer)
  can't. Device keys (CNSA_PLAN.md phase C1) close this.
- **Plain HTTP is insecure.** The page's own code arrives unauthenticated there, so anyone on the
  path can swap in code that reads everything. Encryption on plain HTTP only stops passive
  recording. Serve jessDek over HTTPS.
- Plain-HTTP pages also have no WebCrypto, so they encrypt with the JavaScript AES, about 20×
  slower.
