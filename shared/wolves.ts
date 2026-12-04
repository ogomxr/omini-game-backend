// Wolves (Чоно): the rules, shared by the phones and the game server, which runs each game
// (src/wolves.ts in omini-game-backend). A party game of the Mafia and Werewolf family. At night
// the village sleeps: the wolves choose someone to kill, the seer checks one person, the doctor
// protects one, and the witch can save the wolves' victim or poison someone, each once per game. By
// day everyone talks, nominates suspects and votes one of them out. A hunter who dies takes someone
// with him. The village wins once every wolf is out; the wolves win once they are as many as
// everyone else.

import { shuffle } from "./engine";

export type Role = "wolf" | "seer" | "doctor" | "witch" | "hunter" | "traitor" | "villager";
export const ROLES: readonly Role[] = ["wolf", "seer", "doctor", "witch", "hunter", "traitor", "villager"];
// The roles a game can leave out, in the order they are dealt: with few players, the last ones are left
// out, so that at least one villager remains.
export type Special = "seer" | "witch" | "hunter" | "doctor" | "traitor";
export const SPECIALS: readonly Special[] = ["seer", "witch", "hunter", "doctor", "traitor"];
export type Cast = Record<Role, number>; // how many of each role a game has

// A game's stages. "cards": everyone looks at their role. Then night, talk, nominations, vote and its
// verdict repeat until one side has won. "hunter": a hunter has died, and shoots someone.
export type Stage = "lobby" | "cards" | "night" | "hunter" | "talk" | "nominate" | "vote" | "verdict" | "end";
// The night's turns: everyone closes their eyes ("sleep"), then each role wakes in turn. The hunter
// doesn't wake: he acts when he dies.
export type Step = "sleep" | Turn;
export type Turn = "wolves" | "seer" | "traitor" | "doctor" | "witch";
export const TURN_ROLE: Record<Turn, Role> = { wolves: "wolf", seer: "seer", traitor: "traitor", doctor: "doctor", witch: "witch" };
export type Winner = "village" | "wolves";
// Who runs the game. "app": the app calls each role at night, keeps the time and counts the votes,
// and everyone plays. "host": the host is the mayor, who reads out the calls, presses the buttons
// and doesn't play.
export type Mayor = "app" | "host";
export type WolvesSettings = { mayor: Mayor; wolves: number; talk: number } & Record<Special, boolean>;

export const MIN_PLAYERS = 4;
export const TALK_SECONDS: readonly number[] = [60, 120, 180, 300];
export const NOMINATE_SECONDS = 20;
export const VOTE_SECONDS = 20;
export const SHOOT_SECONDS = 20; // the hunter's time to choose
export const NAME_MAX = 20;
export const DEFAULT_SETTINGS: WolvesSettings = {
  mayor: "app",
  wolves: 1,
  seer: true,
  witch: true,
  hunter: true,
  doctor: true,
  traitor: false,
  talk: 120,
};

// 1 wolf up to 6 players, 2 from 7, 3 from 10.
export const maxWolves = (players: number) => Math.max(1, Math.min(3, Math.floor((players - 1) / 3)));

// The roles a game of `players` gets with these settings. Everyone else is a villager.
export function castFor(s: WolvesSettings, players: number): Cast {
  const cast: Cast = { wolf: Math.min(s.wolves, maxWolves(players)), seer: 0, doctor: 0, witch: 0, hunter: 0, traitor: 0, villager: 0 };
  let room = players - cast.wolf - 1; // at least one villager
  for (const role of SPECIALS)
    if (s[role] && room > 0) {
      cast[role] = 1;
      room -= 1;
    }
  cast.villager = Math.max(0, players - ROLES.reduce((n, r) => n + cast[r], 0));
  return cast;
}

// The night's steps, in order, for the roles a game has.
export function nightSteps(cast: Cast): Step[] {
  const steps: Step[] = ["sleep", "wolves"];
  for (const turn of ["seer", "traitor", "doctor", "witch"] as const) if (cast[TURN_ROLE[turn]]) steps.push(turn);
  return steps;
}

// Settings from a message or from storage, if they are valid.
export function parseWolvesSettings(raw: unknown): WolvesSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.mayor !== "app" && r.mayor !== "host") return null;
  if (!Number.isInteger(r.wolves) || (r.wolves as number) < 1 || (r.wolves as number) > 3) return null;
  if (typeof r.talk !== "number" || !TALK_SECONDS.includes(r.talk)) return null;
  if (!SPECIALS.every((role) => typeof r[role] === "boolean")) return null;
  const roles = Object.fromEntries(SPECIALS.map((role) => [role, r[role] as boolean])) as Record<Special, boolean>;
  return { mayor: r.mayor, wolves: r.wolves as number, talk: r.talk, ...roles };
}

// Each player's role, at random.
export function dealRoles<T>(players: T[], cast: Cast, random: () => number): Map<T, Role> {
  const order = shuffle([...players], random);
  const roles = new Map<T, Role>();
  let i = 0;
  for (const role of ROLES) for (let k = 0; k < cast[role] && i < order.length; k++) roles.set(order[i++], role);
  return roles;
}

