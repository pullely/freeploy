// DP-274: deploy-core-worker's own Server-Timing entries. index.ts runs each request in a timing sink that prefixes
// `dc_` (as below): membership-worker's call (`dc_mbr_call`) with its own entries (`dc_mbr_…`), policy-worker's call
// (`dc_pol_call`), and a read answered from the isolate's copies (`dc_mbr_hit`, `dc_pol_hit`). Names and durations only.
import { createTimings, parseServerTiming } from "@saas/contracts/timing";
import { prefixedSink, runWithTimingSink } from "@saas/db/hyperdrive";
import type { Env } from "@deploy-core-worker/env";
import { route } from "@deploy-core-worker/router";
import { clearMembershipFactsCache } from "@deploy-core-worker/membership-client";
import { clearPolicyDecisionCache } from "@deploy-core-worker/policy-client";

const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const USER = "usr_" + "0".repeat(31) + "2";

const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...headers } });
const fetcher = (handler: () => Response): Fetcher => ({ fetch: () => Promise.resolve(handler()) }) as unknown as Fetcher;

const env = {
  ENVIRONMENT: "test",
  // Present for the handler's binding check; a denied read never opens it.
  PLATFORM_DB: { connectionString: "postgres://unused" },
  MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } }, { "Server-Timing": "db_connect;dur=3, db_tx;dur=5, worker_total;dur=9" })),
  POLICY_WORKER: fetcher(() => json({ data: { allow: false, reason: "no_membership" } })),
} as unknown as Env;

async function timedRoute(): Promise<{ status: number; names: string[] }> {
  const timings = createTimings();
  const request = new Request(`https://deploy-core.internal/v1/organizations/${ORG_PUBLIC}/deploy/servers`, {
    headers: { "x-actor-subject-id": USER, "x-actor-subject-type": "user", "x-request-id": "req_t" },
  });
  const res = await runWithTimingSink(prefixedSink(timings, "dc_"), () => route(request, env));
  return { status: res.status, names: parseServerTiming(timings.header()).map((m) => m.name) };
}

describe("deploy-core-worker's per-hop timing (DP-274)", () => {
  beforeEach(() => {
    clearMembershipFactsCache(true);
    clearPolicyDecisionCache(true);
  });

  it("a read records membership's call with membership's own entries, and policy's call", async () => {
    const { status, names } = await timedRoute();
    expect(status).toBeGreaterThanOrEqual(400);
    expect(names).toEqual(expect.arrayContaining(["dc_mbr_call", "dc_mbr_db_connect", "dc_mbr_db_tx", "dc_mbr_worker_total", "dc_pol_call"]));
    expect(names.join(" ")).not.toMatch(/usr_|org_/);
  });

  it("a read within the facts' TTL records the isolate's hits instead of the calls", async () => {
    await timedRoute();
    const { names } = await timedRoute();
    expect(names).toContain("dc_mbr_hit");
    expect(names).toContain("dc_pol_hit");
    expect(names).not.toContain("dc_mbr_call");
    expect(names).not.toContain("dc_pol_call");
  });
});
