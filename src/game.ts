// One game, as it is saved (store.ts), and what can happen to it. rooms.ts reads a game, applies one
// of these, and saves it if it changed. They change the game they're given, and never wait.
//
// Players have no seats: whoever connects to the game's address is added to it. The phone that created
// the game is its host and runs it: in Impostor it deals every round, to the players online at that
// moment. A phone that goes offline (locked screen, lost signal) keeps its place and its card, and is
// taken out if it stays away. When the host leaves, the game ends for everyone. A Wolves game is run
// by wolves.ts.
//
// Who is online: each connection is listed under its player with when its game server instance last
// said it was open. Instances say so every HEARTBEAT_MS; an instance that has stopped (Vercel stopped
// it, or it crashed) stops saying so, and after STALE_MS its connections count as closed.

import { MIN_PLAYERS, makeCard, maxImpostors, pairPool, shuffle, type Card } from "../shared/engine";
import { MAX_ROOM_PLAYERS, type ClientMessage, type CreateGame, type RoomError, type RoomSettings, type RoomView, type Result } from "../shared/protocol";
import type { WolvesView } from "../shared/wolves";
import { Wolves, type WolvesState } from "./wolves";

export const HEARTBEAT_MS = 15_000;
export const STALE_MS = 45_000;

export type Player = {
  id: string;
  conns: Record<string, number>; // its open connections: id → when last said to be open
  left: number; // when it last had no connection (for the host: since the game was made)
};
type Base = { id: string; code: string; host: string; players: Player[] }; // id: this game, not another with its code
export type ImpostorGame = Base & {
  game: "impostor";
  settings: RoomSettings;
  round: number;
  impostors: number;
  cards: Record<string, Card>; // this round's cards, by player id
  deck: number[]; // indexes of word pairs not used yet in this game
  lastPair: number; // index of the pair dealt last, -1 before the first deal
};
export type WolvesGame = Base & { game: "wolves"; wolves: WolvesState };
export type Game = ImpostorGame | WolvesGame;

// What a change needs to know, and how it says the game is over.
export type Context = {
  now: number;
  removeAfter: number; // a player offline this long is taken out (the host: the game ends)
  second: number; // milliseconds in a second of Wolves' clock
  random: () => number;
  end(): void;
};

export const random = () => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32;

export function newGame(a: CreateGame & { code: string }, c: Context): Game {
  const base: Base = { id: crypto.randomUUID(), code: a.code, host: a.player, players: [{ id: a.player, conns: {}, left: c.now }] };
  if (a.game === "wolves") return { ...base, game: "wolves", wolves: new Wolves(a.settings, a.player, hooks(base, c)).snapshot() };
  return { ...base, game: "impostor", settings: a.settings, round: 0, impostors: 0, cards: {}, deck: [], lastPair: -1 };
}

const isOnline = (p: Player, now: number) => Object.values(p.conns).some((t) => now - t < STALE_MS);
const player = (g: Game, id: string) => g.players.find((p) => p.id === id);

function hooks(g: Base, c: Context) {
  return {
    changed() {}, // the change is saved by whoever made it
    online: (id: string) => !!player(g as Game, id) && isOnline(player(g as Game, id)!, c.now),
    ids: () => g.players.map((p) => p.id),
    random: c.random,
    second: c.second,
  };
}

// Runs `act` on the Wolves game, and keeps what it changed.
function withWolves<T>(g: WolvesGame, c: Context, act: (w: Wolves) => T): T {
  const w = Wolves.restore(g.wolves, hooks(g, c));
  const result = act(w);
  g.wolves = w.snapshot();
  return result;
}

// Before every change: connections whose instance stopped vouching for them close, players offline
// too long are taken out, and a Wolves stage whose time is up ends.
export function tidy(g: Game, c: Context) {
  for (const p of g.players)
    for (const [conn, seen] of Object.entries(p.conns))
      if (c.now - seen >= STALE_MS) {
        delete p.conns[conn];
        p.left = Math.max(p.left, seen);
      }
  for (const p of [...g.players]) if (!isOnline(p, c.now) && c.now - p.left >= c.removeAfter) remove(g, p.id, c);
  if (g.game === "wolves") withWolves(g, c, (w) => w.tick(c.now));
}

// A phone connecting: into the game (back into its place, if it was in it), unless it can't be.
// `can`: the games the phone's pages can show.
export function connect(g: Game, id: string, conn: string, can: string[], c: Context): RoomError | null {
  let p = player(g, id);
  if (!can.includes(g.game)) return "not_found";
  if (!p && g.players.length >= MAX_ROOM_PLAYERS) return "full";
  if (!p) g.players.push((p = { id, conns: {}, left: c.now }));
  p.conns[conn] = c.now;
  return null;
}

