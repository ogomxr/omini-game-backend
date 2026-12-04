// Ominigames' game server: a Hono app. It checks which site a request comes from, makes new games,
// takes phones' WebSockets, and hands them to rooms.ts, which runs the games. The addresses are
// listed in shared/protocol.ts. api/server.ts runs it on Vercel, src/dev.ts on this computer.

import { upgradeWebSocket } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { WebSocketServer } from "ws";
import { GAME_VERSION, isCode, isPlayerId, normalizeCode, parseSettings, type CreateGame, type Result } from "../shared/protocol";
import { parseWolvesSettings } from "../shared/wolves";
import { originAllowed, originPatterns } from "./origins";
export { SITES } from "./origins";
import { Rooms, type RoomsOptions } from "./rooms";
import type { Store } from "./store";

export type ServerOptions = RoomsOptions & {
  store: Store;
  allowedOrigins: string; // "": any site (local development)
};

export function gameServer(o: ServerOptions) {
  const rooms = new Rooms(o.store, o);
  const patterns = originPatterns(o.allowedOrigins); // throws on a bad entry: the server doesn't start
  const app = new Hono();

  // Only the allowed sites' pages may use it. WebSockets have no CORS, so this checks them too.
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (!originAllowed(origin, patterns)) {
      console.warn(`Refused a request from ${origin}: it isn't in ALLOWED_ORIGINS`);
      return c.text("This site's pages may not use the game server.", 403);
    }
    await next();
  });
  // The pages are on another address, so their fetches need CORS.
  const pagesMayFetch = cors({ origin: (origin) => origin, allowMethods: ["POST"], allowHeaders: ["content-type"], maxAge: 86_400 });
  app.use("/games", pagesMayFetch);
  app.use("/games/:code/leave", pagesMayFetch);

  // For checks: this is the game server, it can reach its games, and which version of the game it plays.
  app.get("/healthz", async (c) => {
    try {
      await o.store.check();
      return c.text("ok");
    } catch (e) {
      return c.text(`The game server can't reach its games: ${e instanceof Error ? e.message : e}`, 503);
    }
  });
  app.get("/version", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ version: GAME_VERSION, commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null });
  });
  app.get("/", (c) => c.text("Ominigames' game server. The games are at https://ominigames.vercel.app"));

  // A new game, with a free 4-digit code.
  app.post("/games", async (c) => {
    const a = await c.req.json<Record<string, unknown>>().catch(() => null);
    const impostor = a?.game === "impostor" ? parseSettings(a.settings) : null;
    const wolves = a?.game === "wolves" ? parseWolvesSettings(a.settings) : null;
    if ((!impostor && !wolves) || !isPlayerId(a?.player)) return c.json<Result>({ ok: false, error: "bad_request" }, 400);
    const game: CreateGame = wolves ? { player: a.player, game: "wolves", settings: wolves } : { player: a.player, game: "impostor", settings: impostor! };
    const r = await rooms.create(game);
    return c.json(r, r.ok ? 200 : 503);
  });

  // A game's WebSocket. Opening it puts the phone in the game (rooms.ts).
  app.get(
    "/games/:code",
    async (c, next) => {
      if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.text("This is a game's WebSocket address.", 426);
      if (!isCode(normalizeCode(c.req.param("code")))) return c.text("Game codes have 4 digits.", 404);
      await next();
    },
    upgradeWebSocket((c) => {
      const code = normalizeCode(c.req.param("code")!);
      const player = c.req.query("player") ?? null;
      const can = (c.req.query("can") ?? "").split(",");
      let socket: ReturnType<Rooms["open"]> | null = null;
      return {
        onOpen: (_, ws) => void (socket = rooms.open(ws, code, player, can)),
        onMessage: (e, _) => socket && rooms.message(socket, typeof e.data === "string" ? e.data : null),
        onClose: () => socket && rooms.closed(socket),
        onError: () => socket && rooms.closed(socket),
      };
    }),
  );

  // Out of a game for good. Pages keep trying this for a while if the phone is offline, so it is safe to repeat.
  app.post("/games/:code/leave", async (c) => {
    const code = normalizeCode(c.req.param("code"));
    const a = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!isCode(code) || !isPlayerId(a?.player)) return c.json<Result>({ ok: false, error: "bad_request" }, 400);
    await rooms.leave(code, a.player);
    return c.json<Result>({ ok: true });
  });

  app.onError((e, c) => {
    console.error(e);
    return c.json<Result>({ ok: false, error: "busy" }, 503);
  });

  // The WebSocket server for @hono/node-server's serve() (one per game server).
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  return { app, wss, rooms, close: () => rooms.close() };
}
