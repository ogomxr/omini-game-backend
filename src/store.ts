// Where games are kept. On Vercel, phones in one game can be connected to different instances of the
// game server, so every game lives in Redis: each instance reads it, saves its changes only if nobody
// saved first (else it reads it again and retries), and hears every change by Redis pub/sub.
// Locally (npm run dev, tests) one process can keep them in memory instead.

import { Redis } from "ioredis";

export type Saved = { version: number; data: string }; // data: the game, as encode() makes it
export type Listener = (message: string) => void;

export interface Store {
  get(code: string): Promise<Saved | null>;
  // Saves the game with this code if it is still at `version` (0: no game has the code), as the next
  // version, and sends `message` to everyone listening to that code. data null: the game is deleted.
  // false: someone else saved first, or the game is gone.
  put(code: string, version: number, data: string | null, message: string): Promise<boolean>;
  listen(code: string, listener: Listener): Promise<() => Promise<void>>; // resolves once listening
  check(): Promise<void>; // throws if the store can't be used
  close(): Promise<void>;
}

const KEEP_S = 2 * 60 * 60; // a game nobody changes for this long is deleted

// Games' Maps (Wolves keeps some) don't survive JSON on their own.
export const encode = (value: unknown) => JSON.stringify(value, (_, v) => (v instanceof Map ? { $map: [...v] } : v));
export const decode = <T>(text: string): T =>
  JSON.parse(text, (_, v) => (v && typeof v === "object" && Array.isArray(v.$map) && Object.keys(v).length === 1 ? new Map(v.$map) : v));

// One process only: npm run dev, and tests (several game servers in one test can share one).
export class MemoryStore implements Store {
  private games = new Map<string, Saved>();
  private listeners = new Map<string, Set<Listener>>();

  async get(code: string) {
    return this.games.get(code) ?? null;
  }
  async put(code: string, version: number, data: string | null, message: string) {
    if ((this.games.get(code)?.version ?? 0) !== version) return false;
    if (data === null) this.games.delete(code);
    else this.games.set(code, { version: version + 1, data });
    // Like Redis, later: listeners hear it after this call returns.
    for (const listener of this.listeners.get(code) ?? []) setImmediate(() => listener(message));
    return true;
  }
  async listen(code: string, listener: Listener) {
    const set = this.listeners.get(code) ?? new Set();
    this.listeners.set(code, set.add(listener));
    return async () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(code);
    };
  }
  async check() {}
  async close() {}
}

// Saves only if the version is still the one read, and announces it, in one step.
const PUT = `
local version = tonumber(redis.call('HGET', KEYS[1], 'v') or '0')
if version ~= tonumber(ARGV[1]) then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('HSET', KEYS[1], 'v', version + 1, 'data', ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3])
end
redis.call('PUBLISH', KEYS[2], ARGV[4])
return 1`;

export class RedisStore implements Store {
  private commands: Redis;
  private subscriber: Redis; // a connection that listens can't send other commands
  private listeners = new Map<string, Set<Listener>>(); // by channel

  // `prefix` keeps apart the games of different uses of one database (tests).
  constructor(
    url: string,
    private prefix = "ominigames:",
  ) {
    const options = { maxRetriesPerRequest: 5, enableAutoPipelining: true };
    this.commands = new Redis(url, options);
    this.subscriber = new Redis(url, options);
    this.subscriber.on("message", (channel: string, message: string) => {
      for (const listener of this.listeners.get(channel) ?? []) listener(message);
    });
    for (const r of [this.commands, this.subscriber]) r.on("error", (e: Error) => console.error(`Redis: ${e.message}`));
  }
  private key(code: string) {
    return `${this.prefix}game:${code}`;
  }
  private channel(code: string) {
    return `${this.prefix}changed:${code}`;
  }

  async get(code: string) {
    const [v, data] = await this.commands.hmget(this.key(code), "v", "data");
    return v && data ? { version: Number(v), data } : null;
  }
  async put(code: string, version: number, data: string | null, message: string) {
    const r = await this.commands.eval(PUT, 2, this.key(code), this.channel(code), version, data ?? "", KEEP_S, message);
    return r === 1;
  }
  async listen(code: string, listener: Listener) {
    const channel = this.channel(code);
    let set = this.listeners.get(channel);
    if (!set) {
      this.listeners.set(channel, (set = new Set()));
      await this.subscriber.subscribe(channel);
    }
    set.add(listener);
    return async () => {
      set.delete(listener);
      if (set.size || this.listeners.get(channel) !== set) return;
      this.listeners.delete(channel);
      await this.subscriber.unsubscribe(channel).catch(() => {});
    };
  }
  async check() {
    await this.commands.ping();
  }
  async close() {
    this.subscriber.disconnect();
    this.commands.disconnect();
  }
}

// On Vercel without a Redis database: every use says so (the health check shows it).
class NoStore implements Store {
  private fail(): never {
    throw new Error("No Redis database: connect one to this Vercel project (Storage → Upstash Redis), then redeploy.");
  }
  get = async () => this.fail();
  put = async () => this.fail();
  listen = async () => this.fail();
  check = async () => this.fail();
  async close() {}
}

// Vercel's Redis integration (Upstash) sets one of these. Without one: memory, except on Vercel.
export function storeFromEnv(env: Record<string, string | undefined>): Store {
  const url = env.REDIS_URL || env.KV_URL;
  if (url) return new RedisStore(url);
  return env.VERCEL ? new NoStore() : new MemoryStore();
}
