// DP-265: RequireTeamTwoFactor at the edge. A sign-in session's request in an org whose team requires two-factor
// authentication, from a member without it, is refused with Coolify's 403 before any worker answers; the setup, the
// sign-out, the profile and the org list (identity's /v1/auth/*, /v1/organizations) stay reachable; tokens are not
// gated (Coolify's `api` middleware group has no RequireTeamTwoFactor): an API key on /v1 and a token on /api/v1.
import worker from "@api-edge/index";
import { GATE_PASS_TTL_MS, memoryGatePasses, TWO_FACTOR_REQUIRED_MESSAGE, twoFactorGate, twoFactorGateOrg } from "@api-edge/two-factor-gate";

interface Call {
  url: string;
  body: string | null;
}

const USER = "usr_" + "a".repeat(32);

function setup(opts: { blocked?: boolean; gateStatus?: number; actorType?: string } = {}) {
  const calls: Call[] = [];
  const record = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, body: typeof init?.body === "string" ? init.body : null });
    return url;
  };
  const fetcher = (handle: (url: string) => Response) =>
    ({ fetch: async (input: RequestInfo | URL, init?: RequestInit) => handle(await record(input, init)) }) as unknown as Fetcher;
  const identity = fetcher((url) =>
    url.includes("/v1/auth/resolve")
      ? Response.json({ data: { actor: { actorType: opts.actorType ?? "user", actorId: USER, email: "m@example.com" }, user: { id: USER, email: "m@example.com" } } })
      : url.includes("/api-tokens/resolve")
        ? Response.json({ data: { status: "ok", tokenNumber: 1, orgId: ORG, userId: USER, abilities: ["root"], canReadSensitive: false } })
        : Response.json({ data: { ok: true } }),
  );
  const membership = fetcher((url) =>
    url.endsWith("/v1/internal/membership/two-factor-gate")
      ? opts.gateStatus
        ? new Response("{}", { status: opts.gateStatus })
        : Response.json({ data: { required: true, confirmed: !opts.blocked, blocked: opts.blocked === true } })
      : Response.json({ data: { organization: { id: "org_x" } } }),
  );
  const downstream = fetcher(() => Response.json({ data: { ok: true } }));
  const env = { ENVIRONMENT: "test", IDENTITY_WORKER: identity, MEMBERSHIP_WORKER: membership, DEPLOY_CORE_WORKER: downstream, CONFIG_WORKER: downstream, BILLING_WORKER: downstream };
  return { env, calls };
}

const ORG = "org_" + "b".repeat(32);
const req = (path: string, method = "GET", bearer = "sps_ses_" + "c".repeat(32) + ".secret") =>
  new Request(`https://api.example.com${path}`, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });

describe("RequireTeamTwoFactor at the edge (DP-265)", () => {
  it("covers an org-scoped path of a sign-in session, nothing else", () => {
    const session = "Bearer sps_ses_" + "c".repeat(32) + ".s";
    expect(twoFactorGateOrg(`/v1/organizations/${ORG}/deploy/servers`, session)).toBe(ORG);
    expect(twoFactorGateOrg(`/v1/organizations/${ORG}`, session)).toBe(ORG);
    expect(twoFactorGateOrg(`/v1/organizations/${ORG}/team/members`, session)).toBe(ORG);
    expect(twoFactorGateOrg("/v1/organizations", session)).toBeNull();
    expect(twoFactorGateOrg("/v1/auth/two-factor", session)).toBeNull();
    expect(twoFactorGateOrg("/v1/auth/logout", session)).toBeNull();
    expect(twoFactorGateOrg("/v1/team-invitations/inv_x", session)).toBeNull();
    // An API key (a token, not a session) is not gated.
    expect(twoFactorGateOrg(`/v1/organizations/${ORG}/deploy/servers`, "Bearer sk_live_abc")).toBeNull();
  });

  it("refuses a blocked member's console request with Coolify's 403, before the worker that would answer it", async () => {
    for (const [path, method] of [[`/v1/organizations/${ORG}/deploy/servers`, "GET"], [`/v1/organizations/${ORG}/deploy/projects`, "POST"], [`/v1/organizations/${ORG}/team`, "PATCH"], [`/v1/organizations/${ORG}`, "GET"]] as const) {
      const { env, calls } = setup({ blocked: true });
      const res = await worker.fetch(req(path, method), env as never);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { error: { code: string; message: string } }).error).toMatchObject({ code: "two_factor_required", message: TWO_FACTOR_REQUIRED_MESSAGE });
      const gate = calls.find((c) => c.url.endsWith("/two-factor-gate"))!;
      expect(JSON.parse(gate.body!)).toEqual({ orgId: ORG, subjectId: USER });
      expect(calls.some((c) => c.url.includes("deploy-core") || c.url.includes("/team"))).toBe(false);
    }
  });

  it("lets a member through when the team does not block it", async () => {
    const { env, calls } = setup({ blocked: false });
    const res = await worker.fetch(req(`/v1/organizations/${ORG}/deploy/servers`), env as never);
    expect(res.status).toBe(200);
    expect(calls.some((c) => c.url.includes("deploy-core.internal"))).toBe(true);
  });

  it("keeps the setup, sign-out and org list reachable, and never asks for a token's request", async () => {
    for (const path of ["/v1/auth/two-factor", "/v1/auth/logout", "/v1/organizations"]) {
      const { env, calls } = setup({ blocked: true });
      const res = await worker.fetch(req(path, path === "/v1/organizations" ? "GET" : "POST"), env as never);
      expect([path, res.status === 403]).toEqual([path, false]);
      expect(calls.some((c) => c.url.endsWith("/two-factor-gate"))).toBe(false);
    }
    const apiKey = setup({ blocked: true });
    await worker.fetch(req(`/v1/organizations/${ORG}/deploy/servers`, "GET", "sk_live_abc"), apiKey.env as never);
    expect(apiKey.calls.some((c) => c.url.endsWith("/two-factor-gate"))).toBe(false);
    const token = setup({ blocked: true });
    await worker.fetch(req("/api/v1/servers", "GET", "1|abcdef"), token.env as never);
    expect(token.calls.some((c) => c.url.endsWith("/two-factor-gate"))).toBe(false);
  });

  it("refuses (503) when membership-worker cannot answer, rather than letting the request through", async () => {
    const { env, calls } = setup({ gateStatus: 500 });
    const res = await worker.fetch(req(`/v1/organizations/${ORG}/deploy/servers`), env as never);
    expect(res.status).toBe(503);
    expect(calls.some((c) => c.url.includes("deploy-core.internal"))).toBe(false);
  });

  it("leaves a session that does not resolve to the facade, and a non-user actor ungated", async () => {
    const sp = setup({ blocked: true, actorType: "service_principal" });
    await worker.fetch(req(`/v1/organizations/${ORG}/deploy/servers`), sp.env as never);
    expect(sp.calls.some((c) => c.url.endsWith("/two-factor-gate"))).toBe(false);
  });
});

describe("the isolate's copy of a pass (DP-263)", () => {
  const path = `/v1/organizations/${ORG}/deploy/servers`;
  const gateCalls = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/two-factor-gate")).length;

  it("a read may pass on a pass within 30 s; a write always asks; then it ages out", async () => {
    let t = 0;
    const passes = memoryGatePasses(() => t);
    const { env, calls } = setup({ blocked: false });
    expect(await twoFactorGate(req(path), env as never, "r1", path, passes)).toBeNull();
    expect(await twoFactorGate(req(path), env as never, "r2", path, passes)).toBeNull();
    expect(gateCalls(calls)).toBe(1);
    expect(await twoFactorGate(req(path, "POST"), env as never, "r3", path, passes)).toBeNull();
    expect(gateCalls(calls)).toBe(2);
    t = GATE_PASS_TTL_MS;
    await twoFactorGate(req(path), env as never, "r4", path, passes);
    expect(gateCalls(calls)).toBe(3);
  });

  it("never keeps a refusal or a failure, and a write's refusal drops the pass", async () => {
    const passes = memoryGatePasses();
    const blocked = setup({ blocked: true });
    for (let i = 0; i < 2; i++) expect((await twoFactorGate(req(path), blocked.env as never, "r", path, passes))!.status).toBe(403);
    expect(gateCalls(blocked.calls)).toBe(2);
    const down = setup({ gateStatus: 500 });
    for (let i = 0; i < 2; i++) expect((await twoFactorGate(req(path), down.env as never, "r", path, passes))!.status).toBe(503);
    expect(gateCalls(down.calls)).toBe(2);
    // A pass, then the team starts requiring it: a write is refused at once, and the pass is gone for reads too.
    await twoFactorGate(req(path), setup({ blocked: false }).env as never, "r", path, passes);
    const now = setup({ blocked: true });
    expect((await twoFactorGate(req(path, "PATCH"), now.env as never, "r", path, passes))!.status).toBe(403);
    expect((await twoFactorGate(req(path), now.env as never, "r", path, passes))!.status).toBe(403);
  });
});
