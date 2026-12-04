# CRYPTO.md: jessDek's cryptography

> **The rule:** every cryptographic job in jessDek is post-quantum and uses **one shared suite**,
> `apps/web/src/lib/pqc.ts`, built from the NSA's CNSA 2.0 algorithms. Nothing picks its own
> algorithm or library. That includes **chat-message encryption, which is not built yet**: when it
> is, it must follow §3.

## 1. The suite

| Job | Algorithm | In `pqc.ts` |
| --- | --- | --- |
| Key exchange | **ML-KEM-1024 + ECDH P-384**, as the CFRG's MLKEM1024-P384 hybrid (FIPS 203 + an NSA-approved curve; breaking it takes breaking both) | `kem` |
| Key derivation | **HKDF-SHA-384** (RFC 5869) | `kdf` |
| Encryption | **AES-256-GCM** (WebCrypto; the same cipher in JavaScript on plain-HTTP pages) | `aes256gcm` |
| Hashing | **SHA-384** (file hashes; `digest.ts` below) | `fileHash`, re-exported from `lib/digest.ts` |
| Signatures | **ML-DSA-87** (FIPS 204; planned: [CNSA_PLAN.md](CNSA_PLAN.md) phase C) | — |

Why these: quantum computers break today's public-key cryptography (RSA, elliptic curves) outright,
so key exchange and signatures need the new lattice algorithms. They only halve the strength of
symmetric cryptography (Grover's algorithm), so AES and SHA need 256- and 384-bit sizes. CNSA 2.0
asks for the strongest parameter sets of each: ML-KEM-1024, ML-DSA-87, AES-256, SHA-384.

`fileHash` lives in `apps/web/src/lib/digest.ts`, not in `pqc.ts` itself, and `pqc.ts` re-exports it. The
reason is bundle size: hashing runs in the first page's worker and composer, while `pqc.ts` pulls in
ML-KEM and loads with the first transfer. Code that runs early imports `digest.ts`; the import
never points back from `digest.ts` to `pqc.ts`.

The ML-KEM code (`@noble/post-quantum`) hasn't had an independent audit yet. The P-384 half comes
from the audited `@noble/curves`, so a bug on the ML-KEM side still leaves today's protection.

## 2. Every job, and where it stands

| Job | What it uses | Post-quantum | CNSA 2.0 |
| --- | --- | --- | --- |
| Photo and video transfers, direct (WebRTC) and through the relay | The suite: a fresh key per transfer, every frame sealed (`apps/web/src/features/media/secure.ts`) | Yes | Yes. The handshake isn't authenticated until phase C |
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
  published key, HKDF-SHA-384, AES-256-GCM with a unique nonce per message. Each message is signed
  by the sending device with ML-DSA-87 (the device keys from phase C), so the server can't alter or
  forge one.
- **Groups get a new key whenever someone leaves or is removed**, so former members can't read
  what comes after.
- **Server features that read message text move into the browser** (chat-list previews, request
  previews, anything else that reads a body today).

## 4. Known limits

- The media handshake isn't authenticated yet. A server that actively rewrote it could read a
  transfer; one that only watches or records can't. Phase C (device keys) closes this.
- Plain-HTTP pages have no WebCrypto, so they encrypt with the JavaScript AES, about 20× slower.
  Serve jessDek over HTTPS.
