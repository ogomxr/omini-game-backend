// One game room of Wolves (the rules are in shared/wolves.ts). It deals the roles, keeps the night's
// choices and runs the clock: the talk, the nominations, the vote and the hunter's shot, and the whole
// night when the app is the mayor. Every phone gets a view with only what it may know (view()).
//
// Its room (room.ts) saves it after every change and brings it back when the room wakes up: every
// field but `hooks` is the game's state, saved as it is (storage keeps Maps). The clock is a time to
// wake up at (wakeAt), which the room turns into an alarm, and then calls tick().

import {
  MIN_PLAYERS,
  NOMINATE_SECONDS,
  SHOOT_SECONDS,
  TURN_ROLE,
  VOTE_SECONDS,
  castFor,
  cleanName,
  dealRoles,
  nightSteps,
  verdict,
  winner,
  wolvesChoice,
  type Action,
  type Cast,
  type Check,
  type Choice,
  type Out,
  type Outcome,
  type Player,
  type Role,
  type Stage,
  type Step,
  type Turn,
  type Winner,
  type WolvesSettings,
  type WolvesView,
} from "../shared/wolves";

// When the app is the mayor, the night's parts last this many seconds. A turn ends once it's taken,
// but not before its shortest time, and a turn nobody is left to take still lasts a while: how long
// the night takes mustn't give away who is still in the game.
const SLEEP = 6;
const TRAITOR = 8; // he only looks at the wolves
const TURN: Record<"wolves" | "seer" | "doctor" | "witch", [shortest: number, longest: number]> = {
  wolves: [12, 45],
  seer: [10, 30],
  doctor: [10, 30],
  witch: [10, 30],
};
const ABSENT_EXTRA = 6;
const VERDICT = 8; // then night falls, or the hunter shoots
const SHOT = 6; // the hunter's shot stays on screen this long, then the game goes on

type Member = { id: string; seat: number; name: string; role: Role; alive: boolean; out?: Out; outDay?: number };
type Tally<T> = { seat: T; by: number[] }[]; // who chose whom
// A hunter who died, and what comes after his shot: the day's talk (he died at night) or the night
// (he was voted out). `shot` is set once he has shot (null: no one).
type DeadHunter = { id: string; seat: number; shot?: number | null; then: "talk" | "night" };

export type WolvesHooks = {
  changed(): void; // send every phone its view again
  online(id: string): boolean; // whether this player's phone is connected
  ids(): string[]; // the players in the room
  random(): number;
  second: number; // milliseconds in a second of the game's clock (tests make it short)
};

export type WolvesState = Record<string, unknown>; // what snapshot() saves

export class Wolves {
  private names = new Map<string, { seat: number; name: string }>(); // everyone in the room who entered a name
  private nextSeat = 1;
  private members = new Map<string, Member>(); // this game's players, by player id
  private cast: Cast | null = null;
  private steps: Step[] = [];
  private stage: Stage = "lobby";
  private step: Step | null = null;
  private id = 0;
  private day = 0;
  private started = 0; // when this stage or turn began
  private deadline: number | null = null; // when its clock runs out
  private wakeAt: number | null = null; // when the game goes on by itself
  // the witch's potions, for the whole game
  private potions = { save: true, poison: true };
  // tonight
  private kills = new Map<string, number | null>(); // each wolf's choice
  private target: number | null = null; // the wolves' choice, once their turn is over
  private checked = false;
  private heal: number | null = null;
  private lastHeal: number | null = null;
  private witchSave = false;
  private witchPoison: number | null = null;
  private witchDone = false;
  private checks: Check[] = [];
  private died: number[] = [];
  private saved: number[] = [];
  private hunter: DeadHunter | null = null;
  // today
  private nominations = new Map<string, number | null>(); // null: nobody
  private votes = new Map<string, number | null>(); // null: no one
  private ballots: Tally<number | null> = []; // the vote as it was counted, for its verdict
  private out: number | null = null;
  private outcome: Outcome | null = null;
  private won: Winner | null = null;

