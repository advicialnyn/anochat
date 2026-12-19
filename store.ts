/**
 * Minimal KV store abstraction.
 *
 * Production: talks to Vercel KV / Upstash Redis over its REST API, so it
 * works from Vercel serverless functions (no persistent TCP connection).
 * Either env pair is accepted:
 *   KV_REST_API_URL + KV_REST_API_TOKEN            (Vercel KV integration)
 *   UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN (Upstash integration)
 *
 * Local dev only: when neither pair is set, an in-memory store is used so
 * `npm run dev` works with zero setup. In-memory state is per-process, so it
 * cannot work across serverless instances — never deploy relying on it.
 */

export interface KvStore {
  readonly kind: "kv" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(...keys: string[]): Promise<void>;
  exists(key: string): Promise<boolean>;
  expire(key: string, ttlSeconds: number): Promise<void>;
  incr(key: string, ttlSeconds: number): Promise<number>;
  rpush(key: string, value: string): Promise<void>;
  lpop(key: string): Promise<string | null>;
  lrange(key: string): Promise<string[]>;
  ltrim(key: string, start: number, stop: number): Promise<void>;
  lrem(key: string, value: string): Promise<void>;
}

/* ------------------------------- Redis REST ------------------------------ */

class RedisRestStore implements KvStore {
  readonly kind = "kv" as const;
  constructor(
    private url: string,
    private token: string,
  ) {}

  private async command<T>(args: (string | number)[]): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
      cache: "no-store",
    });
    if (!res.ok) {
      throw new Error(`KV request failed (${res.status})`);
    }
    const data = (await res.json()) as { result?: T; error?: string };
    if (data.error) throw new Error(`KV error: ${data.error}`);
    return data.result as T;
  }

  async get(key: string) {
    return this.command<string | null>(["GET", key]);
  }
  async set(key: string, value: string, ttlSeconds: number) {
    await this.command(["SET", key, value, "EX", ttlSeconds]);
  }
  async del(...keys: string[]) {
    if (keys.length) await this.command(["DEL", ...keys]);
  }
  async exists(key: string) {
    return (await this.command<number>(["EXISTS", key])) > 0;
  }
  async expire(key: string, ttlSeconds: number) {
    await this.command(["EXPIRE", key, ttlSeconds]);
  }
  async incr(key: string, ttlSeconds: number) {
    const value = await this.command<number>(["INCR", key]);
    if (value === 1) await this.command(["EXPIRE", key, ttlSeconds]);
    return value;
  }
  async rpush(key: string, value: string) {
    await this.command(["RPUSH", key, value]);
  }
  async lpop(key: string) {
    return this.command<string | null>(["LPOP", key]);
  }
  async lrange(key: string) {
    return (await this.command<string[]>(["LRANGE", key, 0, -1])) ?? [];
  }
  async ltrim(key: string, start: number, stop: number) {
    await this.command(["LTRIM", key, start, stop]);
  }
  async lrem(key: string, value: string) {
    await this.command(["LREM", key, 0, value]);
  }
}

/* --------------------------- In-memory (dev) ----------------------------- */

type Entry =
  | { type: "string"; value: string; expiresAt: number }
  | { type: "list"; value: string[]; expiresAt: number };

class MemoryStore implements KvStore {
  readonly kind = "memory" as const;
  private data = new Map<string, Entry>();

  private live(key: string): Entry | undefined {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string) {
    const entry = this.live(key);
    return entry?.type === "string" ? entry.value : null;
  }
  async set(key: string, value: string, ttlSeconds: number) {
    this.data.set(key, {
      type: "string",
      value,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }
  async del(...keys: string[]) {
    keys.forEach((k) => this.data.delete(k));
  }
  async exists(key: string) {
    return this.live(key) !== undefined;
  }
  async expire(key: string, ttlSeconds: number) {
    const entry = this.live(key);
    if (entry) entry.expiresAt = Date.now() + ttlSeconds * 1000;
  }
  async incr(key: string, ttlSeconds: number) {
    const current = Number((await this.get(key)) ?? "0") + 1;
    const entry = this.live(key);
    const ttl = entry
      ? Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000))
      : ttlSeconds;
    await this.set(key, String(current), ttl);
    return current;
  }
  async rpush(key: string, value: string) {
    const entry = this.live(key);
    if (entry?.type === "list") entry.value.push(value);
    else
      this.data.set(key, {
        type: "list",
        value: [value],
        expiresAt: Date.now() + 3600_000,
      });
  }
  async lpop(key: string) {
    const entry = this.live(key);
    if (entry?.type !== "list" || entry.value.length === 0) return null;
    return entry.value.shift() ?? null;
  }
  async lrange(key: string) {
    const entry = this.live(key);
    return entry?.type === "list" ? [...entry.value] : [];
  }
  async ltrim(key: string, start: number, stop: number) {
    const entry = this.live(key);
    if (entry?.type !== "list") return;
    const len = entry.value.length;
    const from = start < 0 ? Math.max(0, len + start) : start;
    const to = stop < 0 ? len + stop : Math.min(stop, len - 1);
    entry.value = from > to ? [] : entry.value.slice(from, to + 1);
  }
  async lrem(key: string, value: string) {
    const entry = this.live(key);
    if (entry?.type === "list")
      entry.value = entry.value.filter((v) => v !== value);
  }
}

/* --------------------------------- Factory -------------------------------- */

const globalForStore = globalThis as unknown as { __kvStore?: KvStore };

export function getStore(): KvStore {
  if (globalForStore.__kvStore) return globalForStore.__kvStore;

  const url =
    process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token =
    process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;

  if (url && token) {
    globalForStore.__kvStore = new RedisRestStore(url, token);
  } else {
    if (process.env.NODE_ENV === "production") {
      console.warn(
        "[anonymous-chat] No KV env vars set — using in-memory store. " +
          "Connect a Vercel KV / Upstash Redis store before real use.",
      );
    }
    globalForStore.__kvStore = new MemoryStore();
  }
  return globalForStore.__kvStore;
}
