// Wolves games played on the real game server by fake phones (the rules: test/wolves.test.ts).

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Cast, Role, WolvesSettings, WolvesView } from "../shared/wolves";
import { startTestServer, type Phone, type TestServer } from "./helpers";

// The host is the mayor; a game of 4 has a wolf, a seer, a doctor and a villager.
const MAYOR: WolvesSettings = { mayor: "host", wolves: 1, seer: true, witch: false, hunter: false, doctor: true, traitor: false, talk: 60 };
const APP: WolvesSettings = { ...MAYOR, mayor: "app" };
const NONE: Cast = { wolf: 0, seer: 0, doctor: 0, witch: 0, hunter: 0, traitor: 0, villager: 0 };
const cast = (roles: Partial<Cast>): Cast => ({ ...NONE, ...roles });

let server: TestServer;
before(async () => {
  server = await startTestServer();
});
after(() => server.close());

// A Wolves lobby: the host and `n` players who joined and entered their names.
async function lobby(n: number, settings = MAYOR, s = server) {
  const host = s.phone();
  const created = await host.createWolves(settings);
  if (!created.ok) throw new Error(`create failed: ${created.error}`);
  const players: Phone[] = [];
  for (let i = 1; i <= n; i++) {
    const p = s.phone();
    assert.deepEqual(await p.join(created.code), { ok: true });
    assert.deepEqual(await p.setName(`P${i}`), { ok: true, name: `P${i}` });
    players.push(p);
  }
  await host.untilW((v) => v.players.length === n, `${n} players named`);
  return { code: created.code, host, players, all: [host, ...players] };
}

async function dealt(n: number, settings = MAYOR, s = server) {
  const game = await lobby(n, settings, s);
  game.host.next();
  await allSee(game.all, (v) => v.stage === "cards", "the cards");
  return game;
}

type Game = Awaited<ReturnType<typeof lobby>>;
const allSee = (phones: Phone[], check: (v: WolvesView) => boolean, what: string, ms?: number) =>
  Promise.all(phones.map((p) => p.untilW(check, what, ms)));
const role = (p: Phone) => p.wv!.role!;
const seat = (p: Phone) => p.wv!.you!;
const withRole = (players: Phone[], r: Role) => players.filter((p) => role(p) === r);
const one = (players: Phone[], r: Role) => withRole(players, r)[0];
const at = (stage: WolvesView["stage"], step: WolvesView["step"] = null) => (v: WolvesView) => v.stage === stage && v.step === step;
const sorted = (seats: number[]) => [...seats].sort((a, b) => a - b);

// The mayor moves the game on, once everyone's choices so far are in, as the mayor sees them before
// tapping Next. (Phones on different copies of the server are handled side by side, so a choice sent
// just before the mayor's Next isn't sure to count first.)
async function mayorNext(game: Game, stage: WolvesView["stage"], step: WolvesView["step"] = null) {
  await Promise.all(game.all.map((p) => p.settle()));
  game.host.next();
  await allSee(game.all, at(stage, step), `${stage} ${step ?? ""}`);
}