// Whom the wolves kill: the one they agreed on, or else the one most of them chose (a tie decided at
// random). Nobody if none of them chose.
export function wolvesChoice(picks: (number | null)[], random: () => number): number | null {
  const counts = new Map<number, number>();
  for (const p of picks) if (p !== null) counts.set(p, (counts.get(p) ?? 0) + 1);
  if (counts.size === 0) return null;
  const top = Math.max(...counts.values());
  const best = [...counts].filter(([, n]) => n === top).map(([seat]) => seat);
  return best[Math.floor(random() * best.length)];
}

// The vote's result. Each ballot names a nominee, or null for "no one". The nominee with the most
// votes is out, unless another nominee, or "no one", has as many.
export function verdict(ballots: (number | null)[]): { out: number | null; tie: boolean } {
  const counts = new Map<number | null, number>();
  for (const b of ballots) counts.set(b, (counts.get(b) ?? 0) + 1);
  if (counts.size === 0) return { out: null, tie: false };
  const top = Math.max(...counts.values());
  const best = [...counts].filter(([, n]) => n === top).map(([seat]) => seat);
  return best.length > 1 ? { out: null, tie: true } : { out: best[0], tie: false };
}

// Who has won, from the roles still in the game. The traitor counts with the village here: he can't
// kill, only help the wolves by talking (he wins with them).
export function winner(roles: Role[]): Winner | null {
  const wolves = roles.filter((r) => r === "wolf").length;
  if (wolves === 0) return "village";
  return wolves >= roles.length - wolves ? "wolves" : null;
}

// A name as typed, tidied: no control characters, single spaces, at most NAME_MAX characters.
export function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/\p{C}/gu, "").replace(/\s+/g, " ").trim();
  return [...name].slice(0, NAME_MAX).join("").trim() || null;
}

// ---- What a phone receives (see src/wolves.ts in omini-game-backend). Only ever add to these:
// phones keep old pages open.

export type Out = "night" | "vote" | "shot" | "left";
export type Player = {
  seat: number; // this player's number in the room, which choices name
  name: string;
  online: boolean;
  playing: boolean; // dealt into this game (nobody is in the lobby; people who joined later aren't)
  alive: boolean; // still in this game
  out?: Out; // how they went out of it
  outDay?: number; // on which night or day
  // Only when you may know it: everyone's once the game is over, all of them for the mayor, fellow
  // wolves for a wolf, and the wolves for the traitor. Your own is `role` in the view.
  role?: Role;
};
export type Choice = "kill" | "check" | "heal" | "poison" | "shoot" | "nominate" | "vote";
export type Action = {
  kind: Choice;
  options: number[]; // the seats you can choose
  pick: number | null; // your choice so far
  passed: boolean; // nominate, vote: you chose nobody
  done: boolean; // check: made, and the answer is in `checks`; poison: the witch has finished
};
// What the witch can do on her turn, and has done so far. Each potion works once per game.
export type WitchTurn = {
  target: number | null; // whom the wolves chose tonight
  save: boolean; // she saves them
  poison: number | null; // whom she poisons
  canSave: boolean; // her saving potion is still full
  canPoison: boolean; // her poison too
  done: boolean;
};
// The witch's choices in a pick message (lib/protocol.ts): her saving potion, her poison (when none is
// named), or that she has finished.
export type WitchMove = "save" | "poison" | "done";
// A hunter who died: whom he shot, once he has (null: no one).
export type Hunter = { seat: number; shot?: number | null };
export type Check = { seat: number; wolf: boolean; day: number };
// Why the verdict is what it is: someone is out, a tie, "no one" won the vote, nobody was nominated.
export type Outcome = "out" | "tie" | "none" | "nobody";

export type WolvesView = {
  game: "wolves";
  code: string;
  settings: WolvesSettings;
  host: boolean; // you created the game: you run it (and are the mayor, if settings.mayor is "host")
  hostOnline: boolean;
  you: number | null; // your seat; null until you enter a name (and always for the mayor)
  waiting: number; // phones in the room that haven't entered a name yet
  players: Player[]; // everyone who entered a name, by seat
  cast: Cast | null; // this game's roles; null in the lobby
  stage: Stage;
  step: Step | null; // the night's turn
  id: number; // goes up at every stage and turn: choices and the host's Next name it, so a late tap doesn't count for the next one
  day: number; // night 1 is followed by day 1
  left: number | null; // milliseconds left on the clock, if there's one you should see
  role: Role | null; // your role in this game
  act: Action | null; // what you can choose right now
  picks?: { seat: number; pick: number | null }[]; // the wolves' turn, for the wolves and the mayor: each wolf's choice
  checks?: Check[]; // the seer's checks, for the seer and the mayor
  healed?: number | null; // for the doctor and the mayor: who was protected last night, who can't be tonight
  heal?: number | null; // for the mayor: whom the doctor protects tonight
  witch?: WitchTurn; // the witch's turn, for the witch and the mayor
  potions?: { save: boolean; poison: boolean }; // for the witch and the mayor: the potions she still has
  saved?: number[]; // for the mayor, by day: whom the doctor or the witch saved last night
  died?: number[]; // by day, and at the end: who died last night
  hunter?: Hunter; // a hunter who died: on the verdict that put him out, while he shoots, and the day and end after
  nominated?: { seat: number; by: number[] }[]; // the nominations, the vote and its verdict: who was nominated, by whom
  votes?: { seat: number | null; by: number[] }[]; // the vote and its verdict: who voted for whom (null: no one)
  out?: number | null; // the verdict, and the end: who was voted out
  outcome?: Outcome | null;
  winner?: Winner | null; // the end
};
