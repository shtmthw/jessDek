<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/jessdek-logo/concepts/f-monogram/wordmark-dark.svg">
  <img src="docs/brand/jessdek-logo/concepts/f-monogram/wordmark.svg" alt="jessDek" width="300">
</picture>

**A game-like, private chat app. Direct messages and group chats, end-to-end encrypted with post-quantum cryptography, with character avatars, shareable cards and a deck for meeting people who like what you like.**

**Live at [jessdek.me](https://jessdek.me).**

[![CI](https://github.com/shtmthw/jessDek/actions/workflows/ci.yml/badge.svg)](https://github.com/shtmthw/jessDek/actions/workflows/ci.yml)
[![Docker Hub](https://img.shields.io/docker/pulls/matthew552/jessdek?label=docker%20hub)](https://hub.docker.com/r/matthew552/jessdek)

<img src="docs/screenshots/chat-desktop-light.png" alt="A group chat on desktop with the Matcha theme, member colours, a reply, reactions and someone typing, and a message request waiting above the chat list" width="800">

</div>

## What it is

- **Chat, live.** Direct messages and group chats with replies, reactions, typing and online status, all arriving instantly. It works on phones and desktops, in light and dark.
- **Messages stay yours.** Every message and reaction is end-to-end encrypted with post-quantum cryptography — an ML-KEM-1024 + P-384 hybrid key exchange, HKDF-SHA-384 and AES-256-GCM — and signed by the ML-DSA-87 key of the device that sent it. The server stores and relays only ciphertext, and each chat's keys rotate whenever the people or devices in it change, after a week, or after a thousand messages.
- **Devices you approve.** Each browser you sign in on gets its own post-quantum device keys. New devices are held back until the people you chat with approve them (compare the short code first if you like), and you can review or remove your own in **Settings → Your devices**. A new device reads older history only with help from another signed-in device of the same account, and checks every recovered key against the commitment its original sender signed.
- **Photos and videos, device to device.** Sent straight between browsers over a post-quantum handshake signed by both devices, and never stored on the server.
- **Meet people.** **Discover** deals a deck of cards from people who share an interest with you, and suggests a first line to say hi.
- **Roulette.** A live, encrypted chat with a stranger, with three minigames to break the ice. You both get a random name, and it needs no account. Whoever runs the server turns it on.
- **Nobody arrives uninvited.** A new chat starts as a message request you accept or decline, and groups invite people instead of adding them.
- **Make it yours.** Dress up a cartoon avatar, design a card anyone can open at `/@username`, and give every chat its own theme.
- **Yours to host.** One Docker image plus PostgreSQL. The server holds no message content: it sees only metadata such as who is in each chat, who sent to which chat and when, message sizes and reply links. The one exception is what someone chooses to send along when they report a Roulette chat, which is deleted after 30 days.

## A look around

<div align="center">

**On a phone:** photos and videos, saying hi from Discover, a message request, and the card studio

<img src="docs/screenshots/chat-phone-dark.png" alt="A direct chat on a phone in dark mode with the Doodles theme, and a bowl of ramen, a puppy, a vintage car and a corgi video just sent" width="190">
<img src="docs/screenshots/discover-say-hi-phone-light.png" alt="One card opened from the Discover deck on a phone, with suggested openers about a shared interest" width="190">
<img src="docs/screenshots/request-phone-light.png" alt="A message request on a phone: the one message, with Block, Decline and Accept where the composer would be" width="190">
<img src="docs/screenshots/card-studio-phone-dark.png" alt="The card studio on a phone in dark mode: a peach card with hearts and stickers" width="190">

<br><br>

**Discover**, a deck of people who share an interest with you

<img src="docs/screenshots/discover-deck-dark.png" alt="The Discover deck on desktop in dark mode: a fan of five cards, each in a different style" width="800">

<br><br>

**The avatar studio**

<img src="docs/screenshots/avatar-studio-desktop-light.png" alt="The avatar studio on desktop: a live preview with a flower crown and a bunny, beside a grid of headwear" width="800">

</div>

## Quick start

The app is live at [jessdek.me](https://jessdek.me). To run it on your own machine with Docker:

```bash
curl -O https://raw.githubusercontent.com/shtmthw/jessDek/master/docker-compose.yml
docker compose pull
docker compose up -d
```

Open **http://localhost:8080** and create an account. To try a conversation, open a private window, create a second account and message the first. Stop it with `docker compose down`; your data is kept.

Messages are encrypted in your browser before they leave it, and photos and videos travel directly between browsers. For a server people will use, read [Self-hosting](docs/self-hosting/README.md) first: it covers secrets, backups, HTTPS and updates, and [Security and privacy](docs/security/README.md) explains what the server can and cannot see. To run it from source instead, see [Development](docs/development/README.md).

## More

- **[Features](docs/features/README.md):** everything jessDek does, screen by screen: chats, Discover, requests and invites, photos and videos, devices, avatars, cards and themes.
- **[Self-hosting](docs/self-hosting/README.md):** run it with Docker in three commands, then configure it, put it behind a reverse proxy and keep it updated.
- **[Security and privacy](docs/security/README.md):** end-to-end encryption of messages, reactions, photos and videos; trusted devices; passwords and sessions; history on a new device; and the honest limits.
- **[How it works](docs/architecture/README.md):** the architecture, stack and design decisions.
- **[Development](docs/development/README.md):** running from source, tests, the screenshots, the repo layout and the planning documents.
- **[Logo](docs/brand/jessdek-logo/README.md):** the jessDek logo, its concepts and its source.
