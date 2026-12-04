// The game server, tested over real WebSockets with fake phones, on two instances sharing one store
// (test/helpers.ts). Every game has its own record, so the tests share one server (and one with a short
// offline timeout) and never see each other's games.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { maxImpostors, pairPool, type Card } from "../shared/engine";
import { MAX_ROOM_PLAYERS, type RoomSettings } from "../shared/protocol";
import { originAllowed, originPatterns } from "../src/origins";
import { startTestServer, type Phone, type TestServer } from "./helpers";

const CLASSIC: RoomSettings = { impostors: 1, category: 0, mode: 0 };
const NATURE = 7; // a small category, so going through all of it is quick
const QUICK_MS = 300; // the quick server's offline timeout

let server: TestServer;
let quick: TestServer; // takes phones offline for QUICK_MS out of their game
before(async () => {
  [server, quick] = await Promise.all([startTestServer(), startTestServer({ removeAfter: QUICK_MS })]);
});
after(() => Promise.all([server.close(), quick.close()]));

// A lobby with `n` players: the first one created the game, so it is the host.
async function lobby(n: number, settings = CLASSIC, s = server) {
  const host = s.phone();
  const created = await host.create(settings);
  if (!created.ok) throw new Error(`create failed: ${created.error}`);
  const players = [host];
  for (let i = 1; i < n; i++) {
    const p = s.phone();
    assert.deepEqual(await p.join(created.code), { ok: true });
    players.push(p);
  }
  await allSee(players, (v) => v.players === n, `${n} players in the lobby`);
  return { code: created.code, host, players };
}

async function dealt(n: number, settings = CLASSIC) {
  const game = await lobby(n, settings);
  game.host.deal(0);
  await onRound(game.players, 1);
  return game;
}

const allSee = (phones: Phone[], check: Parameters<Phone["until"]>[0], what: string) =>
  Promise.all(phones.map((p) => p.until(check, what)));
const onRound = (phones: Phone[], round: number) => allSee(phones, (v) => v.round === round, `round ${round}`);
const cardOf = (p: Phone): Card => {
  assert.ok(p.view?.card, "phone has a card");
  return p.view.card;
};
const wordOf = (c: Card) => (c.impostor ? null : c.word.join("/"));
const someWord = (phones: Phone[]) => wordOf(phones.map(cardOf).find((c) => !c.impostor)!);

// The host taps Next round, and the phones get the next round.
async function nextRound(host: Phone, phones: Phone[]) {
  const round = host.view!.round;
  host.deal(round);
  await onRound(phones, round + 1);
}
// In Undercover, both words of this round's pair are on someone's card.
const pairOf = (phones: Phone[]) => [...new Set(phones.map(cardOf).map(wordOf))].sort().join(" + ");

