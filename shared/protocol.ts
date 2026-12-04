// Messages between the phones and the game server (ogomxr/omini-game-backend). Shared by both sides.
// The pages and the game server (two Vercel projects) deploy separately, and phones keep old pages open
// all evening, so old pages meet a new server and the other way round: only ever add to these messages.

import { CATEGORY_COUNT, type Card, type Mode } from "./engine";
import type { WitchMove, WolvesSettings, WolvesView } from "./wolves";

// Goes up when the game server changes how a game plays. The server reports it at /version, so the
// live check can tell that the live server is still the previous one (see e2e/game.spec.ts).
//   1  everyone tapped Next round
//   2  the host deals every round, and the game ends when the host leaves; no With hint mode
//   3  game codes are 4 digits; no card says who goes first
//   4  a second game, Thieves & Police; every view says which game it is
//   5  Thieves & Police becomes Wolves (lib/wolves.ts), with a witch and a hunter
//   6  the game server moves from socket.io on Render to Hono with WebSockets on Vercel
export const GAME_VERSION = 6;

// The games. Impostor is the first one: pages and servers from before only know it.
export type GameKind = "impostor" | "wolves";
export const GAMES: readonly GameKind[] = ["impostor", "wolves"];

// Game codes are 4 digits, 1000 to 9999, so phones type them on the number pad.
export const CODE_LENGTH = 4;
export const MAX_ROOM_PLAYERS = 30;

export type RoomSettings = { impostors: number; category: number; mode: Mode };
export type RoomError = "not_found" | "full" | "busy" | "bad_request";

const isInt = (v: unknown, min: number, max: number): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

// Settings from a message or from storage, if they are valid. Mode 1 (With hint, now gone) is Classic.
export function parseSettings(raw: unknown): RoomSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const { impostors, category, mode } = raw as Record<string, unknown>;
  if (!isInt(impostors, 1, 3) || !isInt(category, 0, CATEGORY_COUNT - 1) || !isInt(mode, 0, 2)) return null;
  return { impostors, category, mode: mode === 2 ? 2 : 0 };
}

// One player's view of an Impostor room. It never contains anyone else's card.
export type RoomView = {
  game: "impostor";
  code: string;
  settings: RoomSettings;
  round: number; // 0 = lobby, waiting for the first deal
  players: number; // everyone in the room, including phones that are offline for now
  online: number;
  impostors: number; // this round's impostors (in the lobby: how many there would be right now)
  host: boolean; // you created the game: you deal every round, and the game ends when you leave
  hostOnline: boolean; // nobody can deal while the host is offline
  card: Card | null; // null in the lobby, or if this round was dealt while you weren't online
};

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: RoomError };

// ---- How phones talk to the game server (omini-game-backend: Hono on Vercel, the games in Redis)
//
//   POST /games                    a new game: CreateGame, answered with Result<{ code }>
//   GET  /games/:code  (WebSocket) the game itself, ?player=…&can=impostor,wolves: connecting puts the
//                                  phone in the game (back in its seat, after a reload or a lost
//                                  connection), and every change comes as a view
//   POST /games/:code/leave        { player }: out of the game for good (the host: the game ends)
//   GET  /healthz, GET /version    for checks
//
// On the WebSocket, phones send "ping" every few seconds and get "pong": a connection silent for longer
// is dead (a locked phone, a lost signal), and both sides close it. Everything else is JSON.

export type CreateGame = { player: string } & ({ game: "impostor"; settings: RoomSettings } | { game: "wolves"; settings: WolvesSettings });

export type ClientMessage =
  // Impostor, host only: deal the next round to everyone online. `round` is the round on the host's
  // screen (0 in the lobby), so a second tap that lands after the deal doesn't skip a round.
  | { t: "deal"; round: number }
  // Wolves: your name, which puts you in the next game (null: not playing on this phone, as for the
  // host's shared screen). Answered by "named" with the same `n`: the name as given, made unique.
  | { t: "name"; n: number; name: string | null }
  // Wolves: your choice in this stage (`id` from the view): whom to kill, check, protect or poison at
  // night, whom to shoot as the hunter, whom to nominate or vote for by day. null: nobody (or take back
  // a choice). `witch`: the witch's saving potion (seat: the wolves' choice, or null to take it back),
  // her poison (the default), or that she has finished.
  | { t: "pick"; id: number; seat: number | null; witch?: WitchMove }
  // Wolves, host only: go on to the next stage (deal, start the night, the mayor's next turn, start
  // the vote, end it early, a new game). `id` is the stage on the host's screen.
  | { t: "next"; id: number }
  // Answered by "synced" with the same `n` once everything this phone sent before it has been handled,
  // and what that caused has been sent (tests wait for it).
  | { t: "sync"; n: number };

export type ServerMessage =
  | { t: "room"; view: RoomView | WolvesView }
  | { t: "named"; n: number; r: Result<{ name: string | null }> }
  | { t: "synced"; n: number }
  // The game is over for everyone: the host left it, or stayed offline too long. The server closes.
  | { t: "ended"; code: string }
  // This phone can't be in this game: there is no such game (any more), or it is full. The server closes.
  | { t: "refused"; error: RoomError };

// A typed code without spaces or dashes.
export const normalizeCode = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const isCode = (s: string) => new RegExp(`^\\d{${CODE_LENGTH}}$`).test(s);
// Player ids: each tab makes its own (components/useRoom.ts).
export const isPlayerId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v);
