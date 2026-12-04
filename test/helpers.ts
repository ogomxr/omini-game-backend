// Starts the real game server, as several instances sharing one store, like Vercel running it on
// several machines: phones take turns connecting to each, so a game's phones are spread over them.
// The store is Redis if REDIS_URL is set (CI, or `docker run -p 6379:6379 redis`), else memory.
// Fake phones connect over real WebSockets, as the pages do (components/useRoom.ts in omini-game-web).

import { createAdaptorServer } from "@hono/node-server";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { GAMES, type ClientMessage, type CreateGame, type Result, type RoomSettings, type RoomView, type ServerMessage } from "../shared/protocol";
import type { WitchMove, WolvesSettings, WolvesView } from "../shared/wolves";
import { gameServer } from "../src/app";
import { MemoryStore, RedisStore, type Store } from "../src/store";

export type ServerOptions = {
  removeAfter?: number; // a phone offline this long is taken out of its game (default 15 minutes)
  second?: number; // milliseconds in a second of Wolves' clock (default 1000)
  allowedOrigins?: string; // ALLOWED_ORIGINS (default: any site)
  instances?: number; // default 2
};

export type Phone = {
  id: string;
  ws: WebSocket | null; // this phone's latest connection
  view: RoomView | null; // the latest Impostor view this phone received
  wv: WolvesView | null; // the latest Wolves view
  ended: string | null; // the code of the game the server said had ended
  closed: number | null; // the close code of its latest connection, once closed
  pongs: number; // answers to "ping"
  until(check: (v: RoomView) => boolean, what: string, ms?: number): Promise<RoomView>;
  untilW(check: (v: WolvesView) => boolean, what: string, ms?: number): Promise<WolvesView>;
  untilEnded(ms?: number): Promise<string>; // the code of the game that ended
  untilClosed(ms?: number): Promise<number>; // the close code
  // A new game, as the page makes it: asked for over HTTP, then joined. Not joined if it failed.
  create(settings: RoomSettings): Promise<Result<{ code: string }>>;
  createWolves(settings: WolvesSettings): Promise<Result<{ code: string }>>;
  // Connects to the game: in it once the first view arrives, or refused. `can`: the games its pages can show.
  join(code: string, can?: readonly string[]): Promise<Result>;
  deal(round?: number): void; // Impostor, host: deal the round after `round` (default: the one on screen)
  // Wolves
  setName(name: string | null): Promise<Result<{ name: string | null }>>;
  pick(seat: number | null, witch?: WitchMove): void; // in the stage on this phone's screen
  next(): void; // the host's Next, for the stage on its screen
  send(m: ClientMessage | Record<string, unknown> | string | ArrayBuffer): void; // anything, sent once connected
  leave(code: string): Promise<Response>; // out of the game for good, over HTTP as the page does it
  drop(): Promise<void>; // its connection closes, as when the phone locks or loses its signal
  // Resolves once its instance has handled everything this phone sent, and this phone has received
  // what that caused (one connection's messages are handled in order).
  settle(): Promise<void>;
};

export type TestServer = Awaited<ReturnType<typeof startTestServer>>;

let counter = 0;
let runs = 0;

