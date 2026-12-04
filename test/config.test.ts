// Production settings: what Vercel needs to run the game server, and the site it serves. Get these
// wrong and the live game can't connect even though every other test passes.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import { originAllowed, originPatterns, SITES } from "../src/origins";

const root = path.resolve(__dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("the game server's Vercel project", () => {
  const vercel = JSON.parse(read("vercel.json"));

  it("sends every address to its one function, api/server.ts", () => {
    assert.deepEqual(vercel.rewrites, [{ source: "/(.*)", destination: "/api/server" }]);
    assert.equal(vercel.framework, null, "no framework: just the function");
  });

  it("gives Vercel the server itself, not yet listening, when it loads the compiled function", () => {
    // Vercel compiles api/server.ts to CommonJS and import()s it: the default it gets must be the
    // server, not { default: server }, and a server that already listens (serve()) gets no
    // requests. Either way every request hangs and fails.
    const source = read("api/server.ts").replace(/^\s*\/\/.*$/gm, ""); // the code, without comments
    assert.match(source, /^export = server;$/m);
    assert.match(source, /createAdaptorServer\(/);
    assert.doesNotMatch(source, /\bserve\(|\.listen\(/);
    const { options } = ts.convertCompilerOptionsFromJson(JSON.parse(read("tsconfig.json")).compilerOptions, root);
    const out = ts.transpileModule(read("api/server.ts"), { compilerOptions: options }).outputText;
    assert.match(out, /^module\.exports = server;$/m);
    assert.doesNotMatch(out, /^import /m);
  });

  it("lets the site's pages connect", () => {
    const patterns = originPatterns(SITES); // throws, as the server would on starting, if an entry isn't a site address
    const sites = ["https://ominigames.vercel.app", "https://omini-games.vercel.app", "https://omini-game-jtvv39zk3-ogomxr.vercel.app", "https://omini-game-web-git-main-ogomxr.vercel.app"];
    for (const site of sites)
      assert.ok(originAllowed(site, patterns), `SITES should include ${site}`);
    for (const other of ["https://example.com", "https://impostor-inky-beta.vercel.app"]) // the second: the deleted old project
      assert.ok(!originAllowed(other, patterns), `${other} shouldn't be allowed`);
  });

  it("compiles to CommonJS, which Node loads as the package is no ES module", () => {
    // Vercel compiles api/server.ts with tsconfig.json and runs the result with Node. ES module
    // output (import …) in a package without "type": "module" crashes every request
    // (FUNCTION_INVOCATION_FAILED), though tsx runs it fine here.
    const pkg = JSON.parse(read("package.json"));
    const ts = JSON.parse(read("tsconfig.json"));
    assert.notEqual(pkg.type, "module");
    assert.equal(ts.compilerOptions.module, "CommonJS");
  });

  it("has every package it uses as a dependency (Vercel installs them for the function)", () => {
    const pkg = JSON.parse(read("package.json"));
    for (const name of ["hono", "@hono/node-server", "ws", "ioredis"]) assert.ok(pkg.dependencies[name], name);
  });
});
