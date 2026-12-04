// DP-308: Power cycle — Hetzner's reset of a server created through the Hetzner integration, for a server that accepts
// SSH connections but never answers. The Hetzner API is a fake ProviderNetwork; the route is handleServers() with a
// fake runner and policy; the audit line is withRequestAudit() over the console's table.
import type { Env } from "@deploy-core-worker/env";
import { handleServers, type ServerRunner } from "@deploy-core-worker/handlers/servers";
import { serverShow, type ServerContext } from "@deploy-core-worker/servers/service";
import type { DeployServerRow } from "@saas/db/deploy";
import { POWER_CYCLE_MESSAGES, powerCycleServer, type PowerCycleDeps, type PowerCycleOutcome, type PowerCycleTarget } from "@deploy-core-worker/servers/power-cycle";
import { UI_AUDIT_ROUTES, withRequestAudit } from "@deploy-core-worker/audit/request-audit";
import type { AuditContext } from "@deploy-core-worker/audit/audit-log";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function hetzner(answer: (req: Request) => Response = () => json({ action: { id: 1, command: "reset_server", status: "running" } }, 201)) {
  const requests: Array<{ method: string; url: string; auth: string | null; body: string }> = [];
  const net = {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as string, init);
      requests.push({ method: req.method, url: req.url, auth: req.headers.get("authorization"), body: await req.clone().text() });
      return answer(req);
    }) as typeof fetch,
    sleep: async () => undefined,
  };
  return { net, requests };
}

function deps(target: PowerCycleTarget | null, token: string | null, net: PowerCycleDeps["net"]): PowerCycleDeps & { asked: Array<string | null> } {
  const asked: Array<string | null> = [];
  return { load: async () => target, token: async (id) => (asked.push(id), token), net, asked };
}

const HETZNER_SERVER: PowerCycleTarget = { hetznerServerId: 4242, cloudProviderTokenId: "7", transferred: false };

describe("powerCycleServer() (DP-308)", () => {
  it("asks Hetzner to reset the server, with the server's token, as the Hetzner create and delete code asks", async () => {
    const h = hetzner();
    const d = deps(HETZNER_SERVER, "hz-token", h.net);
    expect(await powerCycleServer(d, "srv1")).toEqual({ ok: true, message: POWER_CYCLE_MESSAGES.started });
    expect(d.asked).toEqual(["7"]);
    expect(h.requests).toEqual([{ method: "POST", url: "https://api.hetzner.cloud/v1/servers/4242/actions/reset", auth: "Bearer hz-token", body: "{}" }]);
  });

  it("refuses a server not made through the Hetzner integration, a transferred one, or one without a token, and asks Hetzner nothing", async () => {
    const h = hetzner();
    expect(await powerCycleServer(deps({ ...HETZNER_SERVER, hetznerServerId: null }, "t", h.net), "s")).toEqual({ ok: false, status: 422, message: POWER_CYCLE_MESSAGES.notHetzner });
    expect(await powerCycleServer(deps({ ...HETZNER_SERVER, transferred: true }, "t", h.net), "s")).toEqual({ ok: false, status: 422, message: POWER_CYCLE_MESSAGES.transferred });
    expect(await powerCycleServer(deps(HETZNER_SERVER, null, h.net), "s")).toEqual({ ok: false, status: 422, message: POWER_CYCLE_MESSAGES.noToken });
    expect(await powerCycleServer(deps(null, "t", h.net), "s")).toBeNull();
    expect(h.requests).toEqual([]);
  });

  it("says what Hetzner refused, without the token, and sends the POST once (a reset is not retried)", async () => {
    const original = console.error;
    const logged: string[] = [];
    console.error = (line: string) => void logged.push(line);
    try {
      const h = hetzner(() => json({ error: { code: "forbidden", message: "insufficient permissions" } }, 403));
      const r = (await powerCycleServer(deps(HETZNER_SERVER, "secret-token", h.net), "s")) as Extract<PowerCycleOutcome, { ok: false }>;
      expect(r.ok).toBe(false);
      expect(r.message).toBe(POWER_CYCLE_MESSAGES.failed("The Hetzner API token does not have permission for this request. Use a token with read and write access."));
      expect(r.message).not.toContain("secret-token");
      const failed = hetzner(() => json({ error: { code: "server_error" } }, 503));
      expect((await powerCycleServer(deps(HETZNER_SERVER, "t", failed.net), "s"))?.ok).toBe(false);
      expect(failed.requests).toHaveLength(1);
      expect(logged.join("\n")).not.toContain("secret-token");
    } finally {
      console.error = original;
    }
  });
});