  constructor(
    readonly settings: WolvesSettings,
    private readonly host: string,
    private readonly hooks: WolvesHooks,
  ) {}

  // The game's state, to save; and a game brought back from it.
  snapshot(): WolvesState {
    const { hooks: _, ...state } = this as unknown as Record<string, unknown>;
    return state;
  }
  static restore(state: WolvesState, hooks: WolvesHooks): Wolves {
    const game = new Wolves(state.settings as WolvesSettings, state.host as string, hooks);
    return Object.assign(game, state);
  }

  // When the game goes on by itself next, if it does: the room sets an alarm for it.
  nextWake(): number | null {
    return this.wakeAt;
  }
  // The room's alarm: the stage's time is up.
  tick(now: number) {
    if (this.wakeAt === null || now < this.wakeAt) return;
    this.wakeAt = null;
    this.advance();
  }

  private get app() {
    return this.settings.mayor === "app";
  }
  private get playing() {
    return this.stage !== "lobby" && this.stage !== "end";
  }
  private living() {
    return [...this.members.values()].filter((m) => m.alive);
  }
  private actors(turn: Turn) {
    return this.living().filter((m) => m.role === TURN_ROLE[turn]);
  }
  private at(seat: number) {
    for (const m of this.members.values()) if (m.seat === seat) return m;
    return undefined;
  }
  // The hunter is choosing whom to shoot.
  private aiming() {
    return this.stage === "hunter" && this.hunter?.shot === undefined;
  }
  // The wolves' choice, if that player is still in the game.
  private victim() {
    return this.target !== null && this.at(this.target)?.alive ? this.target : null;
  }
  private witchCanAct() {
    return (this.potions.save && this.victim() !== null) || this.potions.poison;
  }