export async function startTestServer(o: ServerOptions = {}) {
  const prefix = `test-${process.pid}-${++runs}:`; // a fresh, separate set of games in a shared Redis
  const stores: Store[] = [];
  const shared = new MemoryStore();
  const instances = await Promise.all(
    Array.from({ length: o.instances ?? 2 }, async () => {
      const store = process.env.REDIS_URL ? new RedisStore(process.env.REDIS_URL, prefix) : shared;
      stores.push(store);
      const s = gameServer({ store, allowedOrigins: o.allowedOrigins ?? "", removeAfter: o.removeAfter, second: o.second });
      const http = createAdaptorServer({ fetch: s.app.fetch, websocket: { server: s.wss } });
      await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
      return { ...s, http, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
    }),
  );
  const url = instances[0].url;
  let turn = 0;
  const sockets = new Set<WebSocket>();

  const post = (to: string, body: unknown, headers: Record<string, string> = {}, at = url) =>
    fetch(at + to, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  // An upgrade request made by hand, to see the server's answer to it: 101 when it accepts.
  const upgrade = (to: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(url + to, {
        headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
      });
      req.on("upgrade", (res, socket) => (socket.destroy(), resolve(res.statusCode!)));
      req.on("response", (res) => (res.resume(), resolve(res.statusCode!)));
      req.on("error", reject);
      req.end();
    });

  // `id` reuses a player id, like the same browser tab coming back after a reload.
  function phone(id = `test-player-${++counter}`): Phone {
    const waiters = new Set<() => void>();
    const wake = () => {
      for (const w of [...waiters]) w();
    };
    // Resolves with what `found` returns once it isn't null, checked after every message.
    const waitFor = <T>(found: () => T | null, what: string, ms: number) =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(test);
          reject(new Error(`Timed out waiting for: ${what}. Last view: ${JSON.stringify(p.wv ?? p.view)}`));
        }, ms);
        const test = () => {
          const value = found();
          if (value === null) return;
          waiters.delete(test);
          clearTimeout(timer);
          resolve(value);
        };
        waiters.add(test);
        test();
      });
    let n = 0;
    const answers = new Map<number, (m: ServerMessage) => void>();
    const ask = <T>(m: (n: number) => ClientMessage, answer: (m: ServerMessage) => T) =>
      new Promise<T>((resolve, reject) => {
        const k = ++n;
        const timer = setTimeout(() => reject(new Error(`no answer to ${JSON.stringify(m(k))}`)), 5000);
        answers.set(k, (a) => (clearTimeout(timer), resolve(answer(a))));
        p.send(m(k));
      });
    // Each phone talks to one instance, the next one after the last phone's.
    const home = instances[turn++ % instances.length].url;
    const createGame = async (game: Omit<CreateGame, "player">) => {
      const r = (await (await post("/games", { player: id, ...game }, {}, home)).json()) as Result<{ code: string }>;
      if (r.ok) {
        const joined = await p.join(r.code);
        if (!joined.ok) throw new Error(`created ${r.code}, then couldn't join it: ${joined.error}`);
      }
      return r;
    };

    const p: Phone = {
      id,
      ws: null,
      view: null,
      wv: null,
      ended: null,
      closed: null,
      pongs: 0,
      until: (check, what, ms = 3000) => waitFor(() => (p.view && check(p.view) ? p.view : null), what, ms),
      untilW: (check, what, ms = 3000) => waitFor(() => (p.wv && check(p.wv) ? p.wv : null), what, ms),
      untilEnded: (ms = 3000) => waitFor(() => p.ended, "the game to end", ms),
      untilClosed: (ms = 3000) => waitFor(() => p.closed, "the connection to close", ms),
      create: (settings) => createGame({ game: "impostor", settings }),
      createWolves: (settings) => createGame({ game: "wolves", settings }),
      join(code, can = GAMES) {
        const ws = new WebSocket(`${home.replace(/^http/, "ws")}/games/${encodeURIComponent(code)}?player=${encodeURIComponent(id)}&can=${can.join(",")}`);
        sockets.add(ws);
        p.ws = ws;
        p.closed = null;
        let first: ((r: Result) => void) | null = null;
        const joined = new Promise<Result>((resolve) => (first = resolve));
        ws.onmessage = (e) => {
          if (e.data === "pong") return void p.pongs++, wake();
          const m = JSON.parse(String(e.data)) as ServerMessage;
          if (m.t === "room") {
            if (m.view.game === "wolves") p.wv = m.view;
            else p.view = m.view;
            first?.({ ok: true });
          } else if (m.t === "refused") first?.({ ok: false, error: m.error });
          else if (m.t === "ended") p.ended = m.code;
          else if (m.t === "named" || m.t === "synced") {
            answers.get(m.n)?.(m);
            answers.delete(m.n);
          }
          first = null;
          wake();
        };
        ws.onclose = (e) => {
          sockets.delete(ws);
          if (p.ws === ws) p.closed = e.code;
          first?.({ ok: false, error: "busy" }); // closed before saying anything
          wake();
        };
        return joined;
      },
      deal: (round = p.view!.round) => p.send({ t: "deal", round }),
      setName: (name) => ask((n) => ({ t: "name", n, name }), (m) => (m.t === "named" ? m.r : { ok: false, error: "busy" })),
      pick: (seat, witch) => p.send(witch ? { t: "pick", id: p.wv!.id, seat, witch } : { t: "pick", id: p.wv!.id, seat }),
      next: () => p.send({ t: "next", id: p.wv!.id }),
      send(m) {
        const ws = p.ws!;
        const data = typeof m === "string" || m instanceof ArrayBuffer ? m : JSON.stringify(m);
        if (ws.readyState === WebSocket.CONNECTING) ws.addEventListener("open", () => ws.send(data), { once: true });
        else ws.send(data);
      },
      leave: (code) => post(`/games/${code}/leave`, { player: id }, {}, home),
      async drop() {
        const ws = p.ws;
        if (!ws || ws.readyState === WebSocket.CLOSED) return;
        ws.close(1000);
        await p.untilClosed();
      },
      settle: () => ask((n) => ({ t: "sync", n }), () => undefined),
    };
    return p;
  }

  async function close() {
    for (const ws of sockets) ws.close();
    for (const i of instances) {
      i.wss.close();
      i.http.close();
      await i.close();
    }
    await Promise.all([...new Set(stores)].map((s) => s.close()));
  }

  return { url, instances, phone, post, upgrade, close };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