describe("the server page offers Power cycle (DP-308)", () => {
  it("for a server created through the Hetzner integration that was not transferred away", () => {
    const row = (over: Partial<DeployServerRow>) => ({ uuid: "s", name: "s", ip: "203.0.113.10", user: "root", port: 22, hetzner_server_id: null, server_metadata: null, ...over }) as DeployServerRow;
    expect(serverShow(row({ hetzner_server_id: 4242 })).canPowerCycle).toBe(true);
    expect(serverShow(row({})).canPowerCycle).toBe(false);
    expect(serverShow(row({ hetzner_server_id: 4242, server_metadata: { transfer: { status: "transferred" } } })).canPowerCycle).toBe(false);
  });
});

describe("POST /servers/{uuid}/power-cycle (DP-308)", () => {
  function setup(opts: { write?: boolean; outcome?: PowerCycleOutcome | null } = {}) {
    const asked: string[] = [];
    const cycled: string[] = [];
    const env: Env = {
      ENVIRONMENT: "test",
      PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
      MEMBERSHIP_WORKER: { fetch: async () => json({ data: { memberships: [] } }) } as unknown as Fetcher,
      POLICY_WORKER: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const body = (await new Request(input as string, init).json()) as { action: string };
          asked.push(body.action);
          const allow = body.action === "deploy.resource.write" ? (opts.write ?? true) : true;
          return json({ data: { decision: allow ? "allow" : "deny", allow } });
        },
      } as unknown as Fetcher,
    };
    const runner: ServerRunner = async (_env, _orgId, fn) =>
      fn({ powerCycle: async (uuid: string) => (cycled.push(uuid), opts.outcome === undefined ? { ok: true, message: POWER_CYCLE_MESSAGES.started } : opts.outcome) } as unknown as ServerContext);
    const call = async (method: string, path: string) => {
      const res = await handleServers(env, "req_1", { subjectId: "usr_1", subjectType: "user" }, "00000000-0000-0000-0000-00000000000a", path.split("/"), new Request(`https://x/servers/${path}`, { method }), runner);
      return { status: res.status, body: (await res.json()) as { data?: { message: string }; error?: { message: string } } };
    };
    return { asked, cycled, call };
  }

  it("is guarded by the permission that deletes a server (deploy.resource.write) and answers Hetzner's outcome", async () => {
    const t = setup();
    expect(await t.call("POST", "srv1/power-cycle")).toEqual({ status: 200, body: { data: { message: POWER_CYCLE_MESSAGES.started }, meta: expect.anything() } });
    expect(t.cycled).toEqual(["srv1"]);
    expect(t.asked).toContain("deploy.resource.write");
    const denied = setup({ write: false });
    expect((await denied.call("POST", "srv1/power-cycle")).status).toBe(404);
    expect(denied.cycled).toEqual([]);
    const refused = setup({ outcome: { ok: false, status: 422, message: POWER_CYCLE_MESSAGES.notHetzner } });
    expect(await refused.call("POST", "srv1/power-cycle")).toMatchObject({ status: 422, body: { error: { message: POWER_CYCLE_MESSAGES.notHetzner } } });
    expect((await setup({ outcome: null }).call("POST", "srv1/power-cycle")).status).toBe(404);
    expect((await t.call("GET", "srv1/power-cycle")).status).toBe(405);
  });

  it("writes ui.server.power_cycled after a power cycle that was asked for, and nothing for a refused one", async () => {
    const write = async (status: number) => {
      const lines: Array<{ event: string; context: AuditContext }> = [];
      await withRequestAudit(
        new Request("https://x/servers/srv1/power-cycle", { method: "POST" }),
        { routes: UI_AUDIT_ROUTES, path: "servers/srv1/power-cycle", orgId: "00000000-0000-0000-0000-00000000000a", actor: { subjectId: "usr_1", subjectType: "user" }, requestId: "req_1" },
        async (_a, event, context) => (lines.push({ event, context }), true),
        async () => ({ type: "server", name: "web-1" }),
        async () => json(status < 300 ? { data: { message: "ok" } } : { error: {} }, status),
      );
      return lines;
    };
    expect(await write(200)).toEqual([{ event: "ui.server.power_cycled", context: { server_uuid: "srv1", server_name: "web-1", provider: "hetzner", action: "reset" } }]);
    expect(await write(422)).toEqual([]);
  });
});
