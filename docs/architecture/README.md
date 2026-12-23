<sub>[← jessDek](../../README.md)</sub>

# How it works

```mermaid
flowchart LR
  B[Browser<br/>React SPA] -- "HTTP: queries and mutations" --> S
  B <-- "WebSocket: subscriptions<br/>(same /graphql path)" --> S
  subgraph App container
    S[Fastify + GraphQL Yoga + graphql-ws]
  end
  S --> P[(PostgreSQL)]
  B <-. "photos and videos: WebRTC, or the in-memory relay" .-> B2[Another browser]
  B <-. "Roulette: sealed frames through /roulette-live" .-> B2
```

- **One conversation model.** Direct messages and groups are both conversations with members. Each direct-message pair has a unique key, so two people can never end up with two separate chats. A message request is a direct chat with a state (pending or declined), and the single message is enforced with an atomic claim, so two sends at once can't both get through. Group invites live in their own table, so someone who hasn't joined is never a member and can't see or hear anything from the group.
- **One event stream per user.** New messages, conversation changes, typing and presence all arrive on a single subscription. Events are published only to current members, so nobody can listen in on a chat they are not part of.
- **Sessions** are a signed token in an `httpOnly`, `SameSite=Lax` cookie. The token names a session row in the database and is only good while that session is live, so signing out or removing a device ends it on the server. The WebSocket handshake authenticates with the same cookie and rejects cross-origin connections.
- **Photos and videos never touch the server's disk or database.** The database keeps a small metadata row per file (type, size, dimensions, a hash and a tiny blur placeholder), and a test guards against any column that could hold bytes. The files themselves stay in each person's browser storage.
- **Direct first.** The two browsers connect over WebRTC data channels; the server only passes the short handshake messages. If that fails (a strict firewall, or someone chose "Hide my IP address"), the server pipes the bytes between the two sockets in memory instead. Either way, the two browsers first agree a fresh key with a post-quantum handshake (ML-KEM-1024 + P-384) and seal every frame with AES-256-GCM, so the server, the relay and anyone recording the traffic see only ciphertext. Both browsers sign that handshake with their own ML-DSA-87 device keys, so a server that rewrites it can't sit in the middle. One caveat: on plain HTTP (which is insecure: the page's code arrives unauthenticated) encryption only stops passive recording. See [CRYPTO.md](../planning/CRYPTO.md).
- **Pulled from whoever has it.** A device asks which online members of the chat have a file, and the first to answer sends it, so group media stays available after the sender goes offline. With nothing stored on the server, a photo can only be downloaded while someone who has it is online. The app says so ("Waiting for Alice to come online") and fills in by itself when they return. If it's waiting on a device you haven't approved, it says that instead. Photos are re-encoded before sending, which removes location data; videos are sent as they are.
- **Drawn, not uploaded.** Avatars, cards and chat themes are small JSON recipes (at most 1 KiB, 4 KiB and 512 bytes). The server checks each one against a schema before storing it, and the browser draws it as SVG, so there are no image uploads and a change reaches everyone straight away.
- **The deck is a circle, not a shuffle.** The match filter (someone else who shares an interest, with no block either way) is written once and used by every deck query. Only the starting card is random. From there the deck walks the matches in id order, a page at a time in each direction, and wraps at the end, so nothing is ordered at random and going round brings you back to the start. The full rules are in [CARD_LOADING.md](../planning/CARD_LOADING.md).
- **Roulette is one socket of its own.** `/roulette-live` takes a session or a guest pass, keeps the line of waiting people in memory, and passes binary frames between the two in a pair without reading them. It isn't GraphQL, so guests never get a GraphQL connection, the frames stay in order (their encryption counts them), and being in Roulette doesn't make a member look online. The handshake doubles as the ready check: its three frames must pass within 8 seconds, or the silent side is dropped and the other goes back to the front. A guest is a signed cookie rather than a user row, so every resolver treats one as signed out, and a test calls everything in the schema to keep it that way.
- **Minigames run in the two browsers.** Each game is a pure function both sides run on every move, so they always agree or the game stops. Secret picks are committed as a hash first and revealed once both hashes are in. The server is never told a game is being played. Adding one is a folder in `apps/web/src/features/roulette/games` and an entry in its registry.
- **Presence** is tracked in memory by counting each user's open sockets. This works for a single instance, as do the relay and Roulette; running several instances behind a load balancer is not supported.

## Stack

| Layer  | Stack                                                                                                                                                                                   |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server | Node 24, TypeScript, Fastify 5, GraphQL Yoga, graphql-ws, Prisma 6, PostgreSQL 17, zod, jose, argon2                                                                                    |
| Web    | React 19, Vite 7, TypeScript, Tailwind CSS 4, Apollo Client, React Router 7, Motion, Radix (Dialog, Dropdown Menu), Sonner toasts, lucide icons, IndexedDB (via idb) for media, noble (post-quantum, ciphers, hashes), Figtree |
