// The game server on this computer (npm run dev): games in memory, or in Redis if REDIS_URL is set.
// Any site's pages may use it, unless ALLOWED_ORIGINS is set.
//   PORT   port to listen on (default 8787)

import { serve } from "@hono/node-server";
import { gameServer } from "./app";
import { storeFromEnv } from "./store";

const port = Number(process.env.PORT) || 8787;
const store = storeFromEnv({ ...process.env, VERCEL: undefined });
const { app, wss, close } = gameServer({ store, allowedOrigins: process.env.ALLOWED_ORIGINS ?? "" });

const server = serve({ fetch: app.fetch, websocket: { server: wss }, port, hostname: "0.0.0.0" }, () =>
  console.log(`> Game server on http://localhost:${port}${process.env.REDIS_URL ? " (games in Redis)" : ""}`),
);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, async () => {
    server.close();
    await close();
    await store.close();
    process.exit(0);
  });
