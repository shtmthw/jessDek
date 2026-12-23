# CRYPTO.md: jessDek's cryptography

> **The rule:** every cryptographic job in jessDek is post-quantum and uses **one shared suite**,
> `apps/web/src/lib/pqc.ts`: a **CNSA 1.0 + 2.0 hybrid** of the NSA's algorithm suites (ML-KEM-1024
> and ML-DSA-87 from CNSA 2.0, P-384 from CNSA 1.0, AES-256 and SHA-384 from both). Nothing picks
> its own algorithm or library. That includes **chat-message encryption, which is being built in steps
> (§3 says which are done)**: it follows §3.

## 1. The suite

| Job | Algorithm | In `pqc.ts` |
| --- | --- | --- |
| Key exchange | **ML-KEM-1024** (FIPS 203, CNSA 2.0) **+ ECDH P-384** (CNSA 1.0), as the CFRG's MLKEM1024-P384 hybrid; breaking it takes breaking both | `kem` |
| Key derivation | **HKDF-SHA-384** (RFC 5869), separated by job: `kdf(context, secret, extra)` with the info `jessdek/v1/<context>` ‖ 0x00 ‖ `extra`, where the context is `'media'`, `'message'` or `'roulette'` (§5) | `kdf`, `transcriptHash` |
| Encryption | **AES-256-GCM** (WebCrypto; the same cipher in JavaScript on plain-HTTP pages). Messages go through `messageCipher`, which refuses to work without the AAD that `messageAad` builds (§3) | `aes256gcm`, `messageCipher`, `messageAad` |
| Hashing | **SHA-384** (file hashes; `digest.ts` below) | `fileHash`, re-exported from `lib/digest.ts` |
| Signatures | **ML-DSA-87** (FIPS 204, CNSA 2.0): each device's key ([CNSA_PLAN.md](CNSA_PLAN.md) phase C1), separated by job like `kdf` (the FIPS 204 context string is `jessdek/v1/<context>`, where the context is `'media'`, `'message'` or `'kem-key'`) | `sign` |
| Message epoch keys | One key per member per chat per epoch, sealed to each recipient device by the KEM, its announcement signed by the device that made it, with a commitment to the key (§3) | `features/messages/epochKeys.ts`, on `kem`, `kdf`, `messageCipher`, `sign` |
| Device KEM keys | Each device's **MLKEM1024-P384** public key, signed by its ML-DSA-87 key in the `'kem-key'` context over `encodeFields(userId, signing key, KEM key)`; receivers check it against the signing key they already hold | `signKemKey`, `checkKemKey` |
| Fingerprints | SHA-384 of a label, the user id, the device id and the device's public key, shown as 30 digits in six groups of five | `fingerprint` |
| Signed or hashed lists of values | Each field length-prefixed (4 bytes, big-endian), so no two lists encode the same; `decodeFields` reads them back strictly | `encodeFields`, `decodeFields` |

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

**A tab on another version is told to reload.** A frame's first two bytes, tag ‖ version, keep their
meaning in every version. A holder that gets another version's HELLO from a device it trusts answers
with a 2-byte version notice, ACCEPT ‖ its version, and nothing else; both sides fail the handshake
(VERSION), and the side with the lower version shows "Please reload". The notice is unsigned, so a
relay can forge one, but it can only ask for a reload, never change what is accepted.

**Keys are bound to their session.** A transfer's key comes from the shared secret and the SHA-384
hash of the binding and the whole handshake (the HELLO and ACCEPT frames in full, signatures
included), so a handshake altered in transit, or one meant for another request or device, ends in
two different keys.

**Known-answer tests** run the primitives against third-party vectors (`apps/web/src/lib/vectors/`,
with their sources in its README): Wycheproof's AES-GCM vectors, with and without AAD, against both `aes256gcm` backends,
NIST ACVP's ML-KEM-1024 encapsulation and decapsulation vectors against `ml_kem1024`, and the CFRG
concrete hybrid KEMs draft's MLKEM1024-P384 vectors against the suite's own `kem` (so the step that
combines the two secrets is checked too), and NIST ACVP's ML-DSA-87 key generation and signature
verification vectors (the external, pure interface with context strings, which `sign` uses).

