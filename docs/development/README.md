<sub>[← jessDek](../../README.md)</sub>

# Development

Working on jessDek itself. To just run it, the Docker [quick start](../self-hosting/README.md#quick-start) is quicker.

## Running from source

Requirements: Node 22+ and a PostgreSQL database.

```bash
git clone https://github.com/shtmthw/jessDek.git
cd jessDek
npm install

# a throwaway database
docker run -d --name jessdek-db -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=jessdek -p 5432:5432 postgres:17-alpine

cp .env.example .env     # set DATABASE_URL=postgresql://postgres:postgres@localhost:5432/jessdek
npm run db:migrate -w apps/server
npm run db:seed -w apps/server    # optional demo users: alice, bob, carol, dave, erin (password: SEED_PASSWORD, or a random one it prints)
                                  # SEED_CROWD=80 adds 80 people with all sorts of cards, for the Discover deck
npm run dev
```

The web app runs on http://localhost:5173. Vite proxies `/graphql`, including WebSockets, to the API on port 4000.

To fill the Discover decks, seed a crowd with `SEED_CROWD=80 npm run db:seed -w apps/server` (it also works on an already-seeded database). That's 80 people whose cards and avatars are drawn from every style option, each sharing interests with two of the demo users. Alice also gets a few interests, so every demo user has a full deck of 30 or more.

## Commands

| Command               | What it does                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ |
| `npm run dev`         | API in watch mode plus the web dev server                                            |
| `npm run build`       | Compile the API and bundle the web app                                               |
| `npm run lint`        | ESLint                                                                               |
| `npm run format`      | Prettier, over the whole repo                                                        |
| `npm run typecheck`   | TypeScript checks for both apps                                                      |
| `npm test`            | Server integration tests (needs `DATABASE_URL_TEST`) and web unit tests              |
| `npm run e2e`         | Playwright tests in a real browser against the production-mode server                |
| `npm run screenshots` | Regenerate the seven pictures in `docs/screenshots` from seeded demo data and a crowd |

Tests use their own databases and never touch your development data: `DATABASE_URL_TEST` for the server tests, `DATABASE_URL_E2E` for Playwright and `DATABASE_URL_SHOTS` for the screenshots. They default to `localhost:55432` (see `apps/server/vitest.config.ts`, `e2e/server.ts` and `e2e/playwright.screenshots.config.ts`). The e2e tests and the screenshots run against the built web app, so run `npm run build` first.

After a crypto or security change, also run the attack tests (`*.attacks.test.ts`, `apps/server/test/attacks.test.ts`) and the canaries, `python3 scripts/crypto-canaries.py <out.json>`, which check that every deliberate break is caught. CI runs the canaries before the tests. Read [CRYPTO.md](../planning/CRYPTO.md) before touching anything cryptographic.

To build the image locally instead of pulling it: `docker build -t jessdek .`

## Layout

```
apps/server       Fastify + GraphQL API, Prisma schema and migrations, tests
apps/web          React app
e2e               Playwright tests and the screenshot generator
scripts           The crypto canaries
Dockerfile        Builds the single runtime image
docs/brand        The jessDek logo: final SVG and PNG exports, and the generator that draws them
docs/screenshots  The pictures in the READMEs, made by npm run screenshots
docs/planning     The planning documents below, and todo.txt
docs/*            These pages: features, self-hosting, security, architecture, development
```

## Planning documents

Each feature was planned in a document in [`docs/planning`](../planning), and those documents explain the reasoning behind the code. The folder also holds `todo.txt`, the list of ideas still to plan.

| Document                                                                                           | About                                                                                             |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [REFRACTOR.md](../planning/REFRACTOR.md)                                                           | The v2 rewrite: TypeScript, PostgreSQL, GraphQL subscriptions                                     |
| [MEDIA_PLAN.md](../planning/MEDIA_PLAN.md), [DIRCOM.md](../planning/DIRCOM.md)                     | Photos and videos, device to device, and how the transfer works                                   |
| [CRYPTO.md](../planning/CRYPTO.md)                                                                 | Every cryptographic job, the shared post-quantum suite, and the rules for chat-message encryption |
| [CNSA_PLAN.md](../planning/CNSA_PLAN.md)                                                           | The move to CNSA 2.0: post-quantum media encryption and device keys                               |
| [HARDENING.md](../planning/HARDENING.md)                                                           | Server-side sessions, abuse limits and trust marks                                                |
| [AVATAR_PLAN.md](../planning/AVATAR_PLAN.md)                                                       | Character avatars                                                                                 |
| [CARDS_PLAN.md](../planning/CARDS_PLAN.md)                                                         | User cards                                                                                        |
| [REPLIES_PLAN.md](../planning/REPLIES_PLAN.md)                                                     | Replies and reactions                                                                             |
| [THEMES_PLAN.md](../planning/THEMES_PLAN.md)                                                       | Chat themes and member colours                                                                    |
| [REQUESTS_PLAN.md](../planning/REQUESTS_PLAN.md)                                                   | Message requests and group invites                                                                |
| [CARD_DECK_PLAN.md](../planning/CARD_DECK_PLAN.md), [CARD_LOADING.md](../planning/CARD_LOADING.md) | Discover: the deck, and how its cards load                                                        |
| [DECK_QUALITY_PLAN.md](../planning/DECK_QUALITY_PLAN.md)                                           | The deck's Full and Light quality                                                                 |
| [LOGO_PLAN.md](../planning/LOGO_PLAN.md)                                                           | The jessDek logo                                                                                  |
| [QA_REPORT.md](../planning/QA_REPORT.md)                                                           | A UI and UX test pass over every screen (November 2026)                                           |
