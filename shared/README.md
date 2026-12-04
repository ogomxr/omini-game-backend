# shared/

The messages between the phones and this server (`protocol.ts`), and the rules of both games (`engine.ts`, `words.ts`, `wolves.ts`).

These files belong to the pages' repo, [omini-game-web](https://github.com/ogomxr/omini-game-web), in its `lib/` folder. This folder is a copy and must stay identical to it. omini-game-web's CI checks that it is.

To change one:

1. Change it in omini-game-web's `lib/`.
2. Run `npm run sync-shared` here.
3. Push this repo first, so the server can play the new version before the pages ask for it.