describe("creating and joining", () => {
  it("creates a game with a 4-digit code, 1000 to 9999; the creator is host in the lobby", async () => {
    const { code, host } = await lobby(1);
    assert.match(code, /^[1-9]\d{3}$/);
    assert.equal(host.view?.round, 0);
    assert.equal(host.view?.host, true);
    assert.equal(host.view?.hostOnline, true);
    assert.equal(host.view?.card, null);
    assert.equal(host.view?.game, "impostor");
  });

  it("rejects invalid settings, unknown games and malformed player ids", async () => {
    const p = server.phone();
    const bad = [
      { impostors: 0, category: 0, mode: 0 },
      { impostors: 4, category: 0, mode: 0 },
      { impostors: 1, category: 99, mode: 0 },
      { impostors: 1, category: 0, mode: 3 },
      { impostors: 1.5, category: 0, mode: 0 },
    ];
    for (const settings of bad) {
      assert.deepEqual(await p.create(settings as RoomSettings), { ok: false, error: "bad_request" }, JSON.stringify(settings));
    }
    const refused = [
      { player: "x", game: "impostor", settings: CLASSIC }, // too short
      { player: { $ne: "" }, game: "impostor", settings: CLASSIC },
      { player: p.id, settings: CLASSIC }, // which game?
      { player: p.id, game: "chess", settings: CLASSIC },
      { player: p.id, game: "impostor", settings: "big" },
      "not json",
      null,
    ];
    for (const body of refused) {
      const res = await server.post("/games", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(await res.json(), { ok: false, error: "bad_request" });
    }
  });

  it("With hint is gone: a game asked for with it, by pages from before, is Classic", async () => {
    const { players } = await dealt(5, { impostors: 2, category: 0, mode: 1 } as unknown as RoomSettings);
    assert.equal(players[0].view?.settings.mode, 0);
    const impostors = players.map(cardOf).filter((c) => c.impostor);
    assert.equal(impostors.length, 2);
    for (const c of impostors) assert.deepEqual(Object.keys(c).sort(), ["impostor"], "no word and no hint");
  });

  it("an unknown code is refused with not_found, and the connection closed", async () => {
    const p = server.phone();
    assert.deepEqual(await p.join("1000"), { ok: false, error: "not_found" });
    assert.equal(await p.untilClosed(), 4004);
  });

  it("a code that isn't 4 digits isn't a game's address", async () => {
    assert.equal(await server.upgrade("/games/123?player=test-player-x&can=impostor"), 404);
    assert.equal(await server.upgrade("/games/12345?player=test-player-x&can=impostor"), 404);
    assert.equal((await fetch(`${server.url}/games/1234`)).status, 426, "a game's address is for WebSockets");
  });

  it("adds whoever joins, also with a space in the code, and everyone sees the count", async () => {
    const { code, players } = await lobby(2);
    const third = server.phone();
    assert.deepEqual(await third.join(`${code.slice(0, 2)} ${code.slice(2)}`), { ok: true });
    await allSee([...players, third], (v) => v.players === 3 && v.online === 3, "3 joined");
    assert.deepEqual(
      [...players, third].map((p) => p.view?.host),
      [true, false, false],
    );
  });

  it("refuses a player id that isn't one, and adds nobody", async () => {
    const { code, host } = await lobby(3);
    for (const player of ["x", "has spaces in it", "a".repeat(65)]) assert.equal(await server.upgrade(`/games/${code}?player=${encodeURIComponent(player)}&can=impostor`), 101);
    const stranger = server.phone("x");
    assert.deepEqual(await stranger.join(code), { ok: false, error: "bad_request" });
    await host.settle();
    assert.equal(host.view?.players, 3, "nobody was added");
  });

  it("refuses pages that can't show the game", async () => {
    const { code } = await lobby(1);
    const p = server.phone();
    assert.deepEqual(await p.join(code, ["wolves"]), { ok: false, error: "not_found" });
    assert.deepEqual(await p.join(code, ["impostor"]), { ok: true });
  });

  it(`stops at ${MAX_ROOM_PLAYERS} players, but members can still rejoin`, async () => {
    const { code, players } = await lobby(MAX_ROOM_PLAYERS);
    const extra = server.phone();
    assert.deepEqual(await extra.join(code), { ok: false, error: "full" });
    const again = server.phone(players[5].id); // same player, new connection
    assert.deepEqual(await again.join(code), { ok: true });
  });
});

describe("dealing", () => {
  it("only the host can deal, and only with at least 3 players", async () => {
    const { host, players } = await lobby(2);
    host.deal(0);
    await host.settle();
    assert.equal(host.view?.round, 0, "2 players: no deal");

    const third = server.phone();
    await third.join(host.view!.code);
    await allSee([...players, third], (v) => v.players === 3, "3 players");
    players[1].deal(0);
    await players[1].settle();
    assert.equal(players[1].view?.round, 0, "non-host can't deal");

    host.deal(0);
    await onRound([...players, third], 1);
  });

  for (const n of [3, 4, 5, 6, 7, 12]) {
    it(`${n} players: the right number of impostors, one shared word, and nobody told to go first`, async () => {
      const { players } = await dealt(n, { impostors: 3, category: 0, mode: 0 });
      const cards = players.map(cardOf);
      const expected = Math.min(3, maxImpostors(n));
      assert.equal(cards.filter((c) => c.impostor).length, expected, "impostor count");
      assert.equal(players[0].view?.impostors, expected, "impostor count shown");
      assert.equal(new Set(cards.filter((c) => !c.impostor).map(wordOf)).size, 1, "one shared word");
      for (const c of cards) assert.deepEqual(Object.keys(c).sort(), c.impostor ? ["impostor"] : ["impostor", "word"]);
    });
  }

  it("Classic: impostors get no word", async () => {
    const { players } = await dealt(5, { impostors: 2, category: 0, mode: 0 });
    for (const c of players.map(cardOf)) if (c.impostor) assert.deepEqual(Object.keys(c).sort(), ["impostor"]);
  });

  it("Undercover: the impostor's card looks normal but has the other word", async () => {
    const { players } = await dealt(5, { impostors: 1, category: 0, mode: 2 });
    const cards = players.map(cardOf);
    assert.ok(cards.every((c) => !c.impostor), "nobody is told they're the impostor");
    const counts = new Map<string, number>();
    for (const c of cards) counts.set(wordOf(c)!, (counts.get(wordOf(c)!) ?? 0) + 1);
    assert.deepEqual([...counts.values()].sort(), [1, 4], "four share a word, one has the other");
  });

  it("a phone only ever receives its own card", async () => {
    const { players } = await dealt(5, { impostors: 2, category: 0, mode: 2 });
    for (const p of players) {
      const sent = JSON.stringify(p.view);
      for (const other of players) if (other !== p) assert.ok(!sent.includes(other.id), "no other player ids");
      assert.deepEqual(Object.keys(p.view!).sort(), ["card", "code", "game", "host", "hostOnline", "impostors", "online", "players", "round", "settings"]);
    }
  });
});

describe("next round", () => {
  it("the host deals it to everyone at once, with a new word", async () => {
    const { host, players } = await dealt(4);
    const before = someWord(players);
    await nextRound(host, players);
    assert.ok(players.every((p) => p.view?.card), "everyone has a card");
    assert.notEqual(someWord(players), before, "new word");
  });

  it("only the host deals it, and a second tap that lands after the deal doesn't skip a round", async () => {
    const { host, players } = await dealt(3);
    const other = players[1];
    other.deal(1);
    await other.settle();
    assert.equal(other.view?.round, 1, "the others can't deal");
    host.deal(1);
    host.deal(1); // a double tap
    await onRound(players, 2);
    await host.settle();
    assert.equal(host.view?.round, 2, "the second tap didn't deal round 3");
  });

  it("a deal without the round on screen, or with another one, does nothing", async () => {
    const { host } = await dealt(3);
    for (const m of [{ t: "deal" }, { t: "deal", round: "1" }, { t: "deal", round: 0 }, { t: "deal", round: 5 }]) host.send(m);
    await host.settle();
    assert.equal(host.view?.round, 1);
  });

  it("goes to the players online: offline ones sit it out, and get a card the round after they're back", async () => {
    const { code, host, players } = await dealt(4);
    const away = players[3];
    await away.drop();
    await host.until((v) => v.online === 3 && v.players === 4, "one offline");
    await nextRound(host, players.slice(0, 3));
    const back = server.phone(away.id);
    assert.deepEqual(await back.join(code), { ok: true });
    await back.until((v) => v.round === 2 && v.online === 4, "back in round 2");
    assert.equal(back.view?.card, null, "sat this round out");
    await nextRound(host, [...players.slice(0, 3), back]);
    assert.ok(back.view?.card, "a card again");
  });

  it("needs 3 players online", async () => {
    const { host, players } = await dealt(3);
    await players[2].drop();
    await host.until((v) => v.online === 2, "one offline");
    host.deal(1);
    await host.settle();
    assert.equal(host.view?.round, 1);
  });

  it("someone who joins mid-round sits out, then gets a card from the next round", async () => {
    const { code, host, players } = await dealt(3);
    const late = server.phone();
    await late.join(code);
    await late.until((v) => v.round === 1, "late joiner sees round 1");
    assert.equal(late.view?.card, null, "no card this round");
    await nextRound(host, [...players, late]);
    assert.ok(late.view?.card, "late joiner has a card");
  });

  it("words don't repeat in a game until the category runs out, nor twice in a row after", async () => {
    const { host, players } = await dealt(3, { impostors: 1, category: NATURE, mode: 2 });
    const seen = new Set<string>();
    const pairs = pairPool(NATURE).length;
    for (let round = 1; round <= pairs; round++) {
      const pair = pairOf(players);
      assert.ok(!seen.has(pair), `round ${round} repeats ${pair}`);
      seen.add(pair);
      await nextRound(host, players);
    }
    assert.equal(seen.size, pairs, "used the whole category");
    const last = [...seen].at(-1);
    assert.notEqual(pairOf(players), last, "the next round starts the list again, but not with the last pair");
  });
});

describe("the host", () => {
  it("is the phone that created the game, also while it is offline", async () => {
    const { code, host, players } = await dealt(3);
    await host.drop();
    await allSee(players.slice(1), (v) => v.hostOnline === false && v.online === 2, "host offline");
    assert.ok(
      players.slice(1).every((p) => p.view?.host === false),
      "nobody else becomes host",
    );
    players[1].deal(1);
    await players[1].settle();
    assert.equal(players[1].view?.round, 1, "nobody else can deal");
    const back = server.phone(host.id);
    assert.deepEqual(await back.join(code), { ok: true });
    await players[1].until((v) => v.hostOnline, "host back");
    await back.until((v) => v.host && v.hostOnline, "back as the host");
  });

  it("ends the game for everyone by leaving: each phone is told, and its connection closed", async () => {
    const { code, host, players } = await dealt(4);
    assert.equal((await host.leave(code)).status, 200);
    assert.deepEqual(await Promise.all(players.slice(1).map((p) => p.untilEnded())), [code, code, code]);
    assert.deepEqual(await Promise.all(players.map((p) => p.untilClosed())), [4000, 4000, 4000, 4000]);
    const p = server.phone();
    assert.deepEqual(await p.join(code), { ok: false, error: "not_found" });
  });

  it("ends the game for everyone by staying offline past the timeout", async () => {
    const { code, host, players } = await lobby(3, CLASSIC, quick);
    await host.drop();
    await players[1].until((v) => v.hostOnline === false && v.players === 3, "host offline, still in the game");
    assert.equal(await players[1].untilEnded(QUICK_MS + 2000), code);
  });

  it("a game whose host never connects ends by itself", async () => {
    const host = quick.phone();
    const res = await quick.post("/games", { player: host.id, game: "impostor", settings: CLASSIC }); // and never joins
    const { code } = (await res.json()) as { code: string };
    const p = quick.phone();
    assert.deepEqual(await p.join(code), { ok: true }, "the game is there for now");
    assert.equal(await p.untilEnded(QUICK_MS + 2000), code);
  });

  it("a player who leaves is out of the game, and it goes on", async () => {
    const { code, host, players } = await dealt(4);
    await players[3].leave(code);
    assert.equal(await players[3].untilClosed(), 4001, "its connection is closed");
    await host.until((v) => v.players === 3 && v.online === 3, "gone, not just offline");
    assert.equal(players[1].ended, null);
    await nextRound(host, players.slice(0, 3));
  });
});

describe("connection drops", () => {
  it("a phone that reconnects gets the same card back", async () => {
    const { code, players } = await dealt(4);
    const dropped = players[2];
    const card = cardOf(dropped);
    await dropped.drop();
    await players[0].until((v) => v.online === 3 && v.players === 4, "one offline");
    const back = server.phone(dropped.id);
    assert.deepEqual(await back.join(code), { ok: true });
    await back.until((v) => v.round === 1, "rejoined");
    assert.deepEqual(back.view?.card, card);
    await players[0].until((v) => v.online === 4, "back online");
  });

  it("a phone that reconnects is back in its seat before what it sent meanwhile is read", async () => {
    const { code, host, players } = await dealt(3);
    const [, a, b] = players;
    await host.drop();
    await a.until((v) => v.online === 2, "host offline");
    // Like the page: a tap made while the connection was down is sent as soon as it connects.
    const back = server.phone(host.id);
    const joined = back.join(code);
    back.deal(1);
    assert.deepEqual(await joined, { ok: true });
    await onRound([a, b], 2);
  });

  it("a phone in two tabs is online while either is connected", async () => {
    const { code, host, players } = await lobby(3);
    const tab = server.phone(players[2].id);
    assert.deepEqual(await tab.join(code), { ok: true });
    await host.settle();
    assert.equal(host.view?.players, 3, "the same player");
    await players[2].drop();
    await host.settle();
    assert.equal(host.view?.online, 3, "still online in the other tab");
    await tab.drop();
    await host.until((v) => v.online === 2, "offline once both are closed");
  });

  it("removes a phone that stays offline past the timeout", async () => {
    const { players } = await lobby(4, CLASSIC, quick);
    await players[3].drop();
    await players[0].until((v) => v.players === 4 && v.online === 3, "offline but still in the game");
    await players[0].until((v) => v.players === 3, "removed after the timeout", QUICK_MS + 2000);
  });

  it("leaving works without a connection, as when the phone was reconnecting", async () => {
    const { code, players } = await dealt(3);
    await players[2].drop();
    await players[0].until((v) => v.online === 2 && v.players === 3, "one offline");
    const again = server.phone(players[2].id); // hasn't rejoined
    assert.equal((await again.leave(code)).status, 200);
    await players[0].until((v) => v.players === 2, "taken out at once");
  });

  it("leaving can be repeated, and leaving a game that's gone is fine", async () => {
    const { code, players } = await dealt(4);
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await players[3].leave(code)).json(), { ok: true });
    await players[0].until((v) => v.players === 3, "left once");
    assert.deepEqual(await (await server.phone().leave("1000")).json(), { ok: true });
    for (const [to, body] of [
      [`/games/${code}/leave`, { player: "x" }],
      [`/games/${code}/leave`, "not json"],
      ["/games/abcd/leave", { player: players[2].id }],
    ] as const)
      assert.equal((await server.post(to, body)).status, 400, `${to} ${JSON.stringify(body)}`);
    await players[0].settle();
    assert.equal(players[0].view?.players, 3);
  });

  it("answers pings, which keep the connection alive", async () => {
    const { host } = await lobby(1);
    host.send("ping");
    await host.until(() => host.pongs === 1, "pong");
  });
});

