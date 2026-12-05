// Many games at once on one game server: Impostor and Werewolf games created, joined, dealt and
// played side by side, with their phones spread over the server's instances (test/helpers.ts), as
// on a busy evening. Each game must keep to itself: its own code, its own players, its own cards and
// its own turns, and ending one ends no other.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { RoomSettings } from "../shared/protocol";
import { ROLES, type WolvesSettings } from "../shared/wolves";
import { startTestServer, type Phone, type TestServer } from "./helpers";

const IMPOSTOR: RoomSettings = { impostors: 1, category: 0, mode: 0 };
const WOLVES: WolvesSettings = { mayor: "host", wolves: 1, seer: true, witch: false, hunter: false, doctor: true, traitor: false, talk: 60 };
const GAMES = 8; // of each kind
const PHONES = 4; // in each game: Impostor's host plays; Werewolf's host is the mayor, with 4 players

let server: TestServer;
before(async () => {
  server = await startTestServer({ instances: 3 });
});
after(() => server.close());

type Played = { code: string; host: Phone; players: Phone[]; all: Phone[] };

// An Impostor game with its phones in the lobby.
async function impostor(): Promise<Played> {
  const host = server.phone();
  const created = await host.create(IMPOSTOR);
  if (!created.ok) throw new Error(`create failed: ${created.error}`);
  const players = [host];
  for (let i = 1; i < PHONES; i++) {
    const p = server.phone();
    assert.deepEqual(await p.join(created.code), { ok: true });
    players.push(p);
  }
  await Promise.all(players.map((p) => p.until((v) => v.players === PHONES, `${PHONES} in ${created.code}`, 10_000)));
  return { code: created.code, host, players, all: players };
}

// A Werewolf game with its players named in the lobby. Their names say which game they joined.
async function wolves(n: number): Promise<Played> {
  const host = server.phone();
  const created = await host.createWolves(WOLVES);
  if (!created.ok) throw new Error(`create failed: ${created.error}`);
  const players: Phone[] = [];
  for (let i = 1; i <= PHONES; i++) {
    const p = server.phone();
    assert.deepEqual(await p.join(created.code), { ok: true });
    assert.deepEqual(await p.setName(`G${n} P${i}`), { ok: true, name: `G${n} P${i}` });
    players.push(p);
  }
  await host.untilW((v) => v.players.length === PHONES, `${PHONES} named in ${created.code}`, 10_000);
  return { code: created.code, host, players, all: [host, ...players] };
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("many games at once", () => {
  it("games created at the same moment each get a code of their own", async () => {
    const hosts = range(30).map(() => server.phone());
    const made = await Promise.all(hosts.map((h, i) => (i % 2 ? h.create(IMPOSTOR) : h.createWolves(WOLVES))));
    const codes = made.map((r) => (r.ok ? r.code : assert.fail(`create failed: ${r.error}`)));
    assert.equal(new Set(codes).size, codes.length, "no two games share a code");
    for (const [i, h] of hosts.entries()) {
      const code = codes[i];
      if (i % 2) assert.equal((await h.until((v) => v.code === code, "its own game")).host, true);
      else assert.equal((await h.untilW((v) => v.code === code, "its own game")).host, true);
    }
    await Promise.all(hosts.map((h, i) => h.leave(codes[i])));
  });

  it("Impostor and Werewolf games played side by side keep to themselves", async () => {
    const [imp, wolf] = await Promise.all([Promise.all(range(GAMES).map(() => impostor())), Promise.all(range(GAMES).map((n) => wolves(n)))]);
    const all = [...imp, ...wolf];
    assert.equal(new Set(all.map((g) => g.code)).size, all.length, "every game has its own code");

    // Every game is dealt at once.
    for (const g of imp) g.host.deal(0);
    for (const g of wolf) g.host.next();
    await Promise.all([
      ...imp.flatMap((g) => g.all.map((p) => p.until((v) => v.round === 1, `round 1 in ${g.code}`, 10_000))),
      ...wolf.flatMap((g) => g.all.map((p) => p.untilW((v) => v.stage === "cards", `cards in ${g.code}`, 10_000))),
    ]);

    // Impostor: each phone sees its own game, and each game its own deal: one impostor, one shared word.
    for (const g of imp) {
      const cards = g.all.map((p) => {
        assert.equal(p.view!.code, g.code);
        assert.equal(p.view!.players, PHONES, "only its own players");
        return p.view!.card!;
      });
      assert.equal(cards.filter((c) => c.impostor).length, 1, `one impostor in ${g.code}`);
      assert.equal(new Set(cards.filter((c) => !c.impostor).map((c) => (c.impostor ? "" : c.word.join("/")))).size, 1, `one word in ${g.code}`);
    }
    // Werewolf: each phone sees only its own game's players, and each game deals its own roles.
    for (const [i, g] of wolf.entries()) {
      for (const p of g.all) {
        assert.equal(p.wv!.code, g.code);
        assert.deepEqual(
          p.wv!.players.map((x) => x.name),
          range(PHONES).map((k) => `G${i + 1} P${k}`),
          "only its own players",
        );
      }
      const cast = g.host.wv!.cast!;
      const dealt = g.players.map((p) => p.wv!.role!).sort();
      assert.deepEqual(dealt, ROLES.flatMap((r) => Array(cast[r]).fill(r)).sort(), `${g.code} deals its own cast`);
    }

    // The next turn, everywhere at once: a new round in each Impostor game, night in each Werewolf one.
    for (const g of imp) g.host.deal(1);
    for (const g of wolf) g.host.next();
    await Promise.all([
      ...imp.flatMap((g) => g.all.map((p) => p.until((v) => v.round === 2, `round 2 in ${g.code}`, 10_000))),
      ...wolf.flatMap((g) => g.all.map((p) => p.untilW((v) => v.stage === "night", `night in ${g.code}`, 10_000))),
    ]);

    // Half the games end. Only their own phones are told; the other games go on.
    const ending = [...imp.slice(0, GAMES / 2), ...wolf.slice(0, GAMES / 2)];
    const going = [...imp.slice(GAMES / 2), ...wolf.slice(GAMES / 2)];
    await Promise.all(ending.map((g) => g.host.leave(g.code)));
    await Promise.all(ending.flatMap((g) => g.all.map(async (p) => assert.equal(await p.untilEnded(10_000), g.code))));
    await Promise.all(going.flatMap((g) => g.all.map((p) => p.settle())));
    for (const g of going) for (const p of g.all) assert.equal(p.ended, null, `${g.code} goes on`);
    for (const g of imp.slice(GAMES / 2)) g.host.deal(2);
    await Promise.all(imp.slice(GAMES / 2).flatMap((g) => g.all.map((p) => p.until((v) => v.round === 3, `round 3 in ${g.code}`, 10_000))));
    await Promise.all(going.map((g) => g.host.leave(g.code)));
  });
});
