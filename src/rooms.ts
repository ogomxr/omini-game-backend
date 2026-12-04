// One instance of the game server: the WebSockets connected to it, and the games they're in.
//
// A change to a game (game.ts) is made on the latest saved version and saved only if nobody saved
// meanwhile, else made again (store.ts). Every save is announced to the instances whose phones are in
// that game, and each sends its own phones their new views. On this instance, one change at a time
// per game, and a phone's messages in the order sent, so a phone that gets "synced" back has got what
// everything it sent before caused.

import type { WSContext } from "hono/ws";
import { isPlayerId, type ClientMessage, type CreateGame, type Result, type RoomError, type ServerMessage } from "../shared/protocol";
import {
  HEARTBEAT_MS,
  connect,
  disconnect,
  heartbeat,
  leave,
  message,
  newGame,
  nextDue,
  random,
  tidy,
  view,
  wolvesOf,
  type Context,
  type Game,
} from "./game";
import { decode, encode, type Store } from "./store";

export type RoomsOptions = {
  removeAfter?: number; // a phone offline this long is taken out of its game (default 15 minutes)
  second?: number; // milliseconds in a second of Wolves' clock (default 1000)
};

const SILENT_MS = 25_000; // a connection silent this long is dead: phones ping every 10 seconds
const MAX_TRIES = 30;

// A phone's connection to this instance.
type Socket = {
  ws: WSContext;
  player: string;
  conn: string; // this connection's id, in the game's list of who is online
  code: string;
  joined: boolean; // in the game, once its connection was saved
  heard: number; // when it last sent anything
  queue: Promise<void>; // its messages, handled in order
  shown: string | null; // the view it was sent last
};
// The latest version of a game this instance knows, and what announced it.
type Known = { id: string; version: number; game: Game | null };
type Announcement = { id: string; version: number; data: string | null };

export class Rooms {
  private sockets = new Map<string, Set<Socket>>(); // by game code
  private known = new Map<string, Known>(); // games with phones here
  private queues = new Map<string, Promise<unknown>>();
  private unlisten = new Map<string, Promise<() => Promise<void>>>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private beat: ReturnType<typeof setInterval>;
  private removeAfter: number;
  private second: number;

  constructor(
    private store: Store,
    o: RoomsOptions = {},
  ) {
    this.removeAfter = o.removeAfter ?? 15 * 60_000;
    this.second = o.second ?? 1000;
    this.beat = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
    this.beat.unref?.();
  }

  private context(ended: { yes: boolean }): Context {
    return { now: Date.now(), removeAfter: this.removeAfter, second: this.second, random, end: () => (ended.yes = true) };
  }

  // ---- Changing a game