describe("robustness", () => {
  it("survives malformed messages and keeps working", async () => {
    const { host, players } = await lobby(3);
    for (const m of [
      "not json",
      "null",
      "42",
      "[]",
      "x".repeat(20_000),
      new ArrayBuffer(8),
      { t: "deal", round: { $ne: 0 } },
      { t: "name" },
      { t: "pick", id: "x", seat: 1 },
      { t: "next" },
      { t: "sync", n: "1" },
      { t: "no-such-message", a: [1, 2, 3] },
    ])
      host.send(m);
    await host.settle();
    host.deal(0);
    await onRound(players, 1);
  });
});

describe("allowed sites (pages and game server on different addresses)", () => {
  const SITE = "https://ominigames.vercel.app";
  const PREVIEWS = ["https://impostor-git-main-ogomxr.vercel.app", "https://impostor-4f7a2kq9c-ogomxr.vercel.app"];
  const OTHERS = ["https://evil.example", "https://ominigames.vercel.app.evil.example", "https://impostor-a.evil.example-ogomxr.vercel.app"];
  let strict: TestServer;
  before(async () => {
    strict = await startTestServer({ allowedOrigins: `${SITE}, https://impostor-*-ogomxr.vercel.app/` });
  });
  after(() => strict.close());
  const create = (origin?: string) =>
    strict.post("/games", { player: "test-player-origin", game: "impostor", settings: CLASSIC }, origin ? { origin } : {});

  it("lets the listed site and its preview builds make games, and refuses other sites", async () => {
    for (const origin of [SITE, ...PREVIEWS]) {
      const res = await create(origin);
      assert.equal(res.status, 200, origin);
      assert.equal(res.headers.get("access-control-allow-origin"), origin, `CORS header for ${origin}`);
    }
    for (const origin of OTHERS) assert.equal((await create(origin)).status, 403, origin);
    assert.equal((await create()).status, 200, "non-browser clients (no Origin) are fine");
  });

  it("answers the browser's preflight for the listed site", async () => {
    const res = await fetch(`${strict.url}/games`, {
      method: "OPTIONS",
      headers: { origin: SITE, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
    });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), SITE);
    assert.match(res.headers.get("access-control-allow-methods") ?? "", /POST/);
    assert.match(res.headers.get("access-control-allow-headers") ?? "", /content-type/i);
  });

  it("refuses WebSocket connections from other sites too", async () => {
    const host = strict.phone();
    const { code } = (await host.create(CLASSIC)) as { code: string };
    const connect = (origin: string) => strict.upgrade(`/games/${code}?player=test-player-ws&can=impostor`, { origin });
    assert.equal(await connect(SITE), 101, "the site connects");
    assert.equal(await connect(PREVIEWS[0]), 101, "its previews too");
    for (const origin of OTHERS) assert.equal(await connect(origin), 403, origin);
  });

  it("with no list, any site may connect", async () => {
    const res = await server.post("/games", { player: "test-player-any", game: "impostor", settings: CLASSIC }, { origin: "https://anything.example" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://anything.example");
  });

  it("reads the list leniently, but throws on an entry that isn't a site address", () => {
    const patterns = originPatterns(" HTTPS://OminiGames.Vercel.App/ ,,");
    assert.ok(originAllowed(SITE, patterns), "case, spaces and a trailing slash don't matter");
    assert.deepEqual(originPatterns(""), []);
    for (const bad of ["ominigames.vercel.app", "*", "https://ominigames.vercel.app/play", "https://a b.example"])
      assert.throws(() => originPatterns(bad), /ALLOWED_ORIGINS/, bad);
  });
});