**Attack tests** play an attacker against each job, and every attack must fail:
`apps/web/src/lib/pqc.attacks.test.ts` (the primitives, including a quantum computer breaking either
half of the key exchange, a sealed message moved somewhere else, forged ML-DSA signatures, and a swapped or moved device KEM key), `apps/web/src/features/media/attacks.test.ts`
(eavesdroppers, an active pipe, handshake downgrades, a malicious holder, a holder stalling a
download, the man-in-the-middle by an active relay, forged and replayed signatures, unapproved
devices, a key changing under a known device id),
`apps/web/src/features/media/serve.attacks.test.ts` (a requester stalling a holder),
`apps/server/test/attacks.test.ts` (session tokens and passwords, the pepper included, and timing
sign-in to learn which accounts exist),
`apps/server/test/relay.attacks.test.ts` (the relay itself, through the real server: who may join,
how much each side may send, idle and sign-out) and
`apps/server/test/messageIds.attacks.test.ts` (a malformed message id, or one that's taken),
`apps/web/src/features/messages/epochKeys.attacks.test.ts` and `epochs.attacks.test.ts` (epoch keys:
swapped and moved envelopes, untrusted or impersonated makers, two keys for one epoch, a lying
server), `apps/server/test/epochs.attacks.test.ts` (who may make, fill and read an epoch) and
`apps/server/test/messages.attacks.test.ts` (the server's checks on a sealed message: its device, its
key, the exact shapes). The end-to-end tests run the encryption, device
and media specs in both Chromium and Firefox. The man-in-the-middle used to succeed and was marked
KNOWN GAP; since phase C1 it fails, and its control shows the same attack *with* both devices'
private keys succeeds, so the signatures are what stop it. `scripts/crypto-canaries.py` breaks the
crypto (and the relay's and sign-in's guards) on purpose, one way at a time, and fails unless an
attack test (or the server's device tests) catches each break. Run it after any change to the
suite. CI runs it on every master push and pull request, before the tests, so the suite is shown to
have teeth before it is trusted.

The ML-KEM code (`@noble/post-quantum`) hasn't had an independent audit yet. The P-384 half comes
from the audited `@noble/curves`, so a bug on the ML-KEM side still leaves today's protection.
ML-DSA-87 comes from the same library and has no classical half, so the device signatures rest on
that library alone. The known-answer vectors (NIST ACVP for ML-KEM-1024 and ML-DSA-87, the CFRG's
for MLKEM1024-P384) and the attack tests reduce that trust but don't remove it. **Decision
(2026-12-06): keep `@noble/post-quantum` until browsers' WebCrypto supports ML-KEM and ML-DSA** (in
Chromium and Firefox at least), then switch `kem` and `sign` in `apps/web/src/lib/pqc.ts` to it,
which also lets the device key be non-extractable (§4 lists the readable seed as a known limit).
The switch must keep every known-answer test, attack test and canary passing, and keep the wire
format (or bump the handshake version). On every upgrade of the library, check whether an
independent audit has been published.

**Checking for WebCrypto support.** Whoever starts crypto work, and whoever upgrades the library,
must check (the user asked for this). The proposal is the WICG "Modern Algorithms in the Web
Cryptography API" (github.com/WICG/webcrypto-modern-algos): ML-KEM, ML-DSA, SLH-DSA,
ChaCha20-Poly1305, SHA-3, Argon2 and more, with new methods (encapsulate, decapsulate,
getPublicKey). Status on 2026-12-06: no browser has shipped it. Chromium has started implementing
ML-KEM and ML-DSA (Chrome Platform Status); Mozilla reportedly started, with little recent activity;
WebKit says it is looking at it (github.com/WebKit/standards-positions/issues/641); Cloudflare
Workers shipped ML-KEM-768/1024 and ML-DSA-44/65/87 behind a flag (2026-09-28), but that is a server
runtime, not a browser. jessDek needs **ML-KEM-1024 and ML-DSA-87** specifically (not just
ML-KEM-768 or ML-DSA-65), in **Chromium and Firefox at least**, without a flag. The API must also
cover what `pqc.ts` uses: ML-DSA with a FIPS 204 context string (`sign` uses `jessdek/v1/<context>`),
and the hybrid key exchange MLKEM1024-P384. If WebCrypto only gives ML-KEM-1024 alone, the P-384
half stays as it is and only the ML-KEM half moves, keeping the CFRG combiner and its known-answer
vectors. Where to look: Chrome Platform Status (chromestatus.com, search "ML-DSA" and "Modern
Algorithms"), MDN's browser-compatibility tables for SubtleCrypto, Firefox release notes, WebKit
standards-positions #641, and the WICG repository above. **Checked 2026-12-16:** Chromium ships
ML-KEM-768/1024 and ML-DSA-44/65/87 in WebCrypto (stable since Chrome 155); Firefox 157 has ML-KEM
only, behind `dom.webcrypto.encapsulation.enabled` (off by default), and no ML-DSA in Firefox 162 or
163. The condition (Chromium and Firefox) is still unmet. **Checked 2026-12-23** (before Roulette):
unchanged. No Firefox release note mentions ML-DSA in WebCrypto, and its ML-KEM is still on by default
only in Nightly.

### Device keys

- **One key per signed-in user per browser profile.** Made after sign-in; only its 32-byte seed is
  kept, in IndexedDB `jessdek-device`. The public half (2592 bytes) is registered with the server,
  which tells everyone who shares a chat, a message request or a group invite with that user. The
  live connection names its device, and the server stamps that device on every media request and
  signal (`fromDeviceId`). The server never checks a signature; the browsers do.
- **Each device also has a KEM key**, for others to encrypt to (chat messages, §3). It is an
  MLKEM1024-P384 key pair from its own random 32-byte seed (not derived from the signing key's),
  kept next to the signing seed. The device signs the KEM public key (1665 bytes) with its ML-DSA-87
  key (`signKemKey`: context `'kem-key'`, over the user id, the signing public key and the KEM
  public key, length-prefixed; the device id isn't in it because the server assigns it after both
  keys exist, and the signing key stands for the device). A new device registers both keys and the
  signature in one call (`registerDevice`). A device from before KEM keys makes one on its next
  load, stores it, then publishes it (`publishKemKey`, for this session's own device only); the
  server keeps the first KEM key a device publishes, takes the same one again as a no-op (a publish
  cut short is retried) and refuses any other, and tells everyone who can see the device
  (`DeviceUpdated`).
- **Receivers only trust a KEM key whose signature checks out** against the ML-DSA-87 key their
  trust store already holds for that device (`checkKemKey`), never the one listed beside it; one
  that doesn't is ignored. `kemKeyFor` hands a KEM key out only while its device is trusted (the
  same rule as `keyFor`). A device signs one KEM key only, so a second, different one that it did
  sign refuses the device for good, like a changed signing key. The trust store, trust on first
  look and approval are otherwise unchanged: a KEM key rides on its device's trust.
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
  added 2 min ago. Messages, photos and videos won't go to it until you approve."* (wording from step 7) with **Compare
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
| Device keys | **ML-DSA-87**, one per signed-in browser (`apps/web/src/features/devices`), and an **MLKEM1024-P384** KEM key signed by it; public keys and that signature on the server (`Device`) | Yes | Partly: ML-DSA-87 and ML-KEM-1024 are; the KEM key's P-384 half is CNSA 1.0, as in the media handshake |
| Chat messages | The suite, on **epoch keys**: one key per user per chat, sealed to each recipient device with **ML-KEM-1024 + P-384** (`kdf('message', …)`); every message and reaction sealed with **AES-256-GCM** under a per-message key and its AAD, and signed by the sending device with **ML-DSA-87** (`apps/web/src/features/messages/`) | Yes | Partly: ML-KEM-1024, ML-DSA-87, HKDF-SHA-384, AES-256-GCM and SHA-384 are; the P-384 half of the KEM is CNSA 1.0, kept on purpose |
| Roulette chats (text and game moves between two strangers, §5) | The suite: a fresh **ML-KEM-1024 + P-384** key per match, `kdf('roulette', …)` bound to the match and the whole handshake, every frame sealed with **AES-256-GCM** and its AAD. **Not signed**, on purpose (§5) | Yes | Partly: as for transfers, the P-384 half is CNSA 1.0 |
| Roulette guest passes | HMAC-SHA-256 with `JWT_SECRET`, like the session cookie, for the audience `jessdek-guest`; neither token is accepted as the other (§5) | Yes (128-bit against Grover's algorithm) | No, for the same reason as session cookies |
| Internet addresses in Roulette reports and bans | **HMAC-SHA-384** under a key derived from the pepper with HKDF-SHA-384 and its own label, never the address itself (§5) | Yes | Yes |
| File hashes (integrity of photos and videos) | **SHA-384** for every new file (`apps/web/src/lib/digest.ts`). Files sent before keep their SHA-256 hash: the server never had the bytes, so it can't re-hash them. A digest is lowercase hex, and its length says which algorithm made it: 96 characters is SHA-384, 64 is SHA-256 (`digestAlgorithm`). The server accepts only 96 on a new upload, and receivers check each file with its own algorithm | Yes (SHA-256 keeps 128-bit security even against quantum search) | Yes for new files. Files sent before still use SHA-256 |
| Session cookies | HMAC-SHA-256 with a `JWT_SECRET` of at least 32 characters, naming a server-side session (a random UUID) that must still be live ([HARDENING.md](HARDENING.md) §1). The Docker image generates the secret (256 random bits, kept in the `jessdek_secrets` volume). Only the length is checked, not the randomness, so a hand-made secret should come from `openssl rand -hex 32`; the placeholder in `.env.example` is refused | Yes (128-bit against Grover's algorithm) | No, on purpose: HMAC-SHA-384 would add no real security here, because the key's length is what limits it |
| Passwords | Two layers (`apps/server/src/auth.ts`): **argon2id**, then the hash is encrypted with **AES-256-GCM** under a *pepper*, a key kept outside the database (`PASSWORD_PEPPER`, or a file; the Docker image keeps it in its own volume). The account id is bound in as associated data. A stolen database alone can't be cracked: every guess needs the pepper first. Older hashes are sealed at startup; a bare argon2id hash is never accepted, and the server won't start if hashes were sealed under another pepper. The pepper can be rotated (`PASSWORD_PEPPER_PREVIOUS`: hashes move to the new one at startup, and the old one never opens a hash at sign-in) | Yes: both layers are symmetric (Grover halves AES-256 to 128 bits) | argon2id isn't covered by CNSA 2.0 (its approved alternative, PBKDF2, is weaker against cracking on graphics cards, so argon2id stays); AES-256 is |
| Random ids and secrets | The browser's and Node's secure random generators | Yes | — |
| HTTPS (your reverse proxy) | At best `X25519MLKEM768` | Yes, when the proxy offers it (docs/self-hosting/README.md, "Behind a reverse proxy") | Not possible yet: browsers offer no ML-KEM-1024 key exchange and accept no ML-DSA certificates. Prefer the AES-256 cipher suite where the proxy allows it (nginx: `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384;`) |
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
- **One key per user per chat, shared by all of that user's trusted devices** (the user's decision,
  2026-12-16: not one key per device). Each member of a chat sends under their own epoch key for
  that chat, and every trusted device of theirs holds the same one. It reaches each device, the
  member's own and every recipient's, by the KEM to that device's published key. A device never makes
  a key of its own for a chat.
  - **The key changes, as a new epoch, whenever its user adds or removes a device**, and in a group
    whenever someone leaves or is removed (below). The new key goes only to the devices trusted at
    that moment.
  - **The device is still named**, because the key no longer says which device sealed a message:
    the device id is in the AAD, and the device's ML-DSA-87 key signs the message.
  - **The nonce is never a counter.** Devices that share a key can't share a counter, so two of
    them would repeat a nonce under one key. Use 12 random bytes from the secure generator for each
    message, or derive a key for each message from the epoch key and the message's place.
- **Every encryption carries AAD, on top of the ciphertext.** Each AES-256-GCM call for a message
  passes additional authenticated data (bytes GCM checks but doesn't encrypt) that names its
  context, so a ciphertext moved anywhere else fails to decrypt, even though the server stores and
  relays every message. At least: the label `jessdek/v1/message`, the conversation id, the message
  id, the sending user and device, which field it is (body, caption, reply quote, attachment
  details, reaction, edit…), and for groups the key's generation (it changes when someone leaves,
  see the next bullet). Build it with `encodeFields` (length-prefixed), never by joining strings.
  - The receiver builds the AAD itself from what it expects (the message's routing data it has
    checked), never from bytes the sender or server supplies alongside; any mismatch refuses the
    message.
  - AAD is in addition to, not instead of, the `'message'` kdf context and the ML-DSA-87 signature
    (the signature covers the ciphertext and the same context).
  - **In the same change:** `aes256gcm` gains an AAD parameter on both backends (WebCrypto's
    `additionalData`; `@noble/ciphers` `gcm(key, nonce, aad)`); message code always passes a
    non-empty AAD (a test checks that a message sealed without one, or with another context,
    doesn't open); the 18 skipped Wycheproof vectors with AAD are switched on in `pqc.kat.test.ts`
    on both backends; attack tests move a message ciphertext to another conversation, message id,
    sender, device and field, and each must fail; and `scripts/crypto-canaries.py` gets a break that
    ignores the AAD.
  - Media has none: each transfer's key is already bound to its whole context (§1) and the nonce to
    direction and frame position (`apps/web/src/features/media/secure.ts`), so there is nothing for
    AAD to add there.
  - **As built (the suite only; nothing seals messages yet):** `aes256gcm` takes an optional AAD,
    `messageCipher` a required one, and `messageAad(place)` builds it as `encodeFields(label,
    conversation, message, sender, device, field, position, epoch)`. Position (which attachment) and
    epoch (the key's generation, for every chat, not only groups) are 4 bytes, big-endian.
- **The browser makes the message's id**, so it can be in the AAD and the signature before the
  server sees the message: `m_` and 16 random bytes in base64url (`apps/web/src/lib/messageId.ts`).
  The server checks the format, returns the stored message when the same one is sent again under its
  id, and refuses a taken id for anything else (`apps/server/src/services/messages.ts`,
  `test/messageIds.attacks.test.ts`). Once messages are sealed, "the same" must compare the sealed
  bytes (done in step 5, below).
- **Epoch keys, as built (step 3; nothing is sent under them yet):**
  - **The key** is 32 random bytes, per member, chat and epoch. One of the member's devices makes it
    (`makeEpoch` in `apps/web/src/features/messages/epochKeys.ts`) and seals it to every recipient
    device: each member's devices that this browser trusts and that have a KEM key, its own included
    (`kemKeysOf`). An **envelope** (1725 bytes) is the KEM ciphertext to that device's key, 12
    random nonce bytes, and the key under AES-256-GCM (`messageCipher`) with the wrapping key
    `kdf('message', shared secret, SHA-384(binding ‖ KEM ciphertext))`. The binding,
    `encodeFields('jessdek/v1/message-envelope', chat, owner, epoch, maker device, recipient user,
    recipient device)`, is also the AAD.
  - **The announcement** is signed once by the device that made the key (ML-DSA-87, `'message'`
    context): `encodeFields('jessdek/v1/message-epoch', chat, owner, epoch, maker device, issued at,
    commitment, [user, device, SHA-384(envelope)]…)`. The **commitment** is `kdf('message', key,
    encodeFields('jessdek/v1/message-epoch-commit', chat, owner, epoch))`, so every member gets the
    same key for an epoch (AES-GCM isn't key-committing). Every payload signed, or derived from, in
    the `'message'` context starts with its own label, so none can pass for another.
  - **A receiver** (`openEpoch`; `epochKey` in `epochs.ts`) checks, in this order: the maker is a
    device this browser trusts as the owner's own (`keyFor(owner, maker)`, never a key the server
    sends), the signature, that the announcement names exactly the chat, owner, epoch and maker it
    asked for, that it lists this device with the hash of the envelope it got, that the envelope
    opens, and that the key matches the commitment. Opened keys stay in memory for the page and are
    wiped at sign-out; a refusal is kept until trust changes here, so an epoch from a pending
    device opens once it's approved.
  - **Sending** (`sendingEpoch`) uses the latest ready epoch while it was sealed to exactly the
    devices this browser would seal to now, and otherwise makes the next one. That runs under a
    Web Lock per user and chat (two tabs are one device), and the server's unique (chat, member,
    number) makes a device that loses a race take the winner's epoch. Step 7 adds the remaining
    rotation rules (below).
  - **The server** (`apps/server/src/services/epochs.ts`; tables `KeyEpoch`, `KeyEnvelope`) stamps
    the maker as the session's own device, and checks membership, the next number, exact sizes
    (4627-byte signature, 1725-byte envelopes, an announcement of at most 40 KiB), and that every
    recipient is an active device, with a KEM key, of a member (at most 256). Envelopes arrive in
    batches of 16 (a request body is at most 64 KiB), only from the device that made the epoch,
    only for devices it listed, and once each; the epoch is *ready* when all are in. Only members
    read an epoch, and each device gets only its own envelope.
  - Tests: `features/messages/epochKeys.attacks.test.ts` and `epochs.attacks.test.ts` (web),
    `test/epochs.attacks.test.ts` (server), and 16 canaries.
- **Sealing a message, as built (step 4; nothing sends sealed messages yet, steps 5 and 6 wire it
  in):** `apps/web/src/features/messages/seal.ts` and `payload.ts`.
  - **Payloads** are a format byte (1), the fields with `encodeFields`, then zeros up to the next
    multiple of 256 bytes (the user's decision, 2026-12-16). A body holds the text, the sender's
    clock and this device's count of its messages in the chat (`seq`, so a dropped message can be
    spotted later); each attachment's details hold its type, name, size in pixels, duration and
    hashes. Decoding is strict: a known version, a whole number of steps, valid UTF-8, nothing but
    zeros after the fields. Up to 229 bytes of text seal to 284 bytes.
  - **The message key** is `kdf('message', E, encodeFields('jessdek/v1/message-key', chat, sender,
    epoch, message id))`, one per message. Every part also gets 12 random nonce bytes, and is
    sealed with `messageCipher` under its own AAD (`messageAad`: field `body` at position 0, or
    `attachment` at its position). A sealed part is nonce ‖ ciphertext ‖ tag.
  - **The signature** (the sending device's ML-DSA-87 key, `'message'` context) is over
    `encodeFields('jessdek/v1/message-signed', chat, id, sender, device, epoch, reply link, sealed
    body, [kind, size, poster size, sealed details]…)`: everything the server stores about the
    message but its time. `replyToId` stays plain routing data (the user's decision, 2026-12-16)
    and is signed. Each file's kind and sizes stay plain for the server's limits, and are signed.
  - **Opening** (`openMessage`) refuses an untrusted sender first, then checks the signature
    against the trust store's key for the sending device, then opens each part under the AAD
    rebuilt from the place the receiver checked, then decodes; each failure has its own code.
  - Tests: `features/messages/seal.attacks.test.ts`, and 8 canaries.
- **What the server stores and checks, as built (step 5):**
  - **A message row** keeps routing data in the clear: id, chat, sender, time, the reply link
    (`replyToId`, the user's decision), the **sending device** (`senderDeviceId`, stamped from the
    session via `sessionDevice`, never read from the request: the schema has no argument for it)
    and the **epoch** (`epochId`, which key it's sealed under). Two byte columns hold what it can't
    read: `sealedBody` and the 4627-byte `signature`. `body` is gone. An **attachment row** keeps
    kind, size and poster size (plain, signed, limited by the server) and one `sealed` column for
    everything else about the file; name, type, size in pixels, duration, hashes and preview are gone.
    GraphQL `Message` exposes `senderDeviceId`, `epoch` (the number), `sealedBody` and `signature`
    in base64; `Attachment` exposes `kind`, `size`, `posterSize` and `sealed`.
  - **`sendMessage(id, conversationId, epoch, sealedBody, signature, attachments[{kind, size,
    posterSize, sealed}], replyToId)`** checks, besides membership, blocks, message requests (one
    message, no files, no reply) and rate limits as before: the session has a device; the epoch is
    **this sender's own** key for **this chat** (looked up by session user, chat and number), is
    **ready**, and lists the **session's device** among its recipients; the signature is exactly 4627
    bytes; every sealed part is canonical base64 of 12 + 256·n + 16 bytes (284 or more; a body at
    most 16 KiB + 28, a file's details at most 4 KiB + 28); a video has a poster size within the
    limit and a photo has none; the kind, size and count limits are as before. It can't check a
    signature or open anything. Step 7 adds: the epoch is the sender's *latest* ready one.
  - **"The same message again"** (retry, double tap) means the same chat, sender, device, epoch,
    sealed body, signature, reply link and files (kind, sizes, sealed bytes, in order); anything
    else under a taken id is refused with one answer that says nothing about whose it is.
  - **Moved to the receiver** (step 6 applies them to what it decrypts, as untrusted input): text
    length (4000) and emptiness, file-name cleaning, the MIME allow-lists, digest format (SHA-384
    only for new files), size in pixels, duration and thumbhash. They're kept as exported zod
    schemas in `apps/server/src/services/messageRules.ts`, with their cases in
    `test/messageRules.test.ts`, which `apps/web/src/features/messages/rules.ts` ports (the web
    app has no zod). Nothing on the server calls them.
  - **`MediaRequested` has no `digest`**: the server no longer has it. The holder finds the file by
    attachment id from its own opened copy of the message (step 6: `messages/files.ts`), and the
    requester checks the hash from its own copy, as now. The relay's budget uses the plain `size`
    and `posterSize`. A request carries the part wanted (`FILE` or `POSTER`), and the holder answers
    a `POSTER` request with the video's poster hash, never the file's (a canary breaks this).
  - **The migration deletes every existing message** (and with them their attachments' details and
    reactions), because a plaintext row can't be sealed by a server that holds no keys and the new
    columns are NOT NULL. It also reopens any message request whose one message it deleted, so the
    sender can send it again. Chats, members and invites stay. The user chose this on 2026-12-16
    (plan decision 2, "delete them in the migration"). The demo seed (`prisma/seed.ts`) stores
    random bytes of a valid shape under stand-in devices and keys: its chats, order, replies and
    reactions are real, its text isn't there to read.
  - Tests: `test/messages.attacks.test.ts` (the checks above), `messageIds.attacks.test.ts` (the
    same-message rule over every stored field), `api.test.ts` ("never stores media bytes" lists
    the Bytes columns by name, now including `Message.sealedBody`, `Message.signature` and
    `Attachment.sealed`), and 22 canaries ("Message ids:" and "Messages:" on the server). Every
    server test that sends a message sends a stand-in sealed one through `Client.send` in
    `test/helpers.ts` (a device with a KEM key and a ready epoch, made on the first send).
- **Opening and sending, as built (step 6):**
  - **One way to read a message.** `apps/web/src/features/messages/open.ts` (`openStored`, the
    `useShown` hooks) is the only code that turns a stored message into text or file details; the
    chat, the chat list, request previews, quotes, the reply bar, reaction previews and media
    requests all read through it. A message goes through five checks in this order and stops at the
    first that fails: **(1)** its sending device is one this browser trusts (`historyKeyFor`);
    **(2)** its signature is right for the place this browser asked for, **before** any key is
    fetched or anything decrypted, so a forgery stops there; **(3)** this device has the epoch key
    (`epochKey`: its envelope, checked against the announcement); **(4)** it opens under the AAD
    rebuilt from that place (the chat the caller asked for, the row's id, sender, device and epoch,
    never bytes that came with the message); **(5)** what came out passes the rules the server used
    to apply (`rules.ts`: text at most 4000 characters, a file's hash, type, size in pixels,
    duration and preview; names made safe), because a sender can seal anything. A photo that carries
    a duration or a poster, and a message with no text and no files, are refused as well.
  - **What a person sees instead of a message** it can't show: *Approve Bob's new device to read
    this* (the sender's device, or the one that made its key, waits for approval here, and only
    then: an unknown, refused or changed device can't be approved, so it never says this; shown the
    moment it is approved: refusals that can pass are forgotten when trust changes), *Sent from a
    device that's no longer signed in* (one of your own devices sent it or made its key, was removed
    before this browser saw it, and your founding device hasn't handed its key down, below), *Sent
    before this device was set up* (no envelope was ever sealed to this device), *Couldn't be
    verified* (no trusted key, bad signature, no epoch key, doesn't open) and *Couldn't be shown*
    (it checked out but isn't a valid message; never looked at again). The words come from why
    there was no key (`standingOf` in trust.ts); they never make a key trusted. Results are kept in memory per page load, keyed by
    everything the row says (so a row changed under the same id is checked again), and forgotten at
    sign-out. A message this browser sealed itself is remembered as sent, but only when the server
    stored exactly the bytes it made.
  - **`historyKeyFor`** (trust store) answers for a device this browser **trusted**, **even after it
    was removed**: a contact who signs out has no listed devices, and without this their whole history
    would stop verifying. It never answers for a device that is pending, rejected, unknown or whose
    key changed, and a removed device is still refused for everything new (`keyFor`, `kemKeyFor`).
    Epochs are checked the same way (`epochs.ts` uses it), since the device that made an epoch may
    be gone. A device whose browser never saw it before it was removed has no kept key here, so its
    messages read *Couldn't be verified* (the cost of a new browser), unless it was one of your own
    devices and your founding device hands its key down (below).
  - **Off the main thread.** Checking the signature (about 3 ms) and opening run in a module worker
    (`openWorker.ts`, `opener.ts`), which gets the stored bytes, the place and the keys in each
    request, keeps nothing and clears the epoch key it was handed; without Worker support it is the
    same code on the main thread. The suite and the worker load right after sign-in (`startDevices`),
    never at first paint. The first page of a chat is drawn once every message on it has an answer
    (or after 2 s), so the list doesn't reflow as thirty messages fill in.
  - **Sending** (`messages/send.ts`): the browser makes this user's key for the chat (`sendingEpoch`),
    the next number for this device in this chat (`nextMessageSeq`, kept in IndexedDB beside the
    device key, gone at sign-out), seals the body and each file, signs, and sends base64. **A message
    is sealed once**: the bytes are kept under its id, and Retry or pressing Send again sends those
    same bytes, so no (key, nonce) pair is used twice and the server's "same message again" rule
    (which compares sealed bytes) answers with the stored one. Nothing in a request is plaintext.
  - **Media requests**: the holder reads the hash from its opened copy of the message; for a message
    it hasn't opened it fetches it with `messageOfAttachment(attachmentId)` (members only, and a
    missing attachment answers like a non-member), opens it for the chat the request names, and
    answers only if the file is a file of *that* chat.
  - **The quoted message and the reaction preview** carry `replyToId` too (`Message.replyToId`,
    plain routing data like the reply link), because the signature covers it and a quote can't be
    checked without it.
  - **Not done here:** reactions were still plain at this step (done in step 8, below); old devices'
    history (done in step 11, below). Rotation is step 7, below.
  - Tests: `features/messages/open.attacks.test.ts` (a device that isn't trusted or is waiting for
    approval; a forged or altered message, with no key fetched; a message moved to another chat, id,
    sender, device or epoch; a changed reply link; a replay under a new id; no envelope; content
    that breaks the rules; the kept answers), `openWorker.test.ts`, `rules.test.ts`, `send.test.ts`,
    `files.test.ts`, `trust.test.ts` (`historyKeyFor`), the server's `messageOfAttachment` tests, the
    browser tests in `e2e/tests` (every chat test now sends and opens real sealed messages), and 27
    canaries ("Open:", "History:", "Rules:", "Send:", "Media:", "Messages: the message of any…").
- **Groups get a new key whenever someone leaves or is removed**, so former members can't read
  what comes after: every remaining member's key changes, since the one who left held them all.
- **Rotation, as built (step 7):**
  - **One rule.** An epoch belongs to one exact set of recipient devices: the chat's members, each
    one's devices that this browser trusts and that have a KEM key, this device included. Before
    every send the sending device compares that set, as it is now, with its latest epoch's, and any
    difference means a new epoch with the next number (`sendingEpoch` in `messages/epochs.ts`).
    Rotation is lazy: it happens on the next send, so a quiet chat costs nothing. The one rule
    covers: someone leaves or is removed; someone joins (they can't open anything from before:
    no earlier epoch has an envelope for their devices); a recipient's device is removed or its
    session ends; a device is approved here; a device is rejected here or its key changes
    (`kemKeysOf` leaves out anything pending, rejected, changed or removed).
  - **A recipient removing a device changes every sender's key** in that chat, on each sender's next
    send (the user's decision, 2026-12-16): the removed device holds all their earlier keys, and it
    is the same rule, since the recipient set changed.
  - **The members come from the server at the moment of sending** (`myKeyEpoch.members`), never
    the chat as the page last loaded it, so someone removed a moment ago is already left out. The
    server is trusted for who is in a chat, as it is everywhere else.
  - **Devices are checked against the server's list at every send, by id** (`myKeyEpoch.devices`:
    per member, the ids of their devices that could be recipients now). The browser fetches
    someone's devices (keys and all) only when that list differs from what it holds, or the first
    time (`syncDevices` in `devices/trust.ts`). A steady chat fetches nobody's devices on a send,
    however big; a device added or removed is seen on the very next send, with no throttle. The ids
    change nothing on their own: the browser seals only to keys it fetched, checked and trusts.
  - **One epoch reaches at most 256 devices**, so a group has at most 64 people, members and open
    invites together (4 devices each; `MAX_GROUP_MEMBERS`, the user's decision, 2026-12-16). The
    server checks it when inviting and, under a row lock, when someone joins, so groups from before
    the cap can't grow past it either. A chat over 256 devices anyway (people with many browsers)
    can't send, and says why: "This chat has N devices, and a key can reach at most 256…".
  - **How fast epochs may be made:** at most 60 per user per chat, and 60 × 256 envelopes per user
    across all chats, per 10 minutes (`createKeyEpoch`). Storage is what the limit protects, and an
    epoch costs one envelope per device, so small chats can rotate hundreds of times while a full
    group can rotate 60. Honest rotation is at most one epoch per message sent, and only two
    devices trading epochs on nearly every message come near the per-chat limit.
  - **Limits on one key** (the user's defaults, 2026-12-16): a new epoch once the latest is a week old
    by its signed time (`issuedAt`), or once 1000 messages are stored under it from all of this
    user's devices together (`myKeyEpoch.sent`, the server's count). An epoch stamped more than a
    day ahead of this device's clock counts as used up, so a wrong clock or a made-up time can't
    keep one key for good. These bound what one leaked epoch key exposes.
  - **The server takes a message only under the sender's latest ready epoch.** Anything under an
    older one is refused (`CONFLICT`, `reason: STALE_EPOCH`), except the same message again when it
    was already stored (the "same message" rule runs first). The sending browser then seals the
    message again under a newer key, with the same id, time and number (`sendSealed` in
    `messages/send.ts`, at most twice), and never sends the refused bytes again. Every attempt,
    retries included, first brings the key up to date, so a message sealed before someone was
    removed and sent after goes under the new key, or not at all. A new key makes a new message key,
    so no (key, nonce) pair repeats.
  - **The server's part, besides:** only members read an epoch, and a removed device, or one whose
    session ended, gets no envelope, even for an epoch that was sealed to it. The cryptography
    doesn't rely on either: the browsers never seal to such devices.
  - **Known cost: two of one user's devices can trade epochs.** Trust decisions aren't synced
    between a user's devices, so the phone may have approved a device the laptop hasn't. Each then
    sees the other's latest epoch as sealed to the wrong set, and each send from the other device
    makes a new epoch. That costs envelopes (and counts against the limits above), never a
    message: every epoch opens on every device it was sealed to. It stops when both make
    the same decisions. Accepted by the user (2026-12-16) rather than building trust syncing; a test
    shows it (`epochs.attacks.test.ts`).
  - **What a new device sees:** messages sent while it waits for approval aren't sealed to it, so it
    shows *Sent before this device was set up* for them (step 11, below, fills that gap once one of
    the account's own other devices is online and approved). The chat's
    banner says so: "Messages, photos and videos won't go to it until you approve."
  - **Clocks:** the week is measured on each device's own clock against the signed `issuedAt`. A
    device whose clock is up to a day behind may use another device's key up to that much past the
    week; a clock further off only makes new epochs sooner. Neither loses a message.
  - Tests: `features/messages/epochs.attacks.test.ts` ("rotation"), `send.test.ts` (a replaced key),
    `devices/trust.test.ts` (`kemKeysOf`, `syncDevices`), the server's `messages.attacks.test.ts`
    (an older key), `epochs.attacks.test.ts` (members, counts, device ids, limits, a removed device)
    and `requests.test.ts` (the group cap), and 12 canaries ("Rotation:") and 10 ("Scale:").
- **Reactions, as built (step 8):**
  - **A reaction is sealed like a message.** The emoji is padded to 256 bytes (`payload.ts`), so every
    sealed reaction is 284 bytes, whichever emoji it is, and sealed with AES-256-GCM under the
    reactor's own epoch key for the chat. The **reaction key** is `kdf('message', E,
    encodeFields('jessdek/v1/reaction-key', chat, reactor, epoch, message id, reaction id))`; the
    browser makes a new reaction id (`r_` and 16 random bytes) for every change of reaction, so no
    two reactions share a key. The **AAD** is `messageAad` with the field `reaction`: the chat, the
    message reacted to, the reactor and their device, the epoch. The reacting device **signs**
    (ML-DSA-87, `'message'` context) over `encodeFields('jessdek/v1/reaction-signed', chat, message
    id, reaction id, reactor, device, epoch, sealed emoji)`. Every payload in the `'message'` context
    starts with its own label, so a reaction's key or signature can never pass for a message's.
    Code: `messages/reactionSeal.ts`.
  - **The server keeps who, which message and when in the clear** (it routes reactions, keeps one
    per person, and picks the chat list's newest), plus the reacting device (stamped from the
    session, never named by the request), the epoch, the reaction id and the two byte columns it
    can't read. It checks what it can see: membership, no message request, no block in a direct
    chat, the rate limit (40 changes per 10 seconds), the epoch (the reactor's own, ready, sealed to
    this session's device, and their latest ready one: `STALE_EPOCH` otherwise, as for messages),
    and exact shapes (reaction id, 284 sealed bytes, 4627 signature bytes). It never checks the
    signature or the emoji. The same reaction again changes nothing; a reaction id already used for
    anything else is refused. Removing a reaction is a plain delete (`react(messageId, null)`).
  - **The migration deletes every existing reaction** (`20261216150000_sealed_reactions`): a plain
    emoji can't be sealed by a server that holds no keys. Messages, chats and members stay. The
    user chose this on 2026-12-16, as for messages in step 5.
  - **Opening goes through `open.ts`** (`openReaction`, `useShownReactions`) with the same five
    checks as a message, in the same order: a trusted reacting device, its signature (before any key
    is fetched), the reactor's epoch key, the seal opens (the chat and message come from where the
    reaction is shown, never from the reaction), and what opens is one fully-qualified RGI emoji
    (`checkEmoji` in `rules.ts`: a reactor can seal anything). A reaction that fails any check is
    **left out, not shown as an error**, and appears once it can be opened (a device approved here,
    say): the user's decision, 2026-12-16.
  - **Sending** (`messages/sendReaction.ts`, `chat/reactions/useReact.ts`): the reactor's current
    key comes from `sendingEpoch`, so every rotation rule of step 7 applies. The chip changes at
    once from what you picked (`pending.ts`) while the key and signature are made; if the server
    answers `STALE_EPOCH` the reaction is sealed again under the newer key (same reaction id, at
    most twice); any other refusal brings the stored reactions back and shows a toast. Changes to
    one message go out in the order picked. This browser remembers what it sealed (the same as for
    messages), so it needn't open its own reaction.
  - **The chat list** opens the newest reaction too (`reactionPreviewText`): "Bob reacted ❤️ to
    “see you at 7”". If the reaction can't be opened here, the line falls back to the last
    message's (the user's decision, 2026-12-16). The reacted-to message is opened like any message.
  - Tests: `features/messages/reactions.attacks.test.ts` (a reaction moved to another message, chat,
    reactor, device or epoch; a forged or altered one; an untrusted or waiting device; a sealed
    non-emoji; a replayed one under a new id) and the server's `test/reactions.attacks.test.ts`, the
    UI's `reactions.test.ts`, `reactionText.test.ts` and `cacheUpdates.test.ts`, the browser tests in
    `e2e/tests`, and the "Reactions:" canaries. **The canaries haven't been run** (they run once,
    after step 11).
- **The switch-over, as built (step 9):** the release that makes the server hold no message content.
  - **No plaintext is left anywhere.** Step 5's migration dropped `Message.body` and every plaintext
    attachment column, wiping old messages; step 8's dropped `Reaction.emoji`, wiping old reactions.
    The schema, the live database and `prisma/seed.ts` hold content only as sealed bytes (routing
    data — ids, senders, times, the reply link, the sending device, the epoch — stays in the clear).
    Server code reads no message text: chat-list and request previews are built in the browser by
    opening the newest message (`open.ts`), there is no report feature that sends a message's text
    (Roulette has one since, for its own chats only: §5), and request bodies are never logged (production disables request logging; nothing logs a body).
    An audit of every table, column, resolver, subscription payload, preview path and the media
    relay found no plaintext, and `api.test.ts` ("never stores media bytes") lists every `Bytes`
    column by name so a new one fails the test.
  - **A tab from the release before encryption is told to reload.** Its old request
    (`sendMessage` with a plaintext `body`, `react` with a plain `emoji`) fails GraphQL validation
    against the new schema, and its old code shows `graphQLErrors[0].message`. The server rewrites
    that failure for the two message-sending fields to *"jessDek was updated. Reload the page to
    keep chatting."* with the code `OUTDATED_CLIENT` (`apps/server/src/outdated.ts`, wired in
    `app.ts` for HTTP and the WebSocket), and the new client turns that code into the same
    "Please reload" banner as a media handshake version mismatch (`lib/outdated.ts`, `apollo.ts`,
    `OutdatedBanner`). A validation error still means nothing runs, so a plaintext `body` in any
    shape is refused and stores nothing (`messages.attacks.test.ts`, `reactions.attacks.test.ts`,
    `realtime.test.ts`).
  - **The proof a person can read: `e2e/tests/plaintext.spec.ts`.** Two browsers chat; a unique
    random string goes out as a message, as the text of a reply's quote and as a photo's file name,
    and an unusual emoji as a reaction; the test then dumps every column of every table through
    Postgres (text as UTF-8, `bytea` as base64 and as escape-encoded bytes) and every WebSocket
    frame either way, and asserts none of it appears. Chromium and Firefox both run it.
  - **What the server still sees** (metadata it needs to route, and that HTTPS protects in transit;
    message *contents* are not in this list): who is in each chat; who sent to which chat and when;
    each message's size rounded up to 256-byte steps (the sealed parts are padded); the reply link
    (`replyToId`, the user's decision); who reacted to which message and when (but not with what);
    group names and chat themes; every device id and public key; and typing and presence.
- **History on a new device, as built (step 11):** a browser you sign in on wasn't sealed the older
  epochs, so on its own it reads nothing of the past. One of the account's own online devices that
  holds an epoch key re-wraps it for the new device: a *history envelope*, the usual KEM wrap under
  the binding `jessdek/v1/message-history` (chat, owner, epoch, the epoch's maker, the answering
  device and the recipient), with the answering device's ML-DSA-87 signature over
  `jessdek/v1/message-history-signed`. The new device accepts one only from **one of its own trusted
  devices** (the trust store's `historyKeyFor` for its own account), and checks the recovered key
  against the **commitment the epoch's maker signed** (`matchesCommitment`), so neither the server
  nor a lying helper can substitute a key. It is live and peer-routed (`apps/server/src/services/history.ts`):
  `requestHistory` fans the question out to the asking user's *own other* online tabs, and
  `sendHistory` passes the signed answer back to the asker; the server checks membership, that only
  the asker's own devices answer and only the request they were asked, and the exact envelope
  (1725) and signature (4627) shapes — it holds no key and can read none of it. With a single
  browser and a sign-out there is no other device to answer, so that history stays unreadable ("Sent
  before this device was set up"), as photos behave after a sign-out. Code: `epochKeys.ts`
  (`sealHistoryEnvelope`, `openHistoryEnvelope`, `matchesCommitment`, `verifyAnnouncement`), and
  `epochs.ts` (the fallback when there's no envelope of one's own, `onHistoryRequested` /
  `onHistoryOffered`). Tests: `epochKeys.history.test.ts`, `epochs.attacks.test.ts` ("history"), the
  server's `test/history.attacks.test.ts`, and `e2e/tests/history.spec.ts` (Chromium and Firefox).
- **Removed devices on a new device, as built (2026-12-19):** a browser you sign in on after another
  of your browsers was removed never saw that browser's signing key. Everything that browser signed
  then fails check 1 (its messages), and so does every epoch it made, including the ones your other
  devices went on sending under (an account's devices share one epoch per chat while its
  recipients stay the same). Approving can't help: approval only covers devices the server lists.
  - **The founding device hands the key down** (the user's decision, 2026-12-19). The *founding
    device* is the oldest device of the account the server lists (by registration time) among those
    this browser trusts, never removed or changed (`foundingDevice` in trust.ts). When it is
    removed, the next oldest takes over, and only what that one knew can be handed down: losing the
    device that knew a key loses what it signed, by design.
  - **How.** A reader that meets one of its own account's devices it never saw, and that the server
    no longer lists (`standingOf` says `signed-out`), asks its own other online tabs about it
    (`vouchedKeyFor` in `devices/vouch.ts`; `requestDeviceVouch`). The founding device answers only
    a device of its own account it trusts, and only about a removed device it trusted, never
    changed, with a removal time (`handDown`): it signs a *vouch*, in the `'message'` context under
    its own label `jessdek/v1/device-vouch`, over the account, the removed device's id and signing
    key, when it saw it removed, its own device id and the asker's (`vouchStatement`). The asker
    takes it only if the signature checks out against the key its own trust store keeps for the
    answering device (`keyFor`: trusted, listed, never changed), that device is the founding device
    by its own store, the device vouched for is unknown here (a known device is never overwritten,
    whatever its state), no device here already holds that key, and the removal time isn't more
    than `REMOVAL_SLACK_MS` ahead of its clock (`applyVouch`). The key is then kept as **trusted and
    removed**, at the founding device's removal time (never later than now): `historyKeyFor` answers
    for what it signed before then, `removedSince` still refuses what it signed after (plus the
    slack), and `keyFor`, `kemKeyFor` and `kemKeysOf` refuse it for anything new. A device known
    only from a vouch stays removed even if the server lists it again. Once the key is in, the
    epochs it made open as usual, by envelope or by history (step 11).
  - **The server only routes** (`apps/server/src/services/vouch.ts`): only a device of the asker's
    own account that has been removed may be asked about; the question goes to the asker's own
    other tabs; only those may answer, only the request they were asked, and only exact shapes (a
    2592-byte key, a 4627-byte signature, a time as digits). It stamps who answered. Like history,
    it is live and in memory: the founding device has to be online when the new one asks; with no
    answer within 4 s the message reads *Sent from a device that's no longer signed in*, and is
    looked at again a minute later or after a trust change.
  - **What it trusts:** the founding device as this browser sees it. That device was itself trusted
    on first look (or approved, or compared), so a vouch adds no new root of trust: whoever controls
    a trusted device of yours can already sign messages as you. What it adds is reach: a stolen
    founding device can put a made-up "removed device" key into a new browser's history, but only
    for your own account, never for a device that browser knows, and nothing it vouches for is
    ever used to send or to encrypt to.
  - Tests: `devices/trust.test.ts` (who the founder is, what `applyVouch` takes and refuses,
    `standingOf`, a handed-down key for history only), `devices/vouch.test.ts` (real signatures:
    a forged, swapped, replayed or untrusted answer; who the founder answers),
    `messages/open.attacks.test.ts` and `epochs.attacks.test.ts` (the words on screen, a
    handed-down key opening what the removed device signed and nothing it didn't, the removal
    time), the server's `test/vouch.attacks.test.ts`, and the "Vouch:" canaries (**not run yet**).
- **Server features that read message text move into the browser** (chat-list previews, request
  previews, anything else that reads a body today). As built in step 6: the server sends the newest
  sealed message, and the browser opens it.

## 4. Known limits

- **Roulette has no check against a server in the middle.** Its handshake is unsigned (§5), so a
  malicious server could run one handshake with each of two strangers and read, or change, everything
  they say. Neither would see a sign of it. Elsewhere jessDek has this gap only the first time two
  people see each other's devices, and there they can compare codes; in Roulette there is nothing to
  compare. An honest server, or anyone recording the traffic (now or with a quantum computer later),
  can read nothing.
- **A removed device's seed, with a dishonest server, can still pass off backdated content.** A
  removed device's key stays good for its history (`historyKeyFor`), so a contact's old messages
  keep verifying after they sign out. To stop its seed being used for new content, each browser
  keeps when it first saw the device gone (`removedSince`), and refuses an epoch announced, or a
  message stamped, more than an hour after that (`REMOVAL_SLACK_MS`, for clocks that run ahead).
  Those times are signed by the device itself, so whoever holds its seed can sign an earlier
  time, and a dishonest server can deliver such a message; it then shows among that person's
  older messages. Telling them apart would need a time the server can't choose (a signed
  checkpoint from another of their devices, say); not built. Reactions carry no signed time and
  aren't checked this way.
- **Trust on first look.** The devices a person has when a browser first looks at them (when a chat
  with them opens) are trusted without a check, so a server that was already malicious at that
  moment could slip in a device of its own then. Comparing codes (card, Group info) is the check,
  and nothing makes anyone do it. Every device added later is held back until approved. A person
  with no device at that moment counts as looked at too, so their first device later shows up as a
  banner rather than being trusted quietly. A device whose codes were compared in Compare code is
  marked *verified* (`verify`; a plain Approve doesn't), and Settings → Your devices has an "Approve
  every device myself" switch (`setStrict`) under which first look trusts nothing. This is the
  chosen default (CNSA_PLAN.md §1): without an in-person check, such as scanning a QR code on an
  already trusted device, trusting on first use is the most that can be done without making
  approval a chore.
- **The device keys' seeds can be read by script on the page** (browsers have no ML-DSA or ML-KEM
  in WebCrypto, so neither can be a non-extractable key). This covers the KEM seed too: whoever
  copies it can decrypt what is encrypted to that device. Script injected into the page could read the chats anyway.
  **Decision (2026-12-06): accepted until WebCrypto has ML-DSA**, the same path as §1. Encrypting the
  seed under a WebCrypto AES key now was rejected (any script on the page can use that key too), and
  so was a PIN or passphrase on every visit (a chore). When WebCrypto ships ML-DSA-87 (§1, "Checking
  for WebCrypto support"), the key becomes non-extractable in IndexedDB: that stops copying the key,
  not its live use, since script on the open page could still ask it to sign.
- **A browser whose session ended while no tab was open** keeps that account's device seed, photos
  and videos on disk: opening it again just shows the sign-in screen. The server already refuses
  that device, and the same account signing in there replaces the key. Only an open tab (or signing
  out) wipes them.
- **The pepper only helps if it stays apart from the database.** If an attacker gets both, it is
  argon2id alone. Back the pepper up with the database: without it nobody can sign in. A different
  pepper stops the server at startup rather than locking everyone out; docs/self-hosting/README.md,
  "Rotating the pepper", says how to change it.
- **Plain HTTP is insecure.** The page's own code arrives unauthenticated there, so anyone on the
  path can swap in code that reads everything. Encryption on plain HTTP only stops passive
  recording. Serve jessDek over HTTPS. The app says so on every plain-HTTP page, never silently:
  a warning above the sign-in and sign-up forms, and a banner that stays across the top of the app
  (neither can be dismissed). They show exactly when `window.isSecureContext` is false (plain HTTP
  on any address but `localhost` and `127.0.0.1`); the rule is `isInsecureContext()` in
  `apps/web/src/lib/insecure.ts`.
- Plain-HTTP pages also have no WebCrypto, so they encrypt with the JavaScript AES, about 20×
  slower.
- **Constant time is assumed, not tested.** Sign-in timing is tested (a missing account answers as
  slowly as a wrong password). The primitives' own timing isn't: a JavaScript engine's JIT and
  garbage collector add far more noise than any key-dependent difference, so a timing test run from
  JavaScript would pass whatever the code did. WebCrypto's AES-GCM is the browser's native code; the
  noble libraries aim for constant-time algorithms but say themselves that JavaScript can't promise
  it.

## 5. Roulette: a key per match, unsigned

Roulette pairs two strangers for one live chat. It is a third job beside
media and messages, with its own rules. Where it departs from §3, that is a decision, not an oversight:

- **Decision (the user's, 2026-12-23): the handshake is not signed.** §3 says every message is signed by
  a device key. Guests have none, and a member's signature would hand a stranger that member's long-lived
  public key, the same one their contacts see, which could later be tied to their account. A throwaway
  signing key per match was rejected: nobody could tell whose it is, so it would stop nothing. The cost is
  the first known limit in §4.
- **Decision (the user's, 2026-12-23): the nonce is a counter.** §3 bans counters for messages because
  several devices share a message key and can't share a count. A Roulette key is held by exactly two
  browsers, is made for one match and never stored, and each side counts in its own direction, so no
  (key, nonce) pair can repeat. It is the media pattern (§1).

The rules:

- **Same suite, own context.** `kem`, `kdf('roulette', …)` (never `'media'` or `'message'`),
  `transcriptHash`, `messageCipher` (so nothing can be sealed without AAD) and `encodeFields`, all from
  `apps/web/src/lib/pqc.ts`. `'roulette'` is not a signing context: nothing in Roulette is signed.
- **Handshake (version 1).** Seat a is whoever waited longer.
  - a → b: HELLO, `0x01 ‖ version ‖ KEM public key` (1667 bytes), from a key pair made for this match.
  - b → a: ACCEPT, `0x02 ‖ version ‖ KEM ciphertext` (1667 bytes).
  - Both: the key is `kdf('roulette', shared secret, SHA-384(binding ‖ HELLO ‖ ACCEPT))`, with the binding
    `encodeFields('jessdek/v1/roulette', match id)` and both frames whole.
  - a → b: one sealed `ready` frame. If it opens, b knows both hold the same key; a knows it from the
    first frame b seals.
- **Its own version number** (`ROULETTE_VERSION`), starting at 1. Bump it on any change to the frames, the
  payload or the key derivation; never reset or reuse a number, and never touch the media
  `HANDSHAKE_VERSION` for it. The first two bytes, tag ‖ version, keep their meaning in every version: b
  answers another version's HELLO with the 2-byte notice ACCEPT ‖ its version, both sides give up, and the
  side with the lower number is asked to reload. As in §1, the notice proves nothing and grants nothing.
- **Frames.** After the handshake every frame is `messageCipher` under the match's key. The nonce is the
  sender's seat (1 for a, 2 for b), three zero bytes and a 64-bit counter from 0. The AAD is
  `encodeFields('jessdek/v1/roulette-frame', match id, sender's seat, counter)`. Neither is sent: the
  receiver builds both from what it expects next, so a frame that was altered, replayed, reordered,
  dropped, sent back to its sender or moved to another match doesn't open, and the chat ends there.
- **Payload.** `encodePadded([kind, body])` (§3, step 4), where the kind is `ready`, `text`, `typing` or
  `game`: at most 1536 bytes, in 256-byte steps. The receiver treats what opens as untrusted input: a
  known kind, text of 1 to 500 characters (UTF-16 units), shown as plain text and never as a link.
- **Minigames** hide simultaneous picks with a commitment: SHA-384 of
  `encodeFields('jessdek/v1/roulette-commit', match id, game id, round, seat, pick, salt)` with 32 random
  bytes of salt, revealed only once both commitments are in. The seat is inside so a copied commitment
  can't be opened as one's own.
- **Nothing is kept.** The key pair, the key and the messages live in the page's memory and go when the
  chat ends. The server forwards frames without reading, logging or storing them.
- **What the server sees:** who was paired with whom (account or guest pass, and address), when, and each
  frame's time and size in 256-byte steps. Not the text, not that a game is being played.
- **The one exception is a report.** Someone who reports a chat may attach their own copy of its last 20
  messages. It is sent in the clear, on purpose, for whoever runs the site to read; it is deleted after
  30 days; and nothing proves it is genuine. It is the only message text the server ever holds.
- **Guest passes** are a JWT (HMAC-SHA-256, `JWT_SECRET`) holding a random guest id, for the audience
  `jessdek-guest`, for 24 hours. They have no `sub` or `sid`, so `readSession` refuses them, and the
  guest reader refuses any token without the audience, so neither works as the other.
- **Addresses** in reports and bans are HMAC-SHA-384 under a key derived from the pepper (HKDF-SHA-384,
  info `jessdek/v1/roulette-address`), because a plain hash of an IPv4 address can be reversed by trying
  them all. IPv6 is cut to its first 64 bits first. Rotating the pepper (docs/self-hosting) changes the
  key, so address bans from before it stop matching.
- **As built (2026-12-23; `ROULETTE_ENABLED` is off by default):** the match's encryption is
  `apps/web/src/features/roulette/session.ts`, the browser's connection `live.ts`, the secret picks
  `games/table.ts`; the page loads them when Start is pressed. On the server: `roulette.ts` (the socket), `services/rouletteQueue.ts`,
  `services/guests.ts`, `services/reports.ts` and `address.ts`.
- **Tests:** `session.attacks.test.ts` (the server as the attacker: altered, replayed, reordered,
  dropped, reflected and moved frames, a bent handshake, another version; the unsigned handshake's
  man in the middle *succeeds* there, marked KNOWN GAP), `games/table.attacks.test.ts` (copied, changed
  and withheld picks), and the server's `guests.attacks.test.ts` (every operation in the schema with only
  a guest pass; a pass as a session and the reverse), `roulette.attacks.test.ts` and
  `reports.attacks.test.ts`. In real browsers (Chromium and Firefox), `e2e/tests/roulette.spec.ts`, and
  `plaintext.spec.ts` searches the whole database and both sockets for a string said in Roulette and finds
  it only once it is reported. The "Roulette" canaries **haven't been run yet**.
