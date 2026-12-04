// DP-276: the two-factor gate's pass in the data centre's Cache API, behind the isolate's copy. A cold isolate's read
// passes on a pass another isolate was given; the copy keeps the stamp of membership-worker's answer (30 s); a write
// always asks; a refusal, a failure or a malformed answer drops it everywhere it is kept here; the key is hashed.
import { cacheApiGatePasses, GATE_PASS_TTL_MS, twoFactorGate } from "@api-edge/two-factor-gate";

const USER = "usr_" + "a".repeat(32);
const ORG = "org_" + "b".repeat(32);
const PATH = `/v1/organizations/${ORG}/deploy/servers`;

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

function env(answer: () => Response) {
  let gateCalls = 0;
  const identity = {
    fetch: async () => Response.json({ data: { actor: { actorType: "user", actorId: USER, email: "m@example.com" } } }),
  } as unknown as Fetcher;
  const membership = { fetch: async () => (gateCalls++, answer()) } as unknown as Fetcher;
  return { env: { ENVIRONMENT: "test", IDENTITY_WORKER: identity, MEMBERSHIP_WORKER: membership } as never, gateCalls: () => gateCalls };
}

const req = (method = "GET") =>
  new Request(`https://api.example.com${PATH}`, { method, headers: { authorization: `Bearer sps_ses_${"c".repeat(32)}.secret` }, ...(method === "GET" ? {} : { body: "{}" }) });
const notBlocked = () => Response.json({ data: { blocked: false } });
const blocked = () => Response.json({ data: { blocked: true } });

describe("the gate's pass in the data centre's cache (DP-276)", () => {
  it("a cold isolate's read passes on another isolate's pass; the key is hashed and the value is the stamp", async () => {
    const colo = fakeCache();
    const e = env(notBlocked);
    expect(await twoFactorGate(req(), e.env, "r1", PATH, cacheApiGatePasses(colo.cache))).toBeNull();
    expect(await twoFactorGate(req(), e.env, "r2", PATH, cacheApiGatePasses(colo.cache))).toBeNull();
    expect(e.gateCalls()).toBe(1);
    const [url, body] = [...colo.store.entries()][0]!;
    expect(url).toMatch(/^https:\/\/gate-pass\.internal\/v1\/[0-9a-f]{64}$/);
    expect(url).not.toContain(USER);
    expect(Object.keys(JSON.parse(body))).toEqual(["exp"]);
  });

  it("keeps the stamp across tiers, and a write always asks", async () => {
    const colo = fakeCache();
    let t = 1_000;
    const e = env(notBlocked);
    await twoFactorGate(req(), e.env, "r1", PATH, cacheApiGatePasses(colo.cache, () => t));
    t += GATE_PASS_TTL_MS - 1;
    await twoFactorGate(req(), e.env, "r2", PATH, cacheApiGatePasses(colo.cache, () => t));
    expect(e.gateCalls()).toBe(1);
    t += 1;
    await twoFactorGate(req(), e.env, "r3", PATH, cacheApiGatePasses(colo.cache, () => t));
    expect(e.gateCalls()).toBe(2);
    await twoFactorGate(req("POST"), e.env, "w", PATH, cacheApiGatePasses(colo.cache, () => t));
    expect(e.gateCalls()).toBe(3);
  });

  it("a refusal drops the pass for every isolate of the data centre", async () => {
    const colo = fakeCache();
    await twoFactorGate(req(), env(notBlocked).env, "r1", PATH, cacheApiGatePasses(colo.cache));
    const now = env(blocked);
    expect((await twoFactorGate(req("PATCH"), now.env, "w", PATH, cacheApiGatePasses(colo.cache)))!.status).toBe(403);
    expect(colo.store.size).toBe(0);
    expect((await twoFactorGate(req(), now.env, "r2", PATH, cacheApiGatePasses(colo.cache)))!.status).toBe(403);
    expect(now.gateCalls()).toBe(2);
  });

  it("a failure or a malformed answer is never kept, and drops the pass", async () => {
    const colo = fakeCache();
    await twoFactorGate(req(), env(notBlocked).env, "r1", PATH, cacheApiGatePasses(colo.cache));
    const down = env(() => new Response("{}", { status: 500 }));
    expect((await twoFactorGate(req("POST"), down.env, "w", PATH, cacheApiGatePasses(colo.cache)))!.status).toBe(503);
    expect(colo.store.size).toBe(0);
    const odd = env(() => Response.json({ data: {} }));
    expect(await twoFactorGate(req(), odd.env, "r2", PATH, cacheApiGatePasses(colo.cache))).toBeNull();
    expect(await twoFactorGate(req(), odd.env, "r3", PATH, cacheApiGatePasses(colo.cache))).toBeNull();
    expect(odd.gateCalls()).toBe(2);
    expect(colo.store.size).toBe(0);
  });
});
