<sub>[← jessDek](../../README.md)</sub>

# Self-hosting

jessDek ships as one Docker image, `matthew552/jessdek`, holding the API and the web app. The only other container is PostgreSQL.

- [Quick start](#quick-start)
- [Secrets: the pepper and the session secret](#secrets-the-pepper-and-the-session-secret)
- [Sessions](#sessions)
- [Configuration](#configuration)
- [Behind a reverse proxy](#behind-a-reverse-proxy)
- [Updating](#updating)

## Quick start

All you need is Docker. Download the compose file, pull the image and start it:

```bash
curl -O https://raw.githubusercontent.com/shtmthw/jessDek/master/docker-compose.yml
docker compose pull
docker compose up -d
```

Open **http://localhost:8080** and create an account. To try a conversation, open a second browser (or a private window), create another account and message the first one.

The defaults are fine for a quick trial. For anything longer-lived, set your own database password:

```bash
curl -O https://raw.githubusercontent.com/shtmthw/jessDek/master/.env.example
cp .env.example .env     # then set POSTGRES_PASSWORD
docker compose up -d
```

To stop, run `docker compose down`. Your data is kept in the `realtime_db` volume; add `-v` to delete it. (The volume keeps the name it had before the app was called jessDek, so existing installs carry their data over.)

## Secrets: the pepper and the session secret

The password pepper (see `PASSWORD_PEPPER` [below](#configuration)) is generated on first start and kept in its own volume, `jessdek_secrets`, apart from the database. **Back it up together with the database**: without it nobody can sign in, and the server refuses to start if the database's passwords were sealed under a different one. To read it: `docker compose exec app cat /app/secrets/password-pepper`. Upgrading from an older version seals every existing password hash on the first start.

The session secret (`JWT_SECRET`) is generated on first start and kept in the same volume, so everyone stays signed in across restarts; losing it only signs everyone out. If your `.env` still has the placeholder `JWT_SECRET=change-me-to-a-long-random-string`, delete that line, or the container refuses to start.

### Rotating the pepper

1. Read the current one: `docker compose exec app cat /app/secrets/password-pepper`.
2. In `.env`, set `PASSWORD_PEPPER_PREVIOUS` to it and `PASSWORD_PEPPER` to a new one (`openssl rand -hex 32`).
3. `docker compose up -d`. The log says how many hashes were re-sealed.
4. Remove `PASSWORD_PEPPER_PREVIOUS` and back up the new pepper with the database.

## Sessions

Signing in starts a session that ends after **30 days without use** (each use pushes that back), when you sign out, or when that browser's device is removed in **Settings → Your devices**. Ending a session works from the server: a copied cookie stops working and the browser's open connections close. Upgrading from a version before sessions signs everyone out once.

## Configuration

Set these in `.env` next to `docker-compose.yml`.

| Variable             | Default     | Description                                                                                                                                                    |
| -------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_PORT`           | `8080`      | Port the app is published on                                                                                                                                   |
| `JWT_SECRET`         | _(generated)_ | Signs session cookies. At least 32 characters, and random: `openssl rand -hex 32`. Shorter values, and the placeholder from `.env.example`, are refused at startup. If unset, the Docker image generates one into the `jessdek_secrets` volume and keeps it. `JWT_SECRET_FILE` reads it from a file instead. Outside Docker, unset means a random secret per start, so everyone is signed out whenever the server restarts |
| `POSTGRES_PASSWORD`  | `realtime`  | Database password                                                                                                                                              |
| `PASSWORD_PEPPER`    | _(generated)_ | 64 hex characters (`openssl rand -hex 32`). Encrypts every stored password hash (argon2id, then AES-256-GCM), so a copy of the database alone can't be cracked. If unset, the Docker image generates one into the `jessdek_secrets` volume. `PASSWORD_PEPPER_FILE` reads it from a file instead. Keep it out of the database's backups' location, but back it up: changing or losing it locks everyone out |
| `PASSWORD_PEPPER_PREVIOUS` | _(none)_ | Peppers being rotated out, comma-separated. At startup every password hash sealed under one of them is re-sealed under `PASSWORD_PEPPER`; remove it after that start. See [Rotating the pepper](#rotating-the-pepper) |
| `TRUST_PROXY`        | private and loopback | Which hops may report the client's address in `X-Forwarded-For` (used by the sign-in, sign-up and Roulette limits): `true`, `false`, a hop count, or addresses and CIDRs. The default trusts a reverse proxy on the same machine or network. Use `false` if clients reach the app directly but appear with private addresses (Docker Desktop); never `true` on the open internet, or anyone can dodge the limits |
| `SIGNUPS_PER_HOUR`   | `20`        | New accounts per address per hour                                                                                                                              |
| `ROULETTE_ENABLED`   | `false`     | Turns [Roulette](#roulette) on. Also its off switch |
| `GUESTS_PER_HOUR`    | `60`        | New Roulette guests per address per hour |
| `ROULETTE_MAX`       | `500`       | People in Roulette at once; more are told it's full |
| `COOKIE_SECURE`      | `false`     | Set to `true` when serving over HTTPS so cookies are marked `Secure`                                                                                           |
| `MEDIA_ENABLED`      | `true`      | Turns photos and videos on or off                                                                                                                              |
| `MEDIA_RELAY`        | `true`      | Lets the server pass media between two devices (in memory, nothing kept) when they can't connect directly                                                      |
| `MEDIA_MAX_IMAGE_MB` | `20`        | Largest photo, after the browser has resized it                                                                                                                |
| `MEDIA_MAX_VIDEO_MB` | `100`       | Largest video                                                                                                                                                  |
| `ICE_SERVERS`        | public STUN | JSON list of STUN/TURN servers for direct connections, e.g. `[{"urls":"turn:turn.example.com","username":"u","credential":"p"}]`. `[]` means same-network only |

## Roulette

[Roulette](../features/README.md#roulette) pairs strangers, guests without an account included, for live chats. It is off by default. To turn it on, set `ROULETTE_ENABLED=true` in `.env` and run `docker compose up -d`. Setting it back to `false` turns it off for everyone.

**Turn it on only if someone will read the reports.** The chats are end-to-end encrypted, so the server can't filter them, and reports are the only way to learn of abuse. Three independent reports in a day keep someone out for 24 hours by themselves (a week the second time within 30 days). The rest is up to you:

```bash
docker compose exec app node dist/cli/reports.js list              # the newest reports
docker compose exec app node dist/cli/reports.js show <report id>  # one report, with the messages sent along
docker compose exec app node dist/cli/reports.js delete <report id>
docker compose exec app node dist/cli/reports.js ban <key> [hours] [reason]
docker compose exec app node dist/cli/reports.js unban <key>
```

`show` prints the keys to ban by: `u:` for an account, `g:` for a guest's pass and `a:` for an address, which only stops guests. A ban counts from the person's next match. The messages in a report are the reporter's own copy, so read them as a claim. The server logs one line for each report, without its text, and deletes reports after 30 days.

- **Get the address right.** Limits and bans on guests go by address. Behind a proxy or tunnel that isn't on a private or loopback address, set `TRUST_PROXY`, or everyone counts as one.
- **Rotating the pepper** also changes how addresses are hashed, so bans on an address stop applying.
- **Before you advertise it,** check which rules apply to you. The UK's online safety rules, for one, can cover a chat service run by one person: Ofcom has a [regulation checker](https://www.ofcom.org.uk/os-toolkit/regulation-checker/regulation-checker). The 18+ box is a claim, not proof.

## Behind a reverse proxy

If you put jessDek behind Caddy, nginx or Traefik, the proxy must forward WebSocket upgrades on `/graphql`, `/media-relay` **and `/roulette-live`**, and preserve the `Host` header. Serve it over HTTPS and set `COOKIE_SECURE=true`. Plain HTTP is insecure: the page's own code arrives unauthenticated, so anyone on the path can swap in code that reads everything, and encryption only stops passive recording. jessDek still works over plain HTTP, but it says so: a warning shows above the sign-in form and a banner stays across the top of the app on every plain-HTTP page (not on `localhost`).

Photos and videos are encrypted by the browsers themselves whatever the proxy does (see [Security and privacy](../security/README.md)). Everything else (messages, sign-ins) is protected by the proxy's TLS. To keep that safe from a quantum computer decrypting recorded traffic later, the proxy should offer the hybrid key exchange `X25519MLKEM768`, which current browsers already use. Caddy 2.10+ does by default, and so does nginx built against OpenSSL 3.5+. To check (with OpenSSL 3.5+ on your machine): `openssl s_client -groups X25519MLKEM768 -connect your.host:443 </dev/null`. It should connect and report `Negotiated TLS1.3 group: X25519MLKEM768`.

## Updating

```bash
docker compose pull
docker compose up -d
```

Your data lives in the `realtime_db` volume and is kept across updates.

### Moving from `matthew552/realtime`

jessDek used to be called Realtime, and its image was `matthew552/realtime`. That image no longer gets updates. To switch, download the new `docker-compose.yml` (it only changes the image name) and run the two commands above. Your accounts, chats and settings stay, because the database and its volume are unchanged.

### Upgrading from v1

v2 is a full rewrite (TypeScript, PostgreSQL, GraphQL subscriptions). The data model changed, so v1 MySQL data is **not** migrated. See [REFRACTOR.md](../planning/REFRACTOR.md) for the plan and the reasoning behind it.
