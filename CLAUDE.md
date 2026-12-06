# jessDek: notes for coding agents

## Cryptography: read CRYPTO.md first

Before any work that encrypts, decrypts, hashes, signs or derives keys, or touches device keys,
passwords, sessions or secrets, read [CRYPTO.md](docs/planning/CRYPTO.md) and follow it. **Chat-message
encryption above all:** its rules are CRYPTO.md §3, and they are binding.

- **One shared suite.** Every cryptographic job goes through `apps/web/src/lib/pqc.ts` (ML-KEM-1024 +
  P-384, HKDF-SHA-384, AES-256-GCM, SHA-384, ML-DSA-87). Nothing picks its own algorithm or library.
- **The library is temporary.** `@noble/post-quantum` (ML-KEM, ML-DSA) stays until browsers'
  WebCrypto supports ML-KEM and ML-DSA, then `pqc.ts` moves to WebCrypto; ML-DSA has no classical
  backup, so treat that library's upgrades with care (CRYPTO.md §1).
- **Check WebCrypto first, every time.** At the start of any crypto work, and on every upgrade of
  `@noble/post-quantum`, check whether browsers now ship **ML-KEM-1024 and ML-DSA-87** in WebCrypto
  (the WICG "Modern Algorithms" API) in Chromium and Firefox, without a flag. If they do, tell the
  user and propose moving `kem` and `sign` in `pqc.ts` to it and making the device key a
  non-extractable `CryptoKey`. The user wants this; CRYPTO.md §1 says what to check and where, and §4
  why the seed stays readable until then.
- **Messages** use the `'message'` key context (never `'media'`), are signed by the sending device's
  ML-DSA-87 key, and carry **AAD on every AES-256-GCM call** naming the message's context. Adding
  AAD to `aes256gcm` also switches on the skipped Wycheproof AAD vectors. Details in CRYPTO.md §3.
- **The media handshake version** (`HANDSHAKE_VERSION` in `apps/web/src/features/media/secure.ts`) is
  bumped by any change to its frames or key derivation, and never reset or reused. A frame's first
  two bytes (tag ‖ version) keep their meaning in every version, and every version answers another
  version's HELLO with the version notice, so out-of-date tabs are asked to reload (secure.ts).
- **Decisions already made** are in `docs/planning/CNSA_PLAN.md` §1 and `docs/planning/HARDENING.md`. Don't reverse one without
  asking.

## After a crypto or security change

- Run the attack tests (`*.attacks.test.ts`, `apps/server/test/attacks.test.ts`) and
  `python3 scripts/crypto-canaries.py <out.json>` (usage at the top of the script). Every deliberate
  break must be caught; add a break for each new defence. CI runs the canaries before the tests
  (`.github/workflows/ci.yml`). The runner caps each test run in memory and time with systemd, and
  falls back to time caps only when systemd isn't there (`CANARY_CAP=none` forces that).
- Cap test runs, e.g. `systemd-run --user --scope -q -p MemoryMax=4G -p MemorySwapMax=0 timeout 600 …`:
  uncapped runs have frozen this machine.
