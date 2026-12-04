// DP-340: the audit lines of Coolify's API middleware at the edge — Handler::unauthenticated()'s
// api.auth.unauthenticated, EnsureTokenBelongsToCurrentTeamMember's api.auth.token_exceeds_access and ApiAbility's
// api.auth.ability_denied — with shouldRecordAuditEvent()'s five-minute deduplication. A team's line goes to
// deploy-core-worker's /v1/internal/api-v1-audit/{org} over the DEPLOY_CORE_WORKER binding; the contexts are the ones
// Coolify's AuditEvent::attributesFor() was given (tests/deploy-core-worker/fixtures/audit/goldens.json).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApiV1 } from "@api-edge/api-v1/index";
import { addStep, memoryLimiterStore } from "@api-edge/api-v1/limiters";
import { auditDeduplicationWindow } from "@api-edge/api-v1/audit";
import { RateLimiterDO } from "@api-edge/rate-limit-do";
import type { Env } from "@api-edge/env";

const AUDIT = resolve(dirname(fileURLToPath(import.meta.url)), "../../deploy-core-worker/fixtures/audit/goldens.json");
const goldens = (JSON.parse(readFileSync(AUDIT, "utf8")) as { cases: Array<{ event: string; context: Record<string, unknown> }> }).cases;
const golden = (event: string) => goldens.find((g) => g.event === event)!.context;

const ORG = "org_" + "0".repeat(31) + "1";
const USER = "usr_" + "0".repeat(31) + "7";
const START = 1767225600;

function fetcher(handler: (req: Request) => Response | Promise<Response>): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

function harness(resolved: Record<string, unknown>) {
  const sent: Array<{ path: string; headers: Record<string, string | null>; body: unknown }> = [];
  const env = {
    ENVIRONMENT: "test",
    IDENTITY_WORKER: fetcher(() => Response.json({ data: resolved })),
    DEPLOY_CORE_WORKER: fetcher(async (req) => {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/v1/internal/api-v1-audit/")) {
        sent.push({ path, headers: { actor: req.headers.get("x-actor-subject-id"), type: req.headers.get("x-actor-subject-type") }, body: await req.json() });
        return new Response(null, { status: 204 });
      }
      return Response.json({ ok: true });
    }),
  } as Env;
  const limiter = memoryLimiterStore();
  let now = START;
  return {
    sent,
    advance: (s: number) => void (now += s),
    send: (method: string, path: string, ip = "203.0.113.50") =>
      handleApiV1(new Request(`https://api.freeploy.io${path}`, { method, headers: { accept: "application/json", authorization: "Bearer 4|secret", "cf-connecting-ip": ip } }), env, "req_test", { limiter, now: () => now }),
  };
}

describe("the API middleware's audit lines (DP-340)", () => {
  it("ApiAbility: a token without the route's ability writes api.auth.ability_denied in its team, once per five minutes", async () => {
    const h = harness({ status: "ok", tokenNumber: 4, orgId: ORG, userId: USER, abilities: ["read"], canReadSensitive: false });
    const res = await h.send("POST", "/api/v1/projects");
    expect(res.status).toBe(403);
    expect(await res.text()).toBe('{"message":"Missing required permissions: write"}');
    expect(h.sent).toEqual([{ path: `/v1/internal/api-v1-audit/${ORG}`, headers: { actor: USER, type: "user" }, body: { event: "api.auth.ability_denied", context: golden("api.auth.ability_denied") } }]);
    // The same token and abilities again: deduplicated, from any IP.
    await h.send("POST", "/api/v1/projects", "198.51.100.9");
    expect(h.sent).toHaveLength(1);
    // Another required ability is another fingerprint.
    await h.send("DELETE", "/api/v1/projects/p1");
    expect(h.sent.map((s) => (s.body as { context: { required_abilities: string[] } }).context.required_abilities)).toEqual([["write"], ["delete"]]);
    h.advance(300);
    await h.send("POST", "/api/v1/projects");
    expect(h.sent).toHaveLength(3);
    // A permitted request writes nothing.
    await h.send("GET", "/api/v1/projects");
    expect(h.sent).toHaveLength(3);
  });

  it("EnsureTokenBelongsToCurrentTeamMember: api.auth.token_exceeds_access every time, in the token's team", async () => {
    const h = harness({ status: "exceeds_access", tokenNumber: 6, orgId: ORG, userId: USER, abilities: ["write"] });
    for (let i = 0; i < 2; i++) expect((await h.send("GET", "/api/v1/projects")).status).toBe(403);
    expect(h.sent.map((s) => s.body)).toEqual([
      { event: "api.auth.token_exceeds_access", context: golden("api.auth.token_exceeds_access") },
      { event: "api.auth.token_exceeds_access", context: golden("api.auth.token_exceeds_access") },
    ]);
    // An answer without the team (an older identity-worker) writes none.
    const old = harness({ status: "exceeds_access", userId: USER });
    expect((await old.send("GET", "/api/v1/projects")).status).toBe(403);
    expect(old.sent).toEqual([]);
  });

  it("Handler::unauthenticated(): no team, so the line goes to the edge's log only, once per IP in five minutes", async () => {
    const h = harness({ status: "unauthenticated" });
    const logged: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void logged.push(String(args[0]));
    try {
      expect((await h.send("GET", "/api/v1/projects")).status).toBe(401);
      await h.send("GET", "/api/v1/servers");
      await h.send("GET", "/api/v1/projects", "198.51.100.9");
    } finally {
      console.warn = original;
    }
    expect(h.sent).toEqual([]);
    const lines = logged.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => [l.event, l.ip, l.reason, l.guards])).toEqual([
      ["api.auth.unauthenticated", "203.0.113.50", golden("api.auth.unauthenticated").reason, golden("api.auth.unauthenticated").guards],
      ["api.auth.unauthenticated", "198.51.100.9", "Unauthenticated.", ["sanctum"]],
    ]);
  });

  it("auditFailureDeduplicationWindow(), and Cache::add() in the store and the Durable Object", async () => {
    expect([auditDeduplicationWindow("api.auth.unauthenticated"), auditDeduplicationWindow("api.auth.ability_denied"), auditDeduplicationWindow("mcp.auth.scope_denied"), auditDeduplicationWindow("api.auth.token_exceeds_access")]).toEqual([300, 300, 300, null]);
    expect(addStep(null, 300, 10)).toEqual({ added: true, until: 310 });
    expect(addStep(310, 300, 309)).toEqual({ added: false, until: 310 });
    expect(addStep(310, 300, 310)).toEqual({ added: true, until: 610 });
    const d = new RateLimiterDO({} as DurableObjectState, {});
    const add = async (now: number) => ((await (await d.fetch(new Request("https://r/coolify", { method: "POST", body: JSON.stringify({ kind: "coolify-add", seconds: 300, now }) }))).json()) as { added: boolean }).added;
    expect([await add(0), await add(299), await add(300)]).toEqual([true, false, true]);
  });
});