  // A phone's name, which puts it in the next game; null takes it out again (the host's phone used
  // as a shared screen, such as a TV). Returns the name given, made unique, or undefined if refused:
  // the mayor doesn't play, and players keep their names until their game is over.
  setName(id: string, raw: unknown): string | null | undefined {
    if ((id === this.host && !this.app) || (this.members.has(id) && this.playing)) return undefined;
    if (raw === null) {
      this.names.delete(id);
      this.hooks.changed();
      return null;
    }
    const name = cleanName(raw);
    if (!name) return undefined;
    const taken = new Set([...this.names].filter(([other]) => other !== id).map(([, n]) => n.name.toLowerCase()));
    let unique = name;
    for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${name} ${n}`;
    this.names.set(id, { seat: this.names.get(id)?.seat ?? this.nextSeat++, name: unique });
    this.hooks.changed();
    return unique;
  }

  // Host only. `id` is the stage on the host's screen, so a double tap doesn't skip one. Nobody can
  // hurry the app's night, or a hunter choosing whom to shoot.
  next(by: string, id: unknown) {
    if (by !== this.host || id !== this.id) return;
    if (this.app && (this.stage === "night" || this.aiming())) return;
    this.advance();
  }

  private advance() {
    switch (this.stage) {
      case "lobby":
        return this.deal();
      case "cards":
        return this.nightfall();
      case "verdict":
        return this.hunter && this.hunter.shot === undefined ? this.go("hunter") : this.nightfall();
      case "night": {
        if (this.step === "wolves") this.target = wolvesChoice(this.actors("wolves").map((m) => this.kills.get(m.id) ?? null), this.hooks.random);
        const next = this.steps[this.steps.indexOf(this.step!) + 1];
        return next ? this.go("night", next) : this.dawn();
      }
      case "hunter":
        if (this.aiming()) return this.shoot(null); // out of time
        return this.hunter!.then === "talk" ? this.go("talk") : this.nightfall();
      case "talk":
        return this.go("nominate");
      case "nominate":
        if (this.nominees().length) return this.go("vote");
        this.outcome = "nobody";
        return this.go("verdict");
      case "vote":
        return this.count();
      case "end":
        this.members = new Map();
        this.cast = null;
        return this.go("lobby");
    }
  }

  // To everyone online who entered a name.
  private deal() {
    const ids = [...this.names.keys()].filter((id) => this.hooks.online(id));
    if (ids.length < MIN_PLAYERS) return;
    this.cast = castFor(this.settings, ids.length);
    const roles = dealRoles(ids, this.cast, this.hooks.random);
    this.members = new Map(ids.map((id) => [id, { id, ...this.names.get(id)!, role: roles.get(id)!, alive: true }]));
    this.steps = nightSteps(this.cast);
    this.day = 0;
    this.lastHeal = null;
    this.checks = [];
    this.potions = { save: true, poison: true };
    this.ballots = [];
    this.died = [];
    this.saved = [];
    this.hunter = null;
    this.out = this.outcome = this.won = null;
    this.go("cards");
  }

  private nightfall() {
    this.day += 1;
    this.kills.clear();
    this.target = null;
    this.checked = false;
    this.heal = null;
    this.witchSave = false;
    this.witchPoison = null;
    this.witchDone = false;
    this.died = [];
    this.saved = [];
    this.hunter = null;
    this.out = this.outcome = null;
    this.nominations.clear();
    this.votes.clear();
    this.ballots = [];
    this.go("night", "sleep");
  }

  // Morning: the wolves' choice dies, unless the doctor protected them or the witch saved them, and
  // whoever the witch poisoned dies too.
  private dawn() {
    const deaths = new Set<number>();
    const victim = this.victim();
    if (victim !== null) {
      if (this.heal === victim || this.witchSave) this.saved = [victim];
      else deaths.add(victim);
    }
    if (this.witchSave) this.potions.save = false;
    if (this.witchPoison !== null) {
      this.potions.poison = false;
      if (this.at(this.witchPoison)?.alive) deaths.add(this.witchPoison);
    }
    this.lastHeal = this.heal;
    this.died = [...deaths].sort((a, b) => a - b);
    for (const seat of this.died) this.remove(this.at(seat)!, "night");
    this.afterDeaths(this.died, "talk");
  }

  // The vote's verdict. Votes for someone who has left meanwhile don't count.
  private count() {
    this.ballots = this.tally(this.votes, true); // before whoever is voted out is out
    const ballots = this.living()
      .map((m) => this.votes.get(m.id))
      .filter((b): b is number | null => b === null || (b !== undefined && !!this.at(b)?.alive));
    const { out, tie } = verdict(ballots);
    const m = out === null ? undefined : this.at(out);
    this.died = []; // the morning's news is old now
    this.hunter = null;
    if (m) {
      this.remove(m, "vote");
      this.out = m.seat;
      this.outcome = "out";
    } else this.outcome = tie ? "tie" : "none";
    this.afterDeaths(m ? [m.seat] : [], "verdict");
  }

  // After deaths at dawn or by vote, a hunter among the dead shoots, unless the village has won
  // already: his shot can still change who wins, so the game isn't over before it. A hunter voted out
  // shoots after the verdict.
  private afterDeaths(seats: number[], next: "talk" | "verdict") {
    const hunter = seats.map((s) => this.at(s)!).find((m) => m.role === "hunter");
    if (hunter && winner(this.living().map((m) => m.role)) !== "village") {
      this.hunter = { id: hunter.id, seat: hunter.seat, then: next === "talk" ? "talk" : "night" };
      return this.go(next === "talk" ? "hunter" : "verdict");
    }
    if (!this.over()) this.go(next);
  }

  // The hunter's shot (null: no one, or he ran out of time).
  private shoot(seat: number | null) {
    const target = seat === null ? undefined : this.at(seat);
    const hit = target?.alive ? target : undefined;
    this.hunter!.shot = hit ? hit.seat : null;
    if (hit) this.remove(hit, "shot");
    if (!this.over()) this.go("hunter");
  }

  private remove(m: Member, how: Out) {
    m.alive = false;
    m.out = how;
    m.outDay = this.day;
  }

  // Ends the game once a side has won.
  private over() {
    const w = winner(this.living().map((m) => m.role));
    if (!w) return false;
    this.won = w;
    this.go("end");
    return true;
  }

  private nominees() {
    const seats = new Set<number>();
    for (const [id, seat] of this.nominations) if (seat !== null && this.members.get(id)?.alive && this.at(seat)?.alive) seats.add(seat);
    return [...seats].sort((a, b) => a - b);
  }

  private go(stage: Stage, step: Step | null = null) {
    this.stage = stage;
    this.step = step;
    this.id += 1;
    this.started = Date.now();
    this.stopClock();
    if (stage === "night") this.startTurn();
    else if (stage === "talk") this.clock(this.settings.talk, this.app); // the mayor starts the vote
    else if (stage === "nominate") this.clock(NOMINATE_SECONDS, true);
    else if (stage === "vote") this.clock(VOTE_SECONDS, true);
    else if (stage === "verdict" && this.app) this.clock(VERDICT, true);
    else if (stage === "hunter" && this.aiming()) this.clock(SHOOT_SECONDS, true);
    else if (stage === "hunter" && this.app) this.clock(SHOT, true);
    this.hooks.changed();
  }

  // The stage's clock. `advance`: when it runs out, the game goes on by itself.
  private clock(seconds: number, advance: boolean) {
    this.deadline = this.started + seconds * this.hooks.second;
    if (advance) this.wake(this.deadline);
  }

  // Every new stage stops the clock (go()), so a wake-up is always for the stage on screen.
  private wake(at: number) {
    this.wakeAt = at;
  }

  private stopClock() {
    this.wakeAt = null;
    this.deadline = null;
  }

  // When the app is the mayor, it moves the night on. The mayor does it with Next.
  private startTurn() {
    if (!this.app) return;
    const step = this.step!;
    if (step === "sleep") return this.clock(SLEEP, true);
    if (step === "traitor") return this.clock(TRAITOR, true);
    const [shortest, longest] = TURN[step];
    if (this.actors(step).length === 0 || (step === "witch" && !this.witchCanAct()))
      return this.clock(shortest + this.hooks.random() * ABSENT_EXTRA, true);
    this.clock(longest, true);
  }

  // When the app is the mayor, a turn that has been taken ends early, but not before its shortest time.
  private taken() {
    const step = this.step;
    if (!this.app || this.stage !== "night" || !step || step === "sleep" || step === "traitor") return;
    const actors = this.actors(step);
    let done = actors.length === 0; // the last of them left
    if (!done && step === "wolves") {
      const picks = actors.map((m) => this.kills.get(m.id) ?? null);
      done = picks[0] !== null && picks.every((p) => p === picks[0]);
    } else if (!done && step === "seer") done = this.checked;
    else if (!done && step === "doctor") done = this.heal !== null;
    else if (!done) done = this.witchDone || !this.witchCanAct();
    if (!done) return;
    const end = Math.max(this.started + TURN[step][0] * this.hooks.second, Date.now());
    if (this.deadline !== null && end >= this.deadline) return;
    this.deadline = end;
    this.wake(end);
  }

  // What this player can choose right now, if anything.
  private options(m: Member | undefined): { kind: Choice; seats: number[] } | null {
    if (this.aiming()) return m && m.id === this.hunter!.id ? { kind: "shoot", seats: this.living().map((o) => o.seat) } : null;
    if (!m?.alive) return null;
    const living = this.living();
    const others = living.filter((o) => o !== m).map((o) => o.seat);
    if (this.stage === "nominate") return { kind: "nominate", seats: others };
    if (this.stage === "vote") return { kind: "vote", seats: this.nominees().filter((s) => s !== m.seat) };
    const step = this.step;
    if (this.stage !== "night" || !step || step === "sleep" || step === "traitor" || TURN_ROLE[step] !== m.role) return null;
    if (step === "wolves") return { kind: "kill", seats: living.filter((o) => o.role !== "wolf").map((o) => o.seat) };
    if (step === "seer") return { kind: "check", seats: others };
    if (step === "doctor") return { kind: "heal", seats: living.map((o) => o.seat).filter((s) => s !== this.lastHeal) }; // not the same person two nights running
    return { kind: "poison", seats: this.potions.poison ? others : [] };
  }

  // `id` is the stage on the player's screen: a choice made for one that is over doesn't count. `move`
  // is the witch's: her saving potion, her poison, or that she has finished.
  pick(by: string, id: unknown, seat: unknown, move?: unknown) {
    const o = this.options(this.members.get(by));
    if (!o || id !== this.id || !(seat === null || typeof seat === "number")) return;
    if (o.kind === "poison") return this.witch(seat, move, o.seats);
    if (seat !== null && !o.seats.includes(seat)) return;
    if (o.kind === "shoot") return this.shoot(seat);
    if (o.kind === "kill") this.kills.set(by, seat);
    else if (o.kind === "check") {
      if (seat === null || this.checked) return; // one check a night, and it can't be taken back
      this.checked = true;
      this.checks.push({ seat, wolf: this.at(seat)!.role === "wolf", day: this.day });
    } else if (o.kind === "heal") this.heal = seat;
    else if (o.kind === "nominate") this.nominations.set(by, seat);
    else this.votes.set(by, seat);
    if (!this.settle()) this.hooks.changed();
  }

  // The witch's turn: her saving potion is for the wolves' choice only, her poison for anyone else.
  // She can change her mind until she says she has finished, or her turn ends.
  private witch(seat: number | null, move: unknown, others: number[]) {
    if (this.witchDone) return;
    if (move === "save") {
      const victim = this.victim();
      if (!this.potions.save || victim === null || (seat !== null && seat !== victim)) return;
      this.witchSave = seat !== null;
    } else if (move === "done") this.witchDone = true;
    else if (move === undefined || move === "poison") {
      if (!this.potions.poison || (seat !== null && !others.includes(seat))) return;
      this.witchPoison = seat;
    } else return;
    if (!this.settle()) this.hooks.changed();
  }

  // After a choice, or someone leaving: the nominations and the vote end once everyone still in has
  // chosen, and a night turn once it is taken. Returns true if the game moved on (and told everyone).
  private settle() {
    if (this.stage === "nominate" || this.stage === "vote") {
      const chosen = this.stage === "nominate" ? this.nominations : this.votes;
      if (this.living().every((m) => chosen.has(m.id))) {
        this.advance();
        return true;
      }
    }
    this.taken();
    return false;
  }

  // A player has left the room, or stayed offline too long. In a game, they're out of it.
  removed(id: string) {
    this.names.delete(id);
    if (this.hunter?.id === id && this.hunter.shot === undefined) {
      // A dead hunter who leaves before shooting takes no one.
      if (this.aiming()) return this.shoot(null);
      this.hunter.shot = null;
      if (!this.over()) this.hooks.changed();
      return;
    }
    const m = this.members.get(id);
    if (!m?.alive || !this.playing) return;
    this.remove(m, "left");
    this.kills.delete(id);
    this.nominations.delete(id);
    this.votes.delete(id);
    // A game that ends because someone left ends without news of a death, a shot or a vote.
    if (winner(this.living().map((p) => p.role))) {
      this.died = [];
      this.hunter = null;
      this.out = this.outcome = null;
    }
    if (!this.over()) this.settle();
  }

  // Who chose whom, by seat, with "no one" last. Only the choices of players still in, for players
  // still in, count.
  private tally(choices: Map<string, number | null>, keepNull: boolean): Tally<number | null> {
    const groups = new Map<number | null, number[]>();
    for (const [pid, target] of choices) {
      const voter = this.members.get(pid);
      if (!voter?.alive || (target === null ? !keepNull : !this.at(target)?.alive)) continue;
      groups.set(target, [...(groups.get(target) ?? []), voter.seat].sort((a, b) => a - b));
    }
    return [...groups].map(([seat, by]) => ({ seat, by })).sort((a, b) => (a.seat ?? Infinity) - (b.seat ?? Infinity));
  }

  view(id: string, room: { code: string; host: boolean; hostOnline: boolean }): WolvesView {
    const mayor = id === this.host && !this.app;
    const me = this.members.get(id);
    const ended = this.stage === "end";
    const knows = (m: Member) => m === me || ended || mayor || (m.role === "wolf" && (me?.role === "wolf" || me?.role === "traitor"));
    const online = (pid: string) => this.hooks.ids().includes(pid) && this.hooks.online(pid);

    const players: Player[] = [];
    if (this.stage !== "lobby")
      for (const m of this.members.values())
        players.push({
          seat: m.seat,
          name: m.name,
          online: online(m.id),
          playing: true,
          alive: m.alive,
          ...(m.out && { out: m.out, outDay: m.outDay }),
          ...(knows(m) && { role: m.role }),
        });
    for (const [pid, n] of this.names)
      if (!this.members.has(pid) || this.stage === "lobby") players.push({ ...n, online: online(pid), playing: false, alive: true });
    players.sort((a, b) => a.seat - b.seat);

    // At night, only those taking the turn (and the mayor) see its clock.
    const step = this.stage === "night" ? this.step : null;
    const myTurn = !!step && step !== "sleep" && !!me?.alive && TURN_ROLE[step] === me.role;
    const left = this.deadline !== null && (!step || mayor || myTurn) ? Math.max(0, this.deadline - Date.now()) : null;

    const o = this.options(me);
    const chosen = o?.kind === "nominate" ? this.nominations : o?.kind === "vote" ? this.votes : null;
    const picks: Record<Choice, () => number | null | undefined> = {
      kill: () => this.kills.get(id),
      check: () => (this.checked ? this.checks.at(-1)!.seat : null),
      heal: () => this.heal,
      poison: () => this.witchPoison,
      shoot: () => null,
      nominate: () => chosen!.get(id),
      vote: () => chosen!.get(id),
    };
    const act: Action | null = o && {
      kind: o.kind,
      options: o.seats,
      pick: picks[o.kind]() ?? null,
      passed: chosen?.get(id) === null,
      done: (o.kind === "check" && this.checked) || (o.kind === "poison" && this.witchDone),
    };

    const day = this.stage === "nominate" || this.stage === "vote" || this.stage === "verdict";
    const morning = this.stage === "talk" || this.stage === "hunter" || ended;
    const hunter = this.hunter && (this.stage === "verdict" || morning) ? this.hunter : null;

    return {
      game: "wolves",
      code: room.code,
      settings: this.settings,
      host: room.host,
      hostOnline: room.hostOnline,
      you: this.names.get(id)?.seat ?? me?.seat ?? null,
      waiting: this.hooks.ids().filter((pid) => pid !== this.host && !this.names.has(pid)).length,
      players,
      cast: this.cast,
      stage: this.stage,
      step: this.step,
      id: this.id,
      day: this.day,
      left,
      role: me?.role ?? null,
      act,
      ...(step === "wolves" &&
        (mayor || (me?.alive && me.role === "wolf")) && {
          picks: this.actors("wolves").map((m) => ({ seat: m.seat, pick: this.kills.get(m.id) ?? null })),
        }),
      ...((mayor || me?.role === "seer") && { checks: this.checks }),
      ...((mayor || me?.role === "doctor") && { healed: this.lastHeal }),
      ...(mayor && step && { heal: this.heal }),
      ...(step === "witch" &&
        (mayor || myTurn) && {
          witch: {
            target: this.victim(),
            save: this.witchSave,
            poison: this.witchPoison,
            canSave: this.potions.save,
            canPoison: this.potions.poison,
            done: this.witchDone,
          },
        }),
      ...((mayor || me?.role === "witch") && this.stage !== "lobby" && { potions: { ...this.potions } }),
      ...(mayor && this.stage === "talk" && { saved: this.saved }),
      ...(morning && { died: this.died }),
      ...(hunter && { hunter: { seat: hunter.seat, ...(hunter.shot !== undefined && { shot: hunter.shot }) } }),
      ...(day && { nominated: this.tally(this.nominations, false) as Tally<number> }),
      ...(this.stage === "vote" && { votes: this.tally(this.votes, true) }),
      ...(this.stage === "verdict" && { votes: this.ballots }),
      ...((this.stage === "verdict" || ended) && { out: this.out, outcome: this.outcome }),
      ...(ended && { winner: this.won }),
    };
  }
}
