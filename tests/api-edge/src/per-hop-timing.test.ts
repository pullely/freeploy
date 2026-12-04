// DP-274: one response's Server-Timing carries every hop's own entries — the bearer's lookup and identity-worker's
// call with identity's entries (idn_*), the two-factor gate's call with membership-worker's (tfa_*), the facade's
// (edge_total, edge_downstream) with deploy-core's (dc_*), and the whole request at the edge (edge_request). Names
// and durations only: no id, token or path reaches the header.
import worker from "@api-edge/index";
import { parseServerTiming } from "@saas/contracts/timing";

const USER = "usr_" + "a".repeat(32);
const ORG = "org_" + "b".repeat(32);
const BEARER = "sps_ses_" + "c".repeat(32) + ".secret";

function env() {
  const fetcher = (handle: (url: string) => Response) =>
    ({
      fetch: async (input: RequestInfo | URL) => handle(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url),
    }) as unknown as Fetcher;
  const identity = fetcher(() =>
    Response.json(
      { data: { actor: { actorType: "user", actorId: USER, email: "m@example.com" }, user: { id: USER, email: "m@example.com" } } },
      { headers: { "Server-Timing": 'total;dur=9, resolve;dur=8;desc="x", db_connect;dur=5, db_tx;dur=7, worker_total;dur=10' } },
    ),
  );
  const membership = fetcher(() =>
    Response.json({ data: { required: false, confirmed: false, blocked: false } }, { headers: { "Server-Timing": "db_connect;dur=3, worker_total;dur=4" } }),
  );
  const deployCore = fetcher(() =>
    Response.json({ data: [] }, { headers: { "Server-Timing": "dc_mbr_call;dur=6, dc_db_connect;dur=4, dc_db_tx_q;dur=2, dc_db_tx;dur=8, dc_total;dur=20" } }),
  );
  return { ENVIRONMENT: "test", IDENTITY_WORKER: identity, MEMBERSHIP_WORKER: membership, DEPLOY_CORE_WORKER: deployCore };
}

describe("per-hop Server-Timing (DP-274)", () => {
  it("a console read shows each hop's entries under its own name", async () => {
    const res = await worker.fetch(
      new Request(`https://api.example.com/v1/organizations/${ORG}/deploy/projects`, { headers: { authorization: `Bearer ${BEARER}` } }),
      env() as never,
    );
    expect(res.status).toBe(200);
    const header = res.headers.get("Server-Timing")!;
    const names = parseServerTiming(header).map((m) => m.name);
    for (const name of [
      "edge_auth_cache",
      "edge_auth_idn",
      "idn_total",
      "idn_resolve",
      "idn_db_connect",
      "idn_db_tx",
      "idn_worker_total",
      "edge_auth_put",
      "edge_2fa_call",
      "tfa_db_connect",
      "tfa_worker_total",
      "edge_2fa",
      "edge_ratelimit",
      "edge_total",
      "edge_auth",
      "edge_downstream",
      "dc_mbr_call",
      "dc_db_connect",
      "dc_db_tx",
      "dc_total",
      "edge_request",
    ]) {
      expect([name, names.includes(name)]).toEqual([name, true]);
    }
    // The facade resolves the bearer again after the gate: its entries are numbered, not lost.
    expect(names).toContain("edge_auth_idn_2");
    // Downstream durations are carried as they were measured there.
    expect(parseServerTiming(header).find((m) => m.name === "idn_db_connect")!.durationMs).toBe(5);
    // Nothing but names and durations.
    expect(header).not.toMatch(/usr_|org_|sps_ses|secret|desc=|projects/);
  });
});