describe("Wolves rooms", () => {
  it("players enter names, which are tidied and made unique; the mayor doesn't play", async () => {
    const { code, host, players } = await lobby(1);
    assert.deepEqual(await host.setName("Mayor"), { ok: false, error: "bad_request" }, "the mayor has no name");
    const b = server.phone();
    await b.join(code);
    await host.untilW((v) => v.waiting === 1, "one phone without a name");
    assert.deepEqual(await b.setName("  p1  "), { ok: true, name: "p1 2" }, "unique, ignoring case");
    assert.deepEqual(await b.setName("Bat"), { ok: true, name: "Bat" }, "renamed in the lobby");
    assert.deepEqual(await b.setName("   "), { ok: false, error: "bad_request" });
    const v = await host.untilW((v) => v.players.length === 2 && v.waiting === 0, "two names");
    assert.deepEqual(
      v.players.map((p) => [p.seat, p.name]),
      [
        [1, "P1"],
        [2, "Bat"],
      ],
    );
    assert.equal(v.you, null);
    assert.equal(players[0].wv?.you, 1);
    assert.equal(v.stage, "lobby");
    assert.equal(v.game, "wolves");
  });

  it("pages from before, which can't show Wolves, can't join a Wolves game", async () => {
    const { code } = await lobby(1);
    const old = server.phone();
    assert.deepEqual(await old.join(code, ["impostor"]), { ok: false, error: "not_found" }, "Impostor only");
    assert.deepEqual(await old.join(code, ["impostor", "thieves"]), { ok: false, error: "not_found" }, "the pages with Thieves & Police");
    assert.deepEqual(await old.join(code), { ok: true });
  });

  it("an Impostor create or deal doesn't touch a Wolves game, and the other way round", async () => {
    const { host, players } = await lobby(4);
    host.deal(0);
    await host.settle();
    assert.equal(host.wv?.stage, "lobby");
    assert.equal(host.view, null, "never an Impostor view");
    for (const game of [undefined, "impostor", "chess", "thieves"]) {
      const res = await server.post("/games", { player: players[0].id, settings: MAYOR, game });
      assert.deepEqual(await res.json(), { ok: false, error: "bad_request" }, String(game));
    }
  });

  it("deals once at least 4 players online have names", async () => {
    const { code, host, players } = await lobby(3);
    host.next();
    await host.settle();
    assert.equal(host.wv?.stage, "lobby", "3 players: no deal");
    const late = server.phone();
    await late.join(code);
    players[0].next(); // not the host
    await players[0].settle();
    assert.equal(host.wv?.stage, "lobby");
    await late.setName("Late");
    await host.untilW((v) => v.players.length === 4, "4 names");
    host.next();
    await allSee([host, ...players, late], (v) => v.stage === "cards", "the cards");
    assert.deepEqual(host.wv?.cast, cast({ wolf: 1, seer: 1, doctor: 1, villager: 1 }));
  });

  it("each phone knows only its own role; wolves know each other, the traitor knows them, the mayor knows all", async () => {
    const { host, players } = await dealt(8, { ...MAYOR, wolves: 2, traitor: true });
    assert.deepEqual(host.wv?.cast, cast({ wolf: 2, seer: 1, doctor: 1, traitor: 1, villager: 3 }));
    const roles = players.map(role).sort();
    assert.deepEqual(roles, ["doctor", "seer", "traitor", "villager", "villager", "villager", "wolf", "wolf"]);
    const wolves = withRole(players, "wolf").map(seat);
    for (const p of players) {
      const known = sorted(p.wv!.players.filter((q) => q.role).map((q) => q.seat));
      const expected = role(p) === "wolf" || role(p) === "traitor" ? sorted([...new Set([...wolves, seat(p)])]) : [seat(p)];
      assert.deepEqual(known, expected, `${role(p)} knows`);
      const sent = JSON.stringify(p.wv);
      for (const other of [host, ...players]) if (other !== p) assert.ok(!sent.includes(other.id), "no player ids");
    }
    assert.equal(host.wv!.players.filter((q) => q.role).length, 8, "the mayor sees every role");
  });

  it("the mayor runs the night: the wolves kill, the seer checks, the doctor protects; then the village talks and votes", async () => {
    const game = await dealt(4);
    const { host, players } = game;
    const [wolf, seer, doctor, villager] = (["wolf", "seer", "doctor", "villager"] as Role[]).map((r) => one(players, r));

    await mayorNext(game, "night", "sleep");
    assert.equal(host.wv?.day, 1);
    seer.next(); // only the host moves the game on
    await seer.settle();
    assert.equal(host.wv?.step, "sleep");
    await mayorNext(game, "night", "wolves");
    assert.deepEqual(wolf.wv?.act?.kind, "kill");
    assert.deepEqual(wolf.wv?.act?.options, sorted([seat(seer), seat(doctor), seat(villager)]), "anyone but a wolf");
    assert.equal(seer.wv?.act, null, "not the seer's turn");
    wolf.pick(seat(villager));
    await host.untilW((v) => v.picks?.[0]?.pick === seat(villager), "the mayor sees the wolf's choice");
    assert.equal(villager.wv?.picks, undefined, "a villager doesn't");

    await mayorNext(game, "night", "seer");
    seer.pick(seat(wolf));
    const checked = await seer.untilW((v) => !!v.act?.done, "the check");
    assert.deepEqual(checked.checks, [{ seat: seat(wolf), wolf: true, day: 1 }]);
    seer.pick(seat(doctor)); // one check a night
    await seer.settle();
    assert.equal(seer.wv?.checks?.length, 1);

    await mayorNext(game, "night", "doctor");
    doctor.pick(seat(seer));
    await host.untilW((v) => v.heal === seat(seer), "the mayor sees whom the doctor protects");

    await mayorNext(game, "talk");
    for (const p of game.all) assert.deepEqual(p.wv?.died, [seat(villager)], "everyone hears who died");
    assert.equal(host.wv?.players.find((q) => q.seat === seat(villager))?.out, "night");
    assert.ok(host.wv!.left! > 50_000, "the talk's clock runs");
    assert.equal(villager.wv?.act, null);

    await mayorNext(game, "nominate");
    villager.pick(seat(wolf)); // out: doesn't count
    for (const p of [seer, doctor]) p.pick(seat(wolf));
    wolf.pick(seat(seer));
    await allSee(game.all, at("vote"), "the vote, once everyone in has nominated");
    assert.deepEqual(
      host.wv?.nominated,
      [
        { seat: seat(wolf), by: sorted([seat(seer), seat(doctor)]) },
        { seat: seat(seer), by: [seat(wolf)] },
      ].sort((a, b) => a.seat - b.seat),
    );
    assert.deepEqual(wolf.wv?.act?.options, [seat(seer)], "only nominees, not yourself");
    seer.pick(seat(wolf));
    doctor.pick(seat(wolf));
    wolf.pick(null); // no one
    const [end] = await allSee(game.all, at("end"), "the end");
    assert.equal(end.winner, "village");
    assert.equal(end.out, seat(wolf));
    assert.equal(end.players.filter((q) => q.role).length, 4, "everyone's role is shown");
    for (const p of players) assert.equal(p.wv?.players.filter((q) => q.role).length, 4, "to everyone");

    await mayorNext(game, "lobby"); // a new game with the same names
    assert.equal(host.wv?.players.length, 4);
    await mayorNext(game, "cards");
  });

  it("the doctor saves the wolves' choice, and can't protect the same person two nights running", async () => {
    const game = await dealt(5, { ...MAYOR, seer: false });
    const { host, players } = game;
    const wolf = one(players, "wolf");
    const doctor = one(players, "doctor");
    const target = withRole(players, "villager")[0];
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(target));
    await mayorNext(game, "night", "doctor"); // no seer in this game
    assert.equal(doctor.wv?.healed, null);
    doctor.pick(seat(target));
    await host.untilW((v) => v.heal === seat(target), "protected");
    await mayorNext(game, "talk");
    assert.deepEqual(host.wv?.died, [], "nobody died");
    assert.deepEqual(host.wv?.saved, [seat(target)], "the mayor knows who was saved");
    assert.equal(target.wv?.saved, undefined);

    await mayorNext(game, "nominate");
    for (const p of players) p.pick(null); // nobody nominated
    await allSee(game.all, at("verdict"), "the verdict");
    assert.equal(host.wv?.outcome, "nobody");
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    await mayorNext(game, "night", "doctor");
    assert.ok(!doctor.wv!.act!.options.includes(seat(target)), "not the same person again");
    assert.equal(doctor.wv?.healed, seat(target));
    doctor.pick(seat(target));
    await doctor.settle();
    assert.equal(host.wv?.heal, null, "refused");
  });

  it("the witch sees the wolves' choice, saves them with one potion and poisons with the other, each once per game", async () => {
    const game = await dealt(5, { ...MAYOR, witch: true, doctor: false }); // a wolf, the seer, the witch and 2 villagers
    const { host, players } = game;
    const [wolf, seer, witch] = (["wolf", "seer", "witch"] as Role[]).map((r) => one(players, r));
    const [a, b] = withRole(players, "villager");
    assert.deepEqual(witch.wv?.potions, { save: true, poison: true });
    assert.equal(a.wv?.potions, undefined, "only the witch and the mayor know her potions");

    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(a));
    assert.equal(witch.wv?.witch, undefined, "not her turn yet");
    await mayorNext(game, "night", "seer");
    await mayorNext(game, "night", "witch");
    const turn = witch.wv!;
    assert.deepEqual(turn.witch, { target: seat(a), save: false, poison: null, canSave: true, canPoison: true, done: false });
    assert.equal(turn.act?.kind, "poison");
    assert.deepEqual(turn.act?.options, sorted([seat(wolf), seat(seer), seat(a), seat(b)]), "anyone else");
    assert.equal(a.wv?.witch, undefined, "only the witch and the mayor see her turn");
    witch.pick(seat(b), "save"); // only the wolves' choice can be saved
    witch.pick(seat(a), "save");
    await host.untilW((v) => !!v.witch?.save, "the mayor sees her save");
    witch.pick(seat(seer), "poison");
    await host.untilW((v) => v.witch?.poison === seat(seer), "and her poison");
    witch.pick(null, "poison"); // she changes her mind
    witch.pick(null, "done");
    await witch.untilW((v) => !!v.witch?.done && v.act?.done === true, "done");
    witch.pick(seat(wolf), "poison"); // too late
    await witch.settle();
    assert.equal(host.wv?.witch?.poison, null);

    await mayorNext(game, "talk");
    assert.deepEqual(host.wv?.died, [], "saved");
    assert.deepEqual(host.wv?.saved, [seat(a)]);
    assert.deepEqual(witch.wv?.potions, { save: false, poison: true }, "her saving potion is used up");

    await mayorNext(game, "nominate");
    for (const p of players) p.pick(null);
    await allSee(game.all, at("verdict"), "the verdict");
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(seer));
    await mayorNext(game, "night", "seer");
    await mayorNext(game, "night", "witch");
    assert.deepEqual(witch.wv?.witch, { target: seat(seer), save: false, poison: null, canSave: false, canPoison: true, done: false });
    witch.pick(seat(seer), "save"); // used up
    witch.pick(seat(wolf), "poison");
    await host.untilW((v) => v.witch?.poison === seat(wolf), "poisoned");
    assert.equal(host.wv?.witch?.save, false);

    const end = await (async () => {
      game.host.next();
      return host.untilW(at("end"), "the end");
    })();
    assert.equal(end.winner, "village", "the poison took the last wolf");
    assert.deepEqual(end.died, sorted([seat(seer), seat(wolf)]));
    assert.equal(end.players.find((q) => q.seat === seat(wolf))?.out, "night");
  });

  it("a hunter killed at night shoots someone in the morning, then the village talks", async () => {
    const game = await dealt(5, { ...MAYOR, seer: false, hunter: true }); // a wolf, the hunter, the doctor and 2 villagers
    const { host, players } = game;
    const [wolf, hunter, doctor] = (["wolf", "hunter", "doctor"] as Role[]).map((r) => one(players, r));
    const [a, b] = withRole(players, "villager");
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(hunter));
    await mayorNext(game, "night", "doctor");
    doctor.pick(seat(doctor));
    await mayorNext(game, "hunter");
    for (const p of game.all) {
      assert.deepEqual(p.wv?.died, [seat(hunter)], "everyone hears who died");
      assert.deepEqual(p.wv?.hunter, { seat: seat(hunter) }, "and that he was the hunter");
    }
    assert.equal(hunter.wv?.act?.kind, "shoot");
    assert.deepEqual(hunter.wv?.act?.options, sorted([seat(wolf), seat(doctor), seat(a), seat(b)]), "anyone still in");
    assert.equal(a.wv?.act, null);
    assert.ok(hunter.wv!.left! > 15_000, "he has 20 seconds");
    a.pick(seat(wolf)); // not the hunter
    await a.settle();
    assert.equal(host.wv?.hunter?.shot, undefined);

    hunter.pick(seat(a));
    const shot = await host.untilW((v) => v.hunter?.shot !== undefined, "the shot");
    assert.equal(shot.stage, "hunter");
    assert.deepEqual(shot.hunter, { seat: seat(hunter), shot: seat(a) });
    assert.equal(shot.players.find((q) => q.seat === seat(a))?.out, "shot");
    await hunter.untilW((v) => v.hunter?.shot !== undefined && v.act === null, "one shot");

    await mayorNext(game, "talk");
    assert.deepEqual(b.wv?.hunter, { seat: seat(hunter), shot: seat(a) });
    assert.deepEqual(b.wv?.died, [seat(hunter)]);
    await mayorNext(game, "nominate");
    assert.equal(b.wv?.hunter, undefined, "yesterday's news");
  });

  it("a hunter voted out shoots after the verdict, and his shot can win the game", async () => {
    const game = await dealt(5, { ...MAYOR, seer: false, hunter: true });
    const { host, players } = game;
    const [wolf, hunter] = (["wolf", "hunter"] as Role[]).map((r) => one(players, r));
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    await mayorNext(game, "night", "doctor");
    await mayorNext(game, "talk");
    await mayorNext(game, "nominate");
    for (const p of players) p.pick(p === hunter ? seat(wolf) : seat(hunter));
    await allSee(game.all, at("vote"), "the vote");
    for (const p of players) p.pick(p === hunter ? seat(wolf) : seat(hunter));
    const v = await host.untilW(at("verdict"), "the verdict");
    assert.equal(v.out, seat(hunter));
    assert.deepEqual(v.hunter, { seat: seat(hunter) }, "he shoots next");

    await mayorNext(game, "hunter");
    assert.equal(hunter.wv?.act?.kind, "shoot");
    hunter.pick(seat(wolf));
    const end = await host.untilW(at("end"), "the end");
    assert.equal(end.winner, "village");
    assert.equal(end.out, seat(hunter));
    assert.deepEqual(end.hunter, { seat: seat(hunter), shot: seat(wolf) });
    assert.equal(end.players.find((q) => q.seat === seat(wolf))?.out, "shot");
  });

  it("a hunter who leaves before shooting takes no one", async () => {
    const game = await dealt(5, { ...MAYOR, seer: false, hunter: true });
    const { code, host, players } = game;
    const [wolf, hunter, doctor] = (["wolf", "hunter", "doctor"] as Role[]).map((r) => one(players, r));
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(hunter));
    await mayorNext(game, "night", "doctor");
    doctor.pick(seat(doctor));
    await mayorNext(game, "hunter");
    await hunter.leave(code);
    const v = await host.untilW((v) => v.hunter?.shot === null, "no shot");
    assert.equal(v.stage, "hunter");
    host.next();
    await host.untilW(at("talk"), "the talk"); // the hunter's phone has left: only the host's is watched
  });

  it("a tie, or a vote for no one, keeps everyone in; the wolves win once they're as many as the rest", async () => {
    const game = await dealt(4);
    const { host, players } = game;
    const wolf = one(players, "wolf");
    const others = players.filter((p) => p !== wolf);
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    // no choice: nobody dies
    await mayorNext(game, "night", "seer");
    await mayorNext(game, "night", "doctor");
    await mayorNext(game, "talk");
    assert.deepEqual(host.wv?.died, []);

    await mayorNext(game, "nominate");
    others[0].pick(seat(others[1]));
    others[1].pick(seat(others[0]));
    others[2].pick(null);
    wolf.pick(null);
    await allSee(game.all, at("vote"), "the vote");
    others[0].pick(seat(others[1]));
    others[1].pick(seat(others[0]));
    others[2].pick(seat(others[1]));
    wolf.pick(seat(others[0]));
    await allSee(game.all, at("verdict"), "the verdict");
    assert.equal(host.wv?.outcome, "tie", "2 votes each");
    assert.equal(host.wv?.out, null);
    assert.deepEqual(
      host.wv?.votes?.map((x) => x.by.length),
      [2, 2],
    );

    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    wolf.pick(seat(others[0]));
    await mayorNext(game, "night", "seer");
    await mayorNext(game, "night", "doctor");
    await mayorNext(game, "talk");
    await mayorNext(game, "nominate");
    const living = [wolf, others[1], others[2]];
    for (const p of living) p.pick(p === others[1] ? seat(others[2]) : seat(others[1]));
    await allSee(game.all, at("vote"), "the vote");
    for (const p of living) p.pick(p === others[1] ? seat(others[2]) : seat(others[1]));
    const end = await host.untilW(at("end"), "the end");
    assert.equal(end.winner, "wolves", "1 wolf and 1 other left");
    assert.equal(end.out, seat(others[1]));
  });

  it("the verdict shows the vote as it was counted, votes for and by whoever went out included", async () => {
    const game = await dealt(5); // a wolf, the seer, the doctor and 2 villagers
    const { host, players } = game;
    const [a, b] = withRole(players, "villager");
    const rest = players.filter((p) => p !== a);
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    await mayorNext(game, "night", "seer");
    await mayorNext(game, "night", "doctor");
    await mayorNext(game, "talk");
    await mayorNext(game, "nominate");
    for (const p of rest) p.pick(seat(a));
    a.pick(seat(b));
    await allSee(game.all, at("vote"), "the vote");
    for (const p of rest) p.pick(seat(a));
    a.pick(seat(b));
    const v = await host.untilW(at("verdict"), "the verdict");
    assert.equal(v.out, seat(a));
    assert.deepEqual(
      v.votes,
      [
        { seat: seat(a), by: sorted(rest.map((p) => seat(p))) },
        { seat: seat(b), by: [seat(a)] },
      ].sort((x, y) => x.seat - y.seat),
    );
  });

  it("choices for a stage that is over, from players who are out, or for someone not on offer don't count", async () => {
    const game = await dealt(4);
    const { host, players } = game;
    const wolf = one(players, "wolf");
    const villager = one(players, "villager");
    await mayorNext(game, "night", "sleep");
    await mayorNext(game, "night", "wolves");
    const id = wolf.wv!.id;
    wolf.pick(seat(wolf)); // not on offer
    wolf.send({ t: "pick", id: id - 1, seat: seat(villager) }); // an old stage
    wolf.send({ t: "pick", id, seat: "2" });
    villager.pick(seat(wolf)); // not a wolf
    await Promise.all([wolf.settle(), villager.settle()]);
    assert.deepEqual(host.wv?.picks, [{ seat: seat(wolf), pick: null }]);
    wolf.pick(seat(villager));
    await host.untilW((v) => v.picks?.[0]?.pick === seat(villager), "counted");
    wolf.pick(null); // taken back
    await host.untilW((v) => v.picks?.[0]?.pick === null, "taken back");
    wolf.pick(seat(villager));
    host.send({ t: "next", id: id - 1 }); // a double tap from the step before
    await host.settle();
    assert.equal(host.wv?.step, "wolves");
  });

  it("a player who leaves is out of the game, which can end it", async () => {
    const game = await dealt(4);
    const { code, host, players } = game;
    const villager = one(players, "villager");
    const name = villager.wv!.players.find((x) => x.seat === seat(villager))!.name;
    await villager.leave(code);
    await host.untilW((v) => v.players.find((q) => q.name === name)?.out === "left", "out");
    assert.equal(host.wv?.stage, "cards", "the game goes on");
    const wolf = one(players, "wolf");
    await wolf.leave(code);
    const end = await host.untilW(at("end"), "the end");
    assert.equal(end.winner, "village");
    assert.deepEqual(end.died, []);
  });

  it("someone who joins during a game watches, and plays in the next one", async () => {
    const game = await dealt(4);
    const late = server.phone();
    await late.join(game.code);
    assert.deepEqual(await late.setName("Late"), { ok: true, name: "Late" });
    const v = await game.host.untilW((v) => v.players.length === 5, "5 names");
    assert.equal(v.players.find((q) => q.name === "Late")?.playing, false);
    assert.equal(late.wv?.role, null);
    assert.deepEqual(await game.players[0].setName("New"), { ok: false, error: "bad_request" }, "players keep their names during a game");
  });

  it("a phone that reconnects gets its role back", async () => {
    const game = await dealt(4);
    const p = game.players[2];
    const before = role(p);
    await p.drop();
    await game.host.untilW((v) => v.players.some((q) => !q.online), "offline");
    const back = server.phone(p.id);
    assert.deepEqual(await back.join(game.code), { ok: true });
    const v = await back.untilW((v) => v.stage === "cards", "back");
    assert.equal(v.role, before);
  });
});

