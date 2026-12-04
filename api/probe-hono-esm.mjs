// TEMPORARY probe (removed once the server runs): Vercel's documented Hono example, as an ES module.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
const app = new Hono();
app.get("*", (c) => c.text("probe-hono-esm ok\n"));
const wss = new WebSocketServer({ noServer: true });
export default serve({ fetch: app.fetch, websocket: { server: wss } });
