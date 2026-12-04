// The game server on Vercel: one Vercel Function, which every address is sent to (vercel.json). Laid
// out as Vercel's WebSocket docs show it (https://vercel.com/docs/functions/websockets): serve()'s
// server, exported. Vercel ends each WebSocket after the function's maximum duration (5 minutes on the
// Hobby plan); the pages open a new one before then (components/useRoom.ts in omini-game-web).
//
// `export =`, not `export default`: this compiles to CommonJS (see tsconfig.json), and Vercel loads it
// with import(), whose default is then module.exports. With `export default` that would be
// { default: server }, which Vercel doesn't recognise: every request hung, then failed.

import { serve } from "@hono/node-server";
import { SITES, gameServer } from "../src/app";
import { storeFromEnv } from "../src/store";

const { app, wss } = gameServer({ store: storeFromEnv(process.env), allowedOrigins: process.env.ALLOWED_ORIGINS ?? SITES });

const server = serve({ fetch: app.fetch, websocket: { server: wss } });
// TEMPORARY: what Vercel does with the server (removed once it runs).
console.log("game server: loaded, listening:", server.listening);
server.on("listening", () => console.log("game server: listening on", server.address()));
server.on("request", (req) => console.log("game server: request", req.method, req.url));

export = server;
