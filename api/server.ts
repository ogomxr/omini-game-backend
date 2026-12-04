// The game server on Vercel: one Vercel Function, which every address is sent to (vercel.json). Laid
// out as Vercel's WebSocket docs show it (https://vercel.com/docs/functions/websockets): serve()'s
// server, exported. Vercel ends each WebSocket after the function's maximum duration (5 minutes on the
// Hobby plan); the pages open a new one before then (components/useRoom.ts).

import { serve } from "@hono/node-server";
import { SITES, gameServer } from "../src/app";
import { storeFromEnv } from "../src/store";

const { app, wss } = gameServer({ store: storeFromEnv(process.env), allowedOrigins: process.env.ALLOWED_ORIGINS ?? SITES });

const server = serve({ fetch: app.fetch, websocket: { server: wss } });

export default server;