export function disconnect(g: Game, id: string, conn: string, c: Context) {
  const p = player(g, id);
  if (!p || !(conn in p.conns)) return;
  delete p.conns[conn];
  p.left = c.now;
}

// The instance's connections are still open.
export function heartbeat(g: Game, conns: { player: string; conn: string }[], c: Context) {
  for (const { player: id, conn } of conns) {
    const p = player(g, id);
    if (p && conn in p.conns) p.conns[conn] = c.now;
  }
}

// Out of the game for good. The host leaving ends it.
export function leave(g: Game, id: string, c: Context) {
  remove(g, id, c);
}

function remove(g: Game, id: string, c: Context) {
  if (!player(g, id)) return;
  if (id === g.host) return c.end();
  g.players = g.players.filter((p) => p.id !== id);
  if (g.game === "wolves") withWolves(g, c, (w) => w.removed(id));
}

// A phone's message. Returns the answer to "name".
export function message(g: Game, id: string, m: Partial<ClientMessage> & Record<string, unknown>, c: Context): Result<{ name: string | null }> | undefined {
  if (m.t === "deal") deal(g, id, m.round, c);
  else if (m.t === "name") {
    const name = g.game === "wolves" ? withWolves(g, c, (w) => w.setName(id, m.name)) : undefined;
    return name === undefined ? { ok: false, error: "bad_request" } : { ok: true, name };
  } else if (g.game === "wolves" && m.t === "pick") withWolves(g, c, (w) => w.pick(id, m.id, m.seat, m.witch));
  else if (g.game === "wolves" && m.t === "next") withWolves(g, c, (w) => w.next(id, m.id));
}

// Impostor: the host deals the next round to everyone online. `round` is the round on the host's
// screen, so a second tap that lands after the deal doesn't skip a round.
function deal(g: Game, id: string, round: unknown, c: Context) {
  if (g.game !== "impostor" || id !== g.host || round !== g.round) return;
  const ids = g.players.filter((p) => isOnline(p, c.now)).map((p) => p.id);
  if (ids.length < MIN_PLAYERS) return;
  const pairs = pairPool(g.settings.category);
  // Words don't repeat in a game until the list runs out, and never twice in a row.
  if (g.deck.length === 0) {
    g.deck = shuffle([...pairs.keys()], c.random);
    const next = g.deck.length - 1;
    if (next > 0 && g.deck[next] === g.lastPair) [g.deck[0], g.deck[next]] = [g.deck[next], g.deck[0]];
  }
  g.lastPair = g.deck.pop()!;
  let [word, alt] = pairs[g.lastPair];
  if (c.random() < 0.5) [word, alt] = [alt, word];
  const k = Math.min(g.settings.impostors, maxImpostors(ids.length));
  const impostors = new Set(shuffle([...ids], c.random).slice(0, k));
  g.cards = Object.fromEntries(ids.map((pid) => [pid, makeCard(g.settings.mode, word, alt, impostors.has(pid))]));
  g.impostors = k;
  g.round += 1;
}

// What this player's phone is shown: only its own card or role.
export function view(g: Game, id: string, c: Context, w?: Wolves): RoomView | WolvesView {
  const online = g.players.filter((p) => isOnline(p, c.now)).map((p) => p.id);
  const room = { code: g.code, host: id === g.host, hostOnline: online.includes(g.host) };
  if (g.game === "wolves") return (w ?? Wolves.restore(g.wolves, hooks(g, c))).view(id, room);
  return {
    game: "impostor",
    ...room,
    settings: g.settings,
    round: g.round,
    players: g.players.length,
    online: online.length,
    impostors: g.round ? g.impostors : Math.min(g.settings.impostors, maxImpostors(online.length)),
    card: g.cards[id] ?? null,
  };
}
export const wolvesOf = (g: Game, c: Context) => (g.game === "wolves" ? Wolves.restore(g.wolves, hooks(g, c)) : undefined);

// When something is next due in this game without anyone doing anything: a connection going stale, a
// player offline long enough to be taken out, or the end of the Wolves stage's time.
export function nextDue(g: Game, c: Context): number | null {
  const times: number[] = [];
  for (const p of g.players) {
    const seen = Object.values(p.conns);
    if (seen.length) times.push(Math.min(...seen) + STALE_MS);
    if (!isOnline(p, c.now)) times.push(p.left + c.removeAfter);
  }
  const wake = g.game === "wolves" ? (g.wolves.wakeAt as number | null) : null;
  if (wake != null) times.push(wake);
  return times.length ? Math.min(...times) : null;
}
