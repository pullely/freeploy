// DP-260/DP-261: deploy-core-worker's isolate copies of membership facts (reads only, 30 s) and of policy decisions
// (the whole question, facts included), and one request never asking membership twice at once.
import { clearMembershipFactsCache, fetchAuthorizationContext, MEMBERSHIP_FACTS_TTL_MS } from "@deploy-core-worker/membership-client";
import { authorizeViaPolicy, clearPolicyDecisionCache } from "@deploy-core-worker/policy-client";
import type { MembershipFact } from "@saas/contracts/policy";
import type { Env } from "@deploy-core-worker/env";
import { runWithDeployAccess, type DeployAccessScope } from "@saas/db/deploy";
import { handleProjects, type ProjectsRunner } from "@deploy-core-worker/handlers/projects";
import type { ProjectStore } from "@deploy-core-worker/projects/service";

const ORG = "0b0b0b0b-0000-4000-8000-00000000000a";
const admin = [{ role: "admin", scope: { kind: "organization", orgId: ORG } }] as unknown as MembershipFact[];
const viewer = [{ role: "viewer", scope: { kind: "organization", orgId: ORG } }] as unknown as MembershipFact[];

// The other suites run with the caches off (setup-caches.ts); these run as the Worker does.
beforeEach(() => {
  clearMembershipFactsCache(true);
  clearPolicyDecisionCache(true);
});

function membership(initial: MembershipFact[] | "down") {
  let facts: MembershipFact[] | "down" = initial;
  let calls = 0;
  const fetcher = {
    fetch: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 1));
      if (facts === "down") return new Response("{}", { status: 503 });
      return Response.json({ data: { memberships: facts } });
    },
  } as unknown as Fetcher;
  return { fetcher, calls: () => calls, set: (f: MembershipFact[] | "down") => (facts = f) };
}