  // One at a time per game on this instance.
  private serial<T>(code: string, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(code) ?? Promise.resolve()).then(task, task);
    const tail = run.catch(() => {});
    this.queues.set(code, tail);
    void tail.then(() => this.queues.get(code) === tail && this.queues.delete(code));
    return run;
  }

  // Applies `change` to the game with this code and saves it, if it changed anything. null: no such game.
  private change<T>(code: string, change: (g: Game, c: Context) => T): Promise<{ result: T; game: Game | null } | null> {
    return this.serial(code, async () => {
      for (let i = 0; i < MAX_TRIES; i++) {
        let saved = this.known.get(code);
        let version = saved?.version ?? 0;
        let before: string | null = saved?.game ? encode(saved.game) : null;
        if (!saved?.game) {
          const s = await this.store.get(code);
          if (!s) return null;
          version = s.version;
          before = s.data;
        }
        const game = decode<Game>(before!);
        const ended = { yes: false };
        const c = this.context(ended);
        tidy(game, c);
        const result = ended.yes ? (undefined as T) : change(game, c);
        const after = ended.yes ? null : encode(game);
        if (after === before) return { result, game };
        const announcement: Announcement = { id: game.id, version: version + 1, data: after };
        if (await this.store.put(code, version, after, JSON.stringify(announcement))) {
          this.apply(code, announcement);
          return { result, game: ended.yes ? null : game };
        }
        this.known.delete(code); // someone saved first: read it again
        await new Promise((r) => setTimeout(r, i * 5 * random()));
      }
      throw new Error(`game ${code} is too busy`);
    });
  }

  // A saved version of a game, by this instance or another: each phone here in it is sent its view.
  private apply(code: string, a: Announcement) {
    const sockets = this.sockets.get(code);
    if (!sockets?.size) return;
    const known = this.known.get(code);
    if (known && known.id === a.id && known.version >= a.version) return; // already here
    const game = a.data === null ? null : decode<Game>(a.data);
    this.known.set(code, { id: a.id, version: a.version, game });
    if (!game) {
      for (const s of sockets) {
        if (!s.joined) continue;
        this.send(s, { t: "ended", code });
        this.shut(s, 4000, "ended");
      }
      return this.schedule(code);
    }
    const c = this.context({ yes: false });
    const w = wolvesOf(game, c);
    const views = new Map<string, string>();
    for (const s of sockets) {
      if (!s.joined) continue;
      if (!game.players.some((p) => p.id === s.player)) {
        this.shut(s, 4001, "left"); // taken out of the game
        continue;
      }
      if (!views.has(s.player)) views.set(s.player, JSON.stringify({ t: "room", view: view(game, s.player, c, w) } satisfies ServerMessage));
      const shown = views.get(s.player)!;
      if (shown === s.shown) continue;
      s.shown = shown;
      this.raw(s, shown);
    }
    this.schedule(code);
  }

  // What is next due in a game with phones here, this instance sees to it on time. Others may too: the
  // first to save does it.
  private schedule(code: string) {
    clearTimeout(this.timers.get(code));
    this.timers.delete(code);
    const game = this.known.get(code)?.game;
    if (!game || !this.sockets.get(code)?.size) return;
    const due = nextDue(game, this.context({ yes: false }));
    if (due === null) return;
    const timer = setTimeout(() => void this.change(code, () => {}).catch(log), Math.max(0, due - Date.now()) + 5);
    timer.unref?.();
    this.timers.set(code, timer);
  }

  // Every connection here is still open; silent ones are not.
  private heartbeat() {
    const now = Date.now();
    for (const [code, sockets] of this.sockets) {
      for (const s of sockets) if (now - s.heard > SILENT_MS) this.shut(s, 4008, "silent");
      const open = [...sockets].filter((s) => s.joined).map(({ player, conn }) => ({ player, conn }));
      if (open.length) void this.change(code, (g, c) => heartbeat(g, open, c)).catch(log);
    }
  }

  private listen(code: string) {
    if (!this.unlisten.has(code))
      this.unlisten.set(
        code,
        this.store.listen(code, (m) => this.apply(code, JSON.parse(m) as Announcement)),
      );
    return this.unlisten.get(code)!;
  }
  private forget(code: string) {
    if (this.sockets.get(code)?.size) return;
    this.sockets.delete(code);
    this.known.delete(code);
    clearTimeout(this.timers.get(code));
    this.timers.delete(code);
    const unlisten = this.unlisten.get(code);
    this.unlisten.delete(code);
    void unlisten?.then((stop) => stop()).catch(log);
  }

  // ---- From the app (app.ts)

  // A new game, with a free 4-digit code.
  async create(a: CreateGame): Promise<Result<{ code: string }>> {
    for (let i = 0; i < 20; i++) {
      const code = String(1000 + Math.floor(random() * 9000));
      const game = newGame({ ...a, code }, this.context({ yes: false }));
      const data = encode(game);
      if (await this.store.put(code, 0, data, JSON.stringify({ id: game.id, version: 1, data } satisfies Announcement))) return { ok: true, code };
    }
    return { ok: false, error: "busy" };
  }

  async leave(code: string, player: string) {
    await this.change(code, (g, c) => leave(g, player, c));
  }

  // A phone's WebSocket has opened: into the game, or refused.
  open(ws: WSContext, code: string, player: string | null, can: string[]) {
    const s: Socket = { ws, player: player ?? "", conn: crypto.randomUUID(), code, joined: false, heard: Date.now(), queue: Promise.resolve(), shown: null };
    if (!this.sockets.has(code)) this.sockets.set(code, new Set());
    this.sockets.get(code)!.add(s);
    this.enqueue(s, async () => {
      if (!isPlayerId(player)) return this.refuse(s, "bad_request");
      await this.listen(code);
      const r = await this.change(code, (g, c) => connect(g, s.player, s.conn, can, c));
      const error: RoomError | null = !r?.game ? "not_found" : r.result;
      if (error) return this.refuse(s, error);
      s.joined = true; // the others were sent the game with it in it; now it is sent its own view
      this.sendView(s, r!.game!);
    });
    return s;
  }

  private sendView(s: Socket, game: Game) {
    const shown = JSON.stringify({ t: "room", view: view(game, s.player, this.context({ yes: false })) } satisfies ServerMessage);
    if (shown === s.shown) return;
    s.shown = shown;
    this.raw(s, shown);
  }

  message(s: Socket, data: unknown) {
    s.heard = Date.now();
    if (data === "ping") return this.raw(s, "pong");
    if (typeof data !== "string" || data.length > 10_000) return;
    let m: Partial<ClientMessage> & Record<string, unknown>;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    this.enqueue(s, async () => {
      if (!s.joined) return;
      if (m.t === "sync") {
        if (typeof m.n === "number") this.send(s, { t: "synced", n: m.n });
        return;
      }
      const r = await this.change(s.code, (g, c) => message(g, s.player, m, c));
      if (m.t === "name" && typeof m.n === "number") this.send(s, { t: "named", n: m.n, r: r?.result ?? { ok: false, error: "bad_request" } });
    });
  }

  closed(s: Socket) {
    if (!this.sockets.get(s.code)?.has(s)) return;
    this.enqueue(s, async () => {
      this.sockets.get(s.code)?.delete(s);
      if (s.joined) await this.change(s.code, (g, c) => disconnect(g, s.player, s.conn, c));
      s.joined = false;
      this.forget(s.code);
    });
  }

  async close() {
    clearInterval(this.beat);
    for (const sockets of this.sockets.values()) for (const s of sockets) this.shut(s, 1001, "going away");
    await Promise.all([...this.queues.values()]);
  }

  // ---- Sending

  private enqueue(s: Socket, task: () => Promise<void>) {
    s.queue = s.queue.then(task).catch((e) => {
      log(e);
      this.shut(s, 1011, "server error");
    });
  }
  private refuse(s: Socket, error: RoomError) {
    this.send(s, { t: "refused", error });
    this.shut(s, 4004, "refused");
  }
  private send(s: Socket, m: ServerMessage) {
    this.raw(s, JSON.stringify(m));
  }
  private raw(s: Socket, text: string) {
    try {
      if (s.ws.readyState === 1) s.ws.send(text);
    } catch {}
  }
  private shut(s: Socket, code: number, reason: string) {
    try {
      s.ws.close(code, reason);
    } catch {}
  }
}

const log = (e: unknown) => console.error(e instanceof Error ? e.message : e);
