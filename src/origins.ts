// Which sites' pages may use the game server: SITES below, or ALLOWED_ORIGINS if set, comma-separated,
// with * matching one part of a name, e.g. "https://ominigames.vercel.app,https://impostor-*-ogomxr.vercel.app".
// Empty: any site (local development). Requests without an Origin (tests, checks, curl) aren't from a
// browser page, and are let through.

// "https://impostor-*-ogomxr.vercel.app/" becomes /^https:\/\/impostor-[^./]+-ogomxr\.vercel\.app$/.
// An entry that isn't a site address throws, so a typo fails the tests (test/config.test.ts) rather
// than quietly refusing the site.
export function originPatterns(list: string): RegExp[] {
  return list
    .split(",")
    .map((o) => o.trim().toLowerCase().replace(/\/+$/, ""))
    .filter(Boolean)
    .map((o) => {
      if (!/^https?:\/\/[a-z0-9*-]+(\.[a-z0-9*-]+)*(:\d{1,5})?$/.test(o))
        throw new Error(`ALLOWED_ORIGINS: "${o}" should be a site address like https://ominigames.vercel.app`);
      return new RegExp("^" + o.replace(/[.+?^${}()|[\]\\/]/g, "\\$&").replace(/\*/g, "[^./]+") + "$");
    });
}

export const originAllowed = (origin: string | undefined, patterns: RegExp[]) =>
  !origin || patterns.length === 0 || patterns.some((p) => p.test(origin.toLowerCase()));

// The sites whose pages may use the game server on Vercel, unless ALLOWED_ORIGINS says otherwise.
// Two Vercel projects deploy the pages: "imposter" serves the site, ominigames.vercel.app, and
// "impostor" serves the same pages at impostor-inky-beta.vercel.app. Both, plus their previews.
export const SITES = [
  "https://ominigames.vercel.app",
  "https://impostor-inky-beta.vercel.app",
  "https://imposter-*-ogomxr.vercel.app",
  "https://impostor-*-ogomxr.vercel.app",
].join(",");
