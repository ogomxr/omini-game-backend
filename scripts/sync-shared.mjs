// npm run sync-shared: copies the game's shared files (the messages, and the rules of both games)
// from the pages' repo, omini-game-web, into shared/. Those files live there; shared/ is a copy, kept
// identical (omini-game-web's CI fails if it isn't).
//   OMINI_GAME_WEB   where omini-game-web is (default: next to this repo, ../omini-game-web)

import { copyFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SHARED = ["protocol.ts", "engine.ts", "wolves.ts", "words.ts"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const web = path.resolve(root, process.env.OMINI_GAME_WEB ?? "../omini-game-web");
if (!existsSync(path.join(web, "lib", "protocol.ts"))) {
  console.error(`No omini-game-web at ${web}. Clone it next to this repo, or set OMINI_GAME_WEB.`);
  process.exit(1);
}
for (const file of SHARED) {
  const from = path.join(web, "lib", file);
  const to = path.join(root, "shared", file);
  const same = existsSync(to) && readFileSync(from, "utf8") === readFileSync(to, "utf8");
  if (!same) copyFileSync(from, to);
  console.log(`${same ? "same   " : "updated"} shared/${file}`);
}
