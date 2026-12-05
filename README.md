# omini-game-backend

The game server for Ominigames' party games, Impostor and Werewolf, at https://ominigames.vercel.app. The pages are in [omini-game-web](https://github.com/ogomxr/omini-game-web).

## How it works

A [Hono](https://hono.dev) app with WebSockets, on Vercel Functions (`api/server.ts`), with the games kept in Redis (Upstash, from Vercel's Marketplace).

- **Phones:** each phone in a game keeps a WebSocket open. The server deals the cards and runs the clock. It sends each phone only what that phone may know: its own card or role, and the night's choices only to the role that makes them.
- **Several copies:** Vercel may run several copies of the server at once, and a game's phones can be connected to different ones.
  - A copy changes a game only if nobody changed it first. Otherwise it tries again on the latest version.
  - Redis then tells every copy with phones in that game, and each sends its phones their new views (`src/store.ts`, `src/rooms.ts`).
- **5-minute limit:** Vercel ends each WebSocket after 5 minutes, so the pages open a new one every 4½ minutes and switch to it without a gap.
- **Games:** survive a redeploy, because they are in Redis. A game nobody changes for 2 hours is deleted.

| Address | What it does |
| --- | --- |
| `POST /games` | Makes a new game. |
| `GET /games/:code` | The game's WebSocket. |
| `POST /games/:code/leave` | Takes a player out of the game. |
| `/healthz` | Says `ok`, or why not. |
| `/version` | The game version and commit the server runs. |

The messages are in `shared/protocol.ts`.

What's where:
- `src/app.ts`: the addresses, and which sites may connect (`src/origins.ts`).
- `src/rooms.ts`: phones and games.
- `src/game.ts`: a game as it is kept, and Impostor's dealing.
- `src/wolves.ts`: a Werewolf game and its clock.
- `src/store.ts`: Redis, or memory when run locally.

## Shared files

`shared/` holds the messages and both games' rules. It is a copy of omini-game-web's `lib/` files and must stay identical (see `shared/README.md`).

To change one:
1. Change it in omini-game-web.
2. Run `npm run sync-shared` here.
3. Push this repo first.

## Run locally

```bash
npm install
npm run dev
```

This serves the game server on http://localhost:8787, with the games in memory. Any site's pages may use it.

- **With the pages:** clone omini-game-web next to this folder. Its `npm run dev` starts this server too.
- **With Redis, as on Vercel:** run `docker run -p 6379:6379 redis`, then `REDIS_URL=redis://localhost:6379 npm run dev`.

## Tests

```bash
npm run typecheck
npm test                                        # games in memory (a few seconds)
REDIS_URL=redis://localhost:6379 npm test       # games in Redis
```

The tests start the real server as two copies sharing one store, as on Vercel. Fake phones are spread over both, over real WebSockets.

- `test/rooms.test.ts`: covers:
  - making and joining games, dealing, both modes, and the host's next round
  - late joiners and offline players
  - the host ending the game: by leaving, by staying offline, or never connecting
  - dropped and reconnecting phones, and a phone in two tabs
  - leaving: also without a connection, and more than once
  - malformed messages, and which sites may connect
  - that no phone receives another player's card
- `test/wolves.test.ts`: Werewolf games with a fast clock. It covers:
  - what each phone may know
  - a whole night and day with the host as the mayor
  - the doctor's and the witch's rules, and the hunter's shot
  - ties, leaving, joining mid-game and reconnecting
  - the app running the night by itself
- `test/many.test.ts`: many games at once, on three copies of the server. 30 games made at the same moment each get their own code. 8 Impostor and 8 Werewolf games are joined, dealt and played side by side. Each phone sees only its own game's players, cards and turns, and ending half the games ends no other.
- `test/config.test.ts`: Vercel's settings, the sites allowed to connect, and the packages the function needs.

GitHub Actions runs all of this on every push and pull request (`.github/workflows/ci.yml`), in memory and with Redis. omini-game-web's CI also plays real browser games against this repo's `main`.

## Deploy

Vercel project `omini-game-backend`, at https://omini-game-backend.vercel.app. The pages use that address: `GAME_SERVER_URL` in omini-game-web's `lib/config.ts`.

**Once: create the project.**

1. In [Vercel](https://vercel.com/new), import this repo. Keep the name `omini-game-backend` and leave **Framework Preset** on Other, then deploy.
   - `vercel.json` sends every address to the one function, `api/server.ts`.
   - The function runs in Seoul (`icn1`), the region closest to Mongolia.
2. In the project, open **Storage**. Create an **Upstash Redis** database in the region closest to Seoul, and connect it to the project.
   - Vercel adds its address to the project's environment variables (`REDIS_URL` or `KV_URL`).
3. Redeploy (**Deployments → … → Redeploy**), then open https://omini-game-backend.vercel.app/healthz. It should say `ok`.

If Vercel gives the project another address, put that address in omini-game-web's `GAME_SERVER_URL`.

**Which sites may connect.** The server accepts pages only from `SITES` in `src/origins.ts`: the site, and its Vercel preview builds.
- If you add a custom domain to the pages, add it there.
- `ALLOWED_ORIGINS`, set in the Vercel project, overrides the list.

**Pushes to `main` go live.** Games in progress carry on through a deploy: phones stay on the old copy until their connection is renewed, and the games are in Redis.

**When the game changes.** If you change how the server plays, raise `GAME_VERSION` in `shared/protocol.ts`, in omini-game-web first.
- A production build of the pages waits up to 10 minutes for `/version` to show the new version, so deploy this server first.

**If the live game doesn't connect:**
- Open `/healthz`. If it doesn't say `ok`, it says why: no Redis database connected, or Redis can't be reached.
- If the project isn't deployed, see its **Deployments** and **Logs** in Vercel.
- A site missing from `SITES` shows in the logs as "Refused a request from …".

**Limits:**
- Vercel's WebSockets are in beta. On the Hobby plan each one lasts at most 5 minutes.
- Upstash's free database allows 500,000 commands a month. A game uses a few for each change, and a few every 15 seconds while phones are connected.
