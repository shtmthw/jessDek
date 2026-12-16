<sub>[← jessDek](../../README.md)</sub>

# Security and privacy

What jessDek protects, and how. The full detail is in [CRYPTO.md](../planning/CRYPTO.md) (every cryptographic job), [HARDENING.md](../planning/HARDENING.md) (sessions and abuse limits) and [CNSA_PLAN.md](../planning/CNSA_PLAN.md) (the post-quantum work and the decisions behind it).

## Accounts

- **Passwords** are hashed with argon2id and then encrypted under a key kept outside the database (a *pepper*), so a copy of the database alone can't be cracked. Hosting it? Back the pepper up: see [Self-hosting](../self-hosting/README.md#secrets-the-pepper-and-the-session-secret).
- **Sessions** live in an `httpOnly`, `SameSite=Lax` cookie that names a session the server keeps. A session ends after 30 days without use, when you sign out, or when its device is removed, and ending it works from the server: a copied cookie stops working and the browser's open connections close.
- **Limits.** Sign-ins and sign-ups are rate limited, every input is validated, and every operation checks that you're a member of the chat it touches.

## Devices you trust

Every browser you sign in on has its own ML-DSA-87 device key. When someone you chat with gets a new device, the chat asks you to approve it before messages, photos and videos go to it, and you can compare its code with them first. **Settings → Your devices** lists your own and lets you remove any of them, and you get a notice when your account signs in somewhere new. See [Features](../features/README.md#devices-you-trust).

## Photos and videos

Photos and videos never touch the server's disk or database. They go straight between browsers over WebRTC (or through an in-memory relay when that can't connect), and the two browsers first agree a fresh key with a hybrid post-quantum handshake: ML-KEM-1024 from CNSA 2.0 and P-384 from CNSA 1.0, then AES-256-GCM for every frame. Both browsers sign that handshake with their device keys, so not even the server can sit in the middle, and anyone recording the traffic sees only ciphertext.

## Messages

Messages are end-to-end encrypted too. Each chat has a key per person, shared by that person's
approved devices and never by the server; the server stores and relays only ciphertext, and each
message is signed by the sending device. Every message's key changes whenever the people or devices
in a chat change, and after a week or a thousand messages. See [CRYPTO.md](../planning/CRYPTO.md) §3.
The honest limits:

- **Your browser trusts a person's devices on first look** — the devices they have when a chat with
  them first opens. One added later gets nothing until you approve it (with a code to compare, if
  you like). A server that was already malicious at that first moment could slip in a device of its
  own; comparing codes is the check, and nothing makes anyone do it.
- **The server still sees metadata**, not content: who is in each chat, who sent to which chat and
  when, message sizes rounded up to 256-byte steps, reply links, who reacted to which message and
  when, group names, chat themes, device ids, and typing and presence.
- **A device added to an account reads the past only with its own account's help.** It wasn't sealed
  the messages sent before it existed, so it reads nothing on its own; one of the account's *other*
  devices, if it is signed in and the new one is approved, re-wraps the older keys for it, and the
  new device checks each key against the commitment its original sender signed. With a single
  browser and a sign-out there is no other device to help, so a new sign-in then reads only from the
  epoch that first includes it ([CRYPTO.md](../planning/CRYPTO.md) §3, step 11).

## Who can reach you

- A new chat is a **message request**: one text message, which you accept or decline. Looking at it tells the sender nothing, and until you accept, neither of you sees the other's online status, typing or profile changes.
- Groups **invite** instead of adding, and an invite shows none of the group's messages.
- **Block** someone and they can't message you, start a chat with you or add you to groups, and neither of you sees the other's online status.

## Run it over HTTPS

On plain HTTP, the page's own code arrives unauthenticated, so anyone on the path can swap in code that reads everything, and encryption only stops passive recording. jessDek warns about it on every plain-HTTP page (except `localhost`). Serve it over HTTPS, ideally with the post-quantum key exchange `X25519MLKEM768`: see [Behind a reverse proxy](../self-hosting/README.md#behind-a-reverse-proxy).
