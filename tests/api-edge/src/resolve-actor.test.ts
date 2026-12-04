import { resolveActor, type ActorInfo, type ActorFailure } from "@api-edge/resolve-actor";
import { ACTOR_CACHE_TTL_SECONDS, cacheApiStore, clearActorMemory, hashToken, memoryStore, noopStore, type ActorCacheStore } from "@api-edge/actor-cache";
import type { Env } from "@api-edge/env";

// In-memory cache store keyed by token (for asserting hit/miss/evict logic).
function memStore(): ActorCacheStore & { size: () => number } {
  const m = new Map<string, ActorInfo>();
  return {
    async get(token) {
      return m.get(token) ?? null;
    },
    async set(token, actor) {
      m.set(token, actor);
    },
    async evict(token) {
      m.delete(token);
    },
    size: () => m.size,
  };
}

// Counting identity-worker fetcher.
function identityFetcher(opts: { ok?: boolean; actorId?: string } = {}) {
  let calls = 0;
  const fetcher = {
    fetch: async () => {
      calls += 1;
      if (opts.ok === false) {
        return new Response(JSON.stringify({ error: { code: "unauthenticated" } }), { status: 401 });
      }
      return new Response(
        JSON.stringify({
          data: {
            actor: { actorType: "user", actorId: opts.actorId ?? "usr_abc", orgId: "org_1" },
            user: { id: opts.actorId ?? "usr_abc", email: "a@x.io" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  } as unknown as Fetcher;
  return { fetcher, calls: () => calls };
}

function req(token: string | null): Request {
  const headers = new Headers();
  if (token) headers.set("authorization", `Bearer ${token}`);
  return new Request("https://edge.test/v1/organizations", { headers });
}
const isActor = (r: ActorInfo | ActorFailure): r is ActorInfo => !("error" in r);

describe("resolveActor bearer cache (PERF2)", () => {
  it("resolves via identity on a cold miss and caches the result", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    const r = await resolveActor(req("tok_1"), env, "req_1", { cache });
    expect(isActor(r)).toBe(true);
    if (isActor(r)) expect(r.subjectId).toBe("usr_abc");
    expect(calls()).toBe(1);
    expect(cache.size()).toBe(1);
  });

  it("serves a warm hit WITHOUT calling identity again", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    await resolveActor(req("tok_1"), env, "req_1", { cache });
    const r2 = await resolveActor(req("tok_1"), env, "req_2", { cache });
    expect(isActor(r2)).toBe(true);
    expect(calls()).toBe(1); // identity hit only once
  });

  it("does NOT cache a denied resolution (re-hits identity next time)", async () => {
    const { fetcher, calls } = identityFetcher({ ok: false });
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    const r = await resolveActor(req("bad"), env, "req_1", { cache });
    expect(isActor(r)).toBe(false);
    expect(cache.size()).toBe(0);
    await resolveActor(req("bad"), env, "req_2", { cache });
    expect(calls()).toBe(2); // not served from cache
  });

  it("re-resolves after eviction (logout)", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    await resolveActor(req("tok_1"), env, "req_1", { cache });
    await cache.evict("tok_1");
    await resolveActor(req("tok_1"), env, "req_2", { cache });
    expect(calls()).toBe(2);
  });

  it("keeps tokens isolated — a different token is a separate cache entry", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    await resolveActor(req("tok_a"), env, "r1", { cache });
    await resolveActor(req("tok_b"), env, "r2", { cache });
    expect(calls()).toBe(2);
    expect(cache.size()).toBe(2);
  });

  it("rejects a missing/invalid Authorization header before any identity call or cache write", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    const r = await resolveActor(req(null), env, "req_1", { cache });
    expect(isActor(r)).toBe(false);
    expect(calls()).toBe(0);
    expect(cache.size()).toBe(0);
  });

  it("noopStore never caches (every get misses)", async () => {
    const { fetcher, calls } = identityFetcher();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    await resolveActor(req("tok_1"), env, "r1", { cache: noopStore() });
    await resolveActor(req("tok_1"), env, "r2", { cache: noopStore() });
    expect(calls()).toBe(2);
  });
});

describe("DP-260: reads only, and the isolate's copy", () => {
  const writeReq = (token: string, method: string) => new Request("https://edge.test/v1/organizations/org_1/deploy/projects", { method, headers: { authorization: `Bearer ${token}` } });

  it("a write never reads the cache: identity vouches for it every time (and the cache is refreshed)", async () => {
    const { fetcher, calls } = identityFetcher();
    const cache = memStore();
    const env = { IDENTITY_WORKER: fetcher } as unknown as Env;
    await resolveActor(req("tok_w"), env, "r1", { cache });
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) await resolveActor(writeReq("tok_w", method), env, "r", { cache });
    expect(calls()).toBe(5);
  });

  it("a write with a session identity no longer accepts is refused, even with a cached read", async () => {
    const ok = identityFetcher();
    const cache = memStore();
    await resolveActor(req("tok_r"), { IDENTITY_WORKER: ok.fetcher } as unknown as Env, "r1", { cache });
    const revoked = identityFetcher({ ok: false });
    const r = await resolveActor(writeReq("tok_r", "POST"), { IDENTITY_WORKER: revoked.fetcher } as unknown as Env, "r2", { cache });
    expect(isActor(r)).toBe(false);
  });

  it("the isolate's copy serves for the TTL after identity's answer, then misses", async () => {
    clearActorMemory();
    let t = 1_000_000;
    const store = memoryStore(() => t);
    const actor: ActorInfo = { subjectId: "usr_1", subjectType: "user", email: "a@x.io" };
    await store.set("tok_m", actor);
    t += ACTOR_CACHE_TTL_SECONDS * 1000 - 1;
    expect(await store.get("tok_m")).toEqual(actor);
    t += 1;
    expect(await store.get("tok_m")).toBeNull();
  });

  it("with the Cache API: a hit there is copied with its own stamp, never a fresh one; an unstamped entry is a miss", async () => {
    clearActorMemory();
    const entries = new Map<string, string>();
    const fakeCache = {
      match: async (key: string) => (entries.has(key) ? new Response(entries.get(key)!) : undefined),
      put: async (key: string, res: Response) => void entries.set(key, await res.text()),
      delete: async (key: string) => entries.delete(key),
    };
    (globalThis as { caches?: unknown }).caches = { default: fakeCache };
    try {
      let t = 5_000_000;
      const actor: ActorInfo = { subjectId: "usr_2", subjectType: "user", email: "b@x.io" };
      await cacheApiStore(() => t).set("tok_c", actor);
      clearActorMemory(); // another isolate in the colo: only the Cache API has it
      t += 20_000;
      expect(await cacheApiStore(() => t).get("tok_c")).toEqual(actor);
      t += 10_000; // 30 s after identity's answer: the copy taken at 20 s does not outlive it
      expect(await cacheApiStore(() => t).get("tok_c")).toBeNull();

      const [key] = [...entries.keys()];
      entries.set(key!, JSON.stringify(actor)); // a pre-DP-260 entry without a stamp
      clearActorMemory();
      expect(await cacheApiStore(() => t).get("tok_c")).toBeNull();

      await cacheApiStore(() => t).set("tok_c", actor);
      await cacheApiStore(() => t).evict("tok_c"); // logout: both layers
      expect(await cacheApiStore(() => t).get("tok_c")).toBeNull();
      expect(entries.size).toBe(0);
    } finally {
      delete (globalThis as { caches?: unknown }).caches;
      clearActorMemory();
    }
  });
});

describe("hashToken", () => {
  it("is a deterministic 64-char hex digest and differs per token", async () => {
    const a1 = await hashToken("tok_1");
    const a2 = await hashToken("tok_1");
    const b = await hashToken("tok_2");
    expect(a1).toMatch(/^[0-9a-f]{64}$/);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toContain("tok_1"); // never embeds the raw token
  });
});