describe("Wolves with the app as mayor", () => {
  const SECOND = 5; // a game second lasts 5 ms here
  let fast: TestServer;
  before(async () => {
    fast = await startTestServer({ second: SECOND });
  });
  after(() => fast.close());

  it("runs the night by itself, and a turn ends once it's taken, but not before its shortest time", async () => {
    const game = await dealt(4, APP, fast);
    const { host, players } = game;
    const wolf = one(players, "wolf");
    const villager = one(players, "villager");
    const doctor = one(players, "doctor");
    const seer = one(players, "seer");
    host.next();
    await allSee(game.all, at("night", "sleep"), "night");
    host.next(); // nobody can hurry the night
    const turn = await wolf.untilW(at("night", "wolves"), "the wolves' turn");
    const began = Date.now();
    assert.ok(turn.left! > 30 * SECOND, "the wolf sees how long the turn lasts");
    assert.equal(villager.wv?.left, null, "the others don't");
    wolf.pick(seat(villager));
    await seer.untilW(at("night", "seer"), "the seer's turn");
    assert.ok(Date.now() - began >= 12 * SECOND - 5, "not before 12 seconds");
    assert.ok(Date.now() - began < 45 * SECOND, "taken, so it ended early");
    seer.pick(seat(wolf));
    await doctor.untilW(at("night", "doctor"), "the doctor's turn");
    doctor.pick(seat(doctor));
    const talk = await host.untilW(at("talk"), "morning");
    assert.deepEqual(talk.died, [seat(villager)]);
    // The talk, then the nominations, run by themselves too. Nobody nominates: night falls again.
    await host.untilW(at("nominate"), "the nominations", 2000);
    const verdict = await host.untilW(at("verdict"), "the verdict", 2000);
    assert.equal(verdict.outcome, "nobody");
    await host.untilW((v) => v.stage === "night" && v.day === 2, "night 2", 2000);
  });

  it("the witch's turn ends once she taps Done", async () => {
    const game = await dealt(4, { ...APP, witch: true, doctor: false }, fast); // a wolf, the seer, the witch, a villager
    const { host, players } = game;
    const witch = one(players, "witch");
    host.next();
    await witch.untilW(at("night", "witch"), "the witch's turn", 2000);
    const began = Date.now();
    witch.pick(null, "done");
    await host.untilW(at("talk"), "morning", 2000);
    assert.ok(Date.now() - began < 30 * SECOND, "ended early");
  });

  it("a hunter who doesn't shoot in time shoots no one, and the game goes on by itself", async () => {
    const game = await dealt(5, { ...APP, seer: false, hunter: true }, fast);
    const { host, players } = game;
    const [wolf, hunter, doctor] = (["wolf", "hunter", "doctor"] as Role[]).map((r) => one(players, r));
    host.next();
    await wolf.untilW(at("night", "wolves"), "the wolves' turn", 2000);
    wolf.pick(seat(hunter));
    await doctor.untilW(at("night", "doctor"), "the doctor's turn", 2000);
    doctor.pick(seat(doctor));
    await hunter.untilW((v) => v.stage === "hunter" && v.act?.kind === "shoot", "his shot", 2000);
    host.next(); // nobody can hurry him
    await host.settle();
    assert.equal(host.wv?.hunter?.shot, undefined);
    const missed = await host.untilW((v) => v.hunter?.shot === null, "out of time", 2000);
    assert.equal(missed.stage, "hunter");
    const talk = await host.untilW(at("talk"), "the talk", 2000);
    assert.deepEqual(talk.hunter, { seat: seat(hunter), shot: null });
  });

  it("the host can play too", async () => {
    const game = await lobby(3, APP, fast);
    assert.deepEqual(await game.host.setName("Host"), { ok: true, name: "Host" });
    game.host.next();
    await allSee(game.all, (v) => v.stage === "cards", "the cards");
    assert.ok(game.host.wv?.role, "the host has a role");
    assert.equal(game.host.wv?.players.filter((q) => q.role).length, 1, "only their own");
  });

  it("a turn nobody can take still lasts a while, so the night doesn't give it away", async () => {
    const game = await dealt(4, { ...APP, doctor: false }, fast); // a wolf, the seer and 2 villagers
    const { code, host, players } = game;
    const seer = one(players, "seer");
    await seer.leave(code); // out: there's still a seer's turn, which nobody takes
    host.next();
    await host.untilW(at("night", "seer"), "the seer's turn", 2000);
    const began = Date.now();
    await host.untilW(at("talk"), "morning", 2000);
    assert.ok(Date.now() - began >= 10 * SECOND - 5, "at least the shortest turn");
  });
});