describe("membership facts per isolate (DP-260)", () => {
  it("a read may rest on facts fetched within the TTL; after it, membership is asked again", async () => {
    const m = membership(admin);
    let t = 1_000;
    const now = () => t;
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true, now });
    t += MEMBERSHIP_FACTS_TTL_MS - 1;
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true, now });
    expect(m.calls()).toBe(1);
    t += 1;
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r3", { cached: true, now });
    expect(m.calls()).toBe(2);
  });

  it("a write (cached false, the default) always asks, and its answer replaces the copy: a removal ends reads at once on this isolate", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    m.set([]);
    const write = await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2");
    expect(write).toEqual({ ok: true, memberships: [] });
    const read = await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r3", { cached: true });
    expect(read).toEqual({ ok: true, memberships: [] });
    expect(m.calls()).toBe(2);
  });

  it("a failure is never kept, and it drops the copy", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    m.set("down");
    expect((await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2")).ok).toBe(false);
    expect((await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r3", { cached: true })).ok).toBe(false);
    expect(m.calls()).toBe(3);
  });

  it("keeps subjects and orgs apart", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
    await fetchAuthorizationContext(m.fetcher, "usr_2", "user", ORG, "r2", { cached: true });
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", "0b0b0b0b-0000-4000-8000-00000000000b", "r3", { cached: true });
    await fetchAuthorizationContext(m.fetcher, "usr_1", "service_principal", ORG, "r4", { cached: true });
    expect(m.calls()).toBe(4);
  });

  it("one request (its access scope) asking twice asks once; two requests with the same id do not share an answer", async () => {
    const m = membership(admin);
    const scope = () => ({ orgId: ORG, subject: "user:usr_1", grants: undefined }) as DeployAccessScope;
    const one = scope();
    const [a, b] = await runWithDeployAccess(one, () =>
      Promise.all([fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "same-id"), fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "same-id")]),
    );
    expect(a).toEqual(b);
    expect(m.calls()).toBe(1);
    expect(one.grants).not.toBeUndefined();
    const two = scope();
    await runWithDeployAccess(two, () => fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "same-id"));
    expect(m.calls()).toBe(2);
    expect(two.grants).not.toBeUndefined();
  });

  it("in a request, a read's copy of the facts sets the scope's grants; a later fresh ask replaces them", async () => {
    const m = membership(admin);
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "warm", { cached: true });
    const s = { orgId: ORG, subject: "user:usr_1", grants: undefined } as DeployAccessScope;
    await runWithDeployAccess(s, async () => {
      await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
      expect(m.calls()).toBe(1); // the isolate's copy
      expect(s.grants).not.toBeUndefined();
      await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true });
      expect(m.calls()).toBe(1); // kept for the request
      await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1");
      expect(m.calls()).toBe(2); // a write's ask is never answered by the copy
      await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1");
      expect(m.calls()).toBe(2); // the fresh answer is kept for the request
    });
  });

  it("carries the access_grants fact: a grant change reaches a read within the TTL, a write at once", async () => {
    const limited = [...admin, { kind: "access_grants", grants: [{ scope: "project", uuid: "p1", levels: ["read"] }] }] as unknown as MembershipFact[];
    const m = membership(admin);
    let t = 0;
    const now = () => t;
    await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r1", { cached: true, now });
    m.set(limited);
    expect((await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r2", { cached: true, now })).ok && m.calls()).toBe(1);
    t = MEMBERSHIP_FACTS_TTL_MS;
    expect(await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r3", { cached: true, now })).toEqual({ ok: true, memberships: limited });
    m.set(admin);
    expect(await fetchAuthorizationContext(m.fetcher, "usr_1", "user", ORG, "r4", { now })).toEqual({ ok: true, memberships: admin });
  });
});

describe("the service bindings of a console GET (DP-259 map)", () => {
  it("GET /deploy/projects asks membership once and policy twice when cold, nothing when warm; a write always asks", async () => {
    const calls = { membership: 0, policy: 0, transactions: 0 };
    const env = {
      ENVIRONMENT: "test",
      PLATFORM_DB: { connectionString: "postgres://unused" },
      MEMBERSHIP_WORKER: { fetch: async () => (calls.membership++, Response.json({ data: { memberships: admin } })) },
      POLICY_WORKER: { fetch: async () => (calls.policy++, Response.json({ data: { allow: true } })) },
    } as unknown as Env;
    const runner: ProjectsRunner = async (_env, _org, fn) => {
      calls.transactions++;
      return fn({ list: async () => [] } as unknown as ProjectStore);
    };
    const get = () => handleProjects(env, `r${Math.random()}`, { subjectId: "usr_1", subjectType: "user" }, ORG, [], new Request("https://x/v1/organizations/org_x/deploy/projects"), runner);
    expect((await get()).status).toBe(200);
    expect(calls).toEqual({ membership: 1, policy: 2, transactions: 1 });
    expect((await get()).status).toBe(200);
    expect(calls).toEqual({ membership: 1, policy: 2, transactions: 2 });
    const post = new Request("https://x/v1/organizations/org_x/deploy/projects", { method: "POST", body: JSON.stringify({ name: "" }), headers: { "content-type": "application/json" } });
    await handleProjects(env, "rw", { subjectId: "usr_1", subjectType: "user" }, ORG, [], post, runner);
    expect(calls.membership).toBe(2);
  });
});

function policy(answer: () => Response) {
  let calls = 0;
  const fetcher = { fetch: async () => (calls++, answer()) } as unknown as Fetcher;
  return { fetcher, calls: () => calls };
}

describe("policy decisions per isolate (DP-260)", () => {
  const resource = { kind: "organization", orgId: ORG } as never;

  it("the same question is asked once; other facts or another action are another question", async () => {
    const p = policy(() => Response.json({ data: { allow: true } }));
    for (let i = 0; i < 3; i++) await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.read", resource, admin, `r${i}`);
    expect(p.calls()).toBe(1);
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.read", resource, viewer, "r4");
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.write", resource, admin, "r5");
    expect(p.calls()).toBe(3);
  });

  it("a denial is a decision too, kept with its reason", async () => {
    const p = policy(() => Response.json({ data: { allow: false, reason: "no_role" } }));
    expect(await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.write", resource, viewer, "r1")).toEqual({ allow: false, reason: "no_role" });
    expect(await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.write", resource, viewer, "r2")).toEqual({ allow: false, reason: "no_role" });
    expect(p.calls()).toBe(1);
  });

  it("a failure to decide is never kept", async () => {
    const p = policy(() => new Response("", { status: 500 }));
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.read", resource, admin, "r1");
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "deploy.resource.read", resource, admin, "r2");
    expect(p.calls()).toBe(2);
  });

  it("platform actions are always asked (PLATFORM_OPERATORS, not the question, decides them)", async () => {
    const p = policy(() => Response.json({ data: { allow: true } }));
    const platform = { kind: "platform", orgId: "platform" } as never;
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "platform.read", platform, [], "r1");
    await authorizeViaPolicy(p.fetcher, "usr_1", "user", "platform.read", platform, [], "r2");
    expect(p.calls()).toBe(2);
  });

  it("an entry ages out", async () => {
    const p = policy(() => Response.json({ data: { allow: true } }));
    let t = 0;
    await authorizeViaPolicy(p.fetcher, "usr_9", "user", "deploy.resource.read", resource, admin, "r1", () => t);
    t = 60_000;
    await authorizeViaPolicy(p.fetcher, "usr_9", "user", "deploy.resource.read", resource, admin, "r2", () => t);
    expect(p.calls()).toBe(2);
  });
});
