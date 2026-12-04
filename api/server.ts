// The game server on Vercel: one Vercel Function, which every address is sent to (vercel.json). It
// exports a Node HTTP server, WebSockets included, and Vercel hands it the requests
// (https://vercel.com/docs/functions/websockets). Vercel ends each WebSocket after the function's
// maximum duration (5 minutes on the Hobby plan); the pages open a new one before then
// (components/useRoom.ts in omini-game-web).
//
// Two things Vercel needs, found on 2026-12-04 by deploying probes (see test/config.test.ts):
// - The server must not be listening: createAdaptorServer(), not serve() (which calls listen()). A
//   server that already listens gets no requests: each one hung for 60 s, then failed. Vercel's own
//   Hono example uses serve() and hangs the same way.
// - `export =`, not `export default`: this compiles to CommonJS (tsconfig.json) and Vercel loads it
//   with import(), whose default is module.exports, so it must be the server itself.

import { createAdaptorServer } from "@hono/node-server";
import { SITES, gameServer } from "../src/app";
import { storeFromEnv } from "../src/store";

const { app, wss } = gameServer({ store: storeFromEnv(process.env), allowedOrigins: process.env.ALLOWED_ORIGINS ?? SITES });

const server = createAdaptorServer({ fetch: app.fetch, websocket: { server: wss } });

export = server;
