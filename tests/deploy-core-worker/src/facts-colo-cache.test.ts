// DP-276: membership facts in the data centre's Cache API, behind the isolate's copy. A cold isolate's read takes
// another isolate's copy instead of asking membership-worker; the copy keeps membership's stamp (30 s), so the two
// tiers never serve facts longer than that; a write's fresh answer replaces it; a failure drops it. The key is hashed.
import { clearMembershipFactsCache, fetchAuthorizationContext, MEMBERSHIP_FACTS_TTL_MS } from "@deploy-core-worker/membership-client";
import { cacheApiFacts, useFactsColoCache } from "@deploy-core-worker/facts-colo-cache";
import type { MembershipFact } from "@saas/contracts/policy";

const ORG = "0b0b0b0b-0000-4000-8000-00000000000a";
const admin = [{ role: "admin", scope: { kind: "organization", orgId: ORG } }] as unknown as MembershipFact[];
const viewer = [{ role: "viewer", scope: { kind: "organization", orgId: ORG } }] as unknown as MembershipFact[];

/** A data centre's cache: URL → body. */
function fakeCache() {
  const store = new Map<string, string>();
  return {
    store,
    cache: {
      match: async (key: string) => (store.has(key) ? new Response(store.get(key)) : undefined),
      put: async (key: string, res: Response) => void store.set(key, await res.text()),
      delete: async (key: string) => store.delete(key),
    },
  };
}

function membership(initial: MembershipFact[] | "down") {
  let facts: MembershipFact[] | "down" = initial;
  let calls = 0;
  const fetcher = {
    fetch: async () => {
      calls++;
      if (facts === "down") return new Response("{}", { status: 503 });
      return Response.json({ data: { memberships: facts } });
    },
  } as unknown as Fetcher;
  return { fetcher, calls: () => calls, set: (f: MembershipFact[] | "down") => (facts = f) };
}

/** A new isolate: its own copy forgotten, the data centre's kept. */
const coldIsolate = () => clearMembershipFactsCache(true);

describe("membership facts in the data centre's cache (DP-276)", () => {
  let colo: ReturnType<typeof fakeCache>;
  beforeEach(() => {
    colo = fakeCache();
    useFactsColoCache(cacheApiFacts(colo.cache));
    clearMembershipFactsCache(true);
  });
  afterAll(() => useFactsColoCache(null));

  it("a cold isolate's read takes the data centre's copy instead of asking membership", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    coldIsolate();
    expect(await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true })).toEqual({ ok: true, memberships: admin });
    expect(m.calls()).toBe(1);
    // Hashed key; the value holds the facts and the stamp only.
    const [url, body] = [...colo.store.entries()][0]!;
    expect(url).toMatch(/^https:\/\/membership-facts\.internal\/v1\/[0-9a-f]{64}$/);
    expect(url).not.toContain("usr_1");
    expect(Object.keys(JSON.parse(body!)).sort()).toEqual(["exp", "memberships"]);
  });

  it("keeps membership's stamp across tiers: never longer than the TTL after membership answered", async () => {
    const m = membership(admin);
    let t = 10_000;
    const now = () => t;
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true, now });
    t += MEMBERSHIP_FACTS_TTL_MS - 1;
    coldIsolate();
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true, now });
    expect(m.calls()).toBe(1);
    t += 1; // the copy taken from the data centre expires with it, not 30 s after it was taken
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r3", { cached: true, now });
    expect(m.calls()).toBe(2);
  });

  it("a write never reads it, and its fresh answer replaces it for every isolate", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    m.set(viewer);
    expect(await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "w")).toEqual({ ok: true, memberships: viewer });
    expect(m.calls()).toBe(2);
    coldIsolate();
    expect(await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true })).toEqual({ ok: true, memberships: viewer });
    expect(m.calls()).toBe(2);
  });

  it("a failure drops it, and is never kept", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    m.set("down");
    expect((await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "w")).ok).toBe(false);
    expect(colo.store.size).toBe(0);
    coldIsolate();
    expect((await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true })).ok).toBe(false);
    expect(m.calls()).toBe(3);
  });

  it("keeps subjects and orgs apart, and ignores an entry without a stamp", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    coldIsolate();
    await fetchAuthorizationContext(m.fetcher, "usr_2", "user", ORG, "r2", { cached: true });
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", "0b0b0b0b-0000-4000-8000-00000000000b", "r3", { cached: true });
    expect(m.calls()).toBe(3);
    for (const key of colo.store.keys()) colo.store.set(key, JSON.stringify({ memberships: admin }));
    coldIsolate();
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r4", { cached: true });
    expect(m.calls()).toBe(4);
  });

  it("with the caches off (the other suites), neither tier is read or written", async () => {
    clearMembershipFactsCache(false);
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true });
    expect(m.calls()).toBe(2);
    expect(colo.store.size).toBe(0);
  });
});
