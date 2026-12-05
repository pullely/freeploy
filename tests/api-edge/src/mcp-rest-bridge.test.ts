// freeploy-mcp-server MC1: CallsRestApi (the REST bridge) and BuildsResponse, ported from
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/CallsRestApiTest.php and tests/Unit/Mcp/BuildsResponseActionsTest.php,
// with the bridge's own rules (blocked routes, path segments, ApiAllowed, the mcp.* audit lines, the marker header).
import { BLOCKED_REST_PATHS, RestBridgeError, callRestApi, httpBuildQuery, isSafePathSegment } from "@api-edge/mcp/rest-bridge";
import { memoryLimiterStore } from "@api-edge/api-v1/limiters";
import { handleApiV1, type ResolvedOk } from "@api-edge/api-v1/index";
import type { Env } from "@api-edge/env";
import { actionsForApplication, actionsForDatabase, actionsForService, phpJson, phpObject, respond, scrubSensitive, type McpAction } from "@saas/contracts/coolify-mcp";

const ORG = "org_" + "0".repeat(31) + "1";
const TOKEN: ResolvedOk = { status: "ok", tokenNumber: 5, orgId: ORG, userId: "usr_" + "0".repeat(31) + "7", abilities: ["root"], canReadSensitive: true };

function fetcher(handler: (req: Request) => Response | Promise<Response>): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

function bridge(answer: unknown, opts: { token?: Partial<ResolvedOk>; env?: Partial<Env>; status?: number } = {}) {
  const forwarded: Request[] = [];
  const audit: Array<{ event: string }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_CORE_WORKER: fetcher(async (req) => {
      if (new URL(req.url).pathname.startsWith("/v1/internal/api-v1-audit/")) {
        audit.push((await req.json()) as { event: string });
        return new Response(null, { status: 204 });
      }
      forwarded.push(req);
      return new Response(JSON.stringify(answer), { status: opts.status ?? 200, headers: { "content-type": "application/json" } });
    }),
    ...opts.env,
  } as Env;
  const ctx = {
    request: new Request("https://api.freeploy.io/mcp", { method: "POST", headers: { "cf-connecting-ip": "203.0.113.9" } }),
    env,
    requestId: "req_test",
    token: { ...TOKEN, ...opts.token } as ResolvedOk,
    deps: { limiter: memoryLimiterStore(), now: () => 1767225600 },
  };
  return { ctx, forwarded, audit };
}

describe("CallsRestApiTest (coollabsio/coolify@91b7e3e)", () => {
  const KEYS = [
    "internal_db_url", "external_db_url", "password",
    "postgres_password", "dragonfly_password", "keydb_password",
    "redis_password", "mongo_initdb_root_password",
    "mariadb_password", "mariadb_root_password",
    "mysql_password", "mysql_root_password", "clickhouse_admin_password",
  ];
  it.each(KEYS)("REST bridge removes nested database credentials even with sensitive read access: %s", async (key) => {
    const b = bridge({ data: [{ uuid: "database-uuid", [key]: "credential" }, { uuid: "another-uuid", [key]: ["credential"] }] });
    expect(await callRestApi(b.ctx, "GET", "databases")).toEqual({ status: 200, body: { data: [{ uuid: "database-uuid" }, { uuid: "another-uuid" }] } });
  });
});

describe("the REST bridge (CallsRestApi::callRestApi)", () => {
  it("runs the route through /api/v1's pipeline and marks the worker's request", async () => {
    const b = bridge([{ uuid: "a" }]);
    await callRestApi(b.ctx, "GET", "databases", {}, { tag: "x", force: true });
    expect(b.forwarded).toHaveLength(1);
    const req = b.forwarded[0]!;
    expect(new URL(req.url).pathname).toBe(`/v1/internal/api-v1/${ORG}/databases`);
    expect(new URL(req.url).search).toBe("?tag=x&force=1");
    expect(req.headers.get("x-mcp-rest-bridge")).toBe("1");
    expect(req.headers.get("x-api-v1-abilities")).toBe("root");
  });

  it("keeps the record id but scrubs foreign ids and secrets for a token that cannot read sensitive data", async () => {
    const b = bridge({ id: 4, uuid: "u", server_id: 2, value: "secret", name: "n" }, { token: { canReadSensitive: false } });
    expect((await callRestApi(b.ctx, "GET", "databases")).body).toEqual({ id: 4, uuid: "u", name: "n" });
  });

  it("is not stopped by API_ENABLED=false (ApiAllowed's mcp_rest_bridge), but still by the IP allow-list", async () => {
    const off = bridge([], { env: { API_ENABLED: "false" } });
    expect((await callRestApi(off.ctx, "GET", "databases")).status).toBe(200);
    const ip = bridge([], { env: { API_ALLOWED_IPS: "192.0.2.10" } });
    expect(await callRestApi(ip.ctx, "GET", "databases")).toEqual({ status: 403, body: { success: false, message: "You are not allowed to access the API." } });
  });

  it("checks the route's ability and writes the denial as an mcp.* line", async () => {
    const b = bridge([], { token: { abilities: ["read"] } });
    const r = await callRestApi(b.ctx, "DELETE", "databases/{uuid}", { uuid: "abc" });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ message: "Missing required permissions: delete" });
    expect(b.audit.map((a) => a.event)).toEqual(["mcp.auth.ability_denied"]);
    expect(b.forwarded).toHaveLength(0);
  });

  it("refuses the blocked routes and unsafe path segments", async () => {
    const b = bridge({});
    for (const blocked of BLOCKED_REST_PATHS) {
      await expect(callRestApi(b.ctx, "POST", blocked.replace(/^api\/v1\//, "") + (blocked.endsWith("/") ? "x" : ""))).rejects.toThrow("This API route is not available through MCP.");
    }
    await expect(callRestApi(b.ctx, "GET", "applications/{uuid}", { uuid: "../teams" })).rejects.toThrow(RestBridgeError);
    await expect(callRestApi(b.ctx, "GET", "applications/{uuid}", {})).rejects.toThrow("uuid is missing or has invalid characters.");
    expect(isSafePathSegment(3)).toBe(true);
    expect(isSafePathSegment(-1)).toBe(false);
    expect(isSafePathSegment("a.b:c-d_e")).toBe(true);
    expect(isSafePathSegment("a..b")).toBe(false);
  });

  it("never passes a client-sent x-mcp-rest-bridge header on a plain /api/v1 request", async () => {
    const b = bridge([]);
    const env = { ...b.ctx.env, IDENTITY_WORKER: fetcher(() => Response.json({ data: TOKEN })) } as Env;
    const req = new Request("https://api.freeploy.io/api/v1/databases", { headers: { authorization: "Bearer 5|x", "x-mcp-rest-bridge": "1", "cf-connecting-ip": "203.0.113.9" } });
    expect((await handleApiV1(req, env, "req_test", b.ctx.deps)).status).toBe(200);
    expect(b.forwarded).toHaveLength(1);
    expect(b.forwarded[0]!.headers.get("x-mcp-rest-bridge")).toBeNull();
  });

  it("refuses a body over 1 MiB", async () => {
    const b = bridge({});
    await expect(callRestApi(b.ctx, "POST", "projects", {}, { name: "x".repeat(1_048_576) })).rejects.toThrow("Request data is too large.");
  });

  it("encodes a query as http_build_query does", () => {
    expect(httpBuildQuery({ a: [1, 2], b: { c: "d e" }, f: false, g: null })).toBe("a%5B0%5D=1&a%5B1%5D=2&b%5Bc%5D=d+e&f=0");
  });
});

/** BuildsResponseActionsTest */
const controlAction = (actions: McpAction[]) => (actions.find((a) => a.tool === "control")?.args?.action as string | undefined) ?? null;
const tools = (actions: McpAction[]) => actions.map((a) => a.tool);
const actionArgs = (actions: McpAction[]) => actions.map((a) => a.args?.action).filter(Boolean);

describe("BuildsResponseActionsTest (coollabsio/coolify@91b7e3e)", () => {
  it("healthy running application suggests logs restart and stop", () => {
    const a = actionsForApplication("app-uuid", "running:healthy");
    expect(tools(a)).toContain("get_logs");
    expect(actionArgs(a)).toEqual(expect.arrayContaining(["restart", "stop"]));
    expect(tools(a)).not.toContain("deploy");
  });
  it("unhealthy running application suggests logs and restart not start", () => {
    const a = actionsForApplication("app-uuid", "running:unhealthy");
    expect(tools(a)).toContain("get_logs");
    expect(controlAction(a)).toBe("restart");
    expect(actionArgs(a)).not.toContain("start");
    expect(tools(a)).not.toContain("deploy");
  });
  it("stopped application suggests deploy and start not restart", () => {
    const a = actionsForApplication("app-uuid", "exited");
    expect(tools(a)).toContain("deploy");
    expect(controlAction(a)).toBe("start");
    expect(tools(a)).not.toContain("get_logs");
  });
  it("healthy running database suggests logs and restart", () => {
    const a = actionsForDatabase("db-uuid", "running:healthy");
    expect(tools(a)).toContain("get_logs");
    expect(controlAction(a)).toBe("restart");
  });
  it("unhealthy running database suggests logs and restart not start", () => {
    const a = actionsForDatabase("db-uuid", "running:unhealthy");
    expect(tools(a)).toContain("get_logs");
    expect(controlAction(a)).toBe("restart");
    expect(actionArgs(a)).not.toContain("start");
  });
  it("stopped database suggests start not restart", () => {
    const a = actionsForDatabase("db-uuid", "exited");
    expect(controlAction(a)).toBe("start");
    expect(tools(a)).not.toContain("get_logs");
  });
  it("healthy running service suggests logs and restart", () => {
    const a = actionsForService("svc-uuid", "running:healthy");
    expect(tools(a)).toContain("get_logs");
    expect(controlAction(a)).toBe("restart");
  });
  it("unhealthy running service suggests logs and restart not start", () => {
    const a = actionsForService("svc-uuid", "running:unhealthy");
    expect(tools(a)).toContain("get_logs");
    expect(controlAction(a)).toBe("restart");
    expect(actionArgs(a)).not.toContain("start");
  });
  it("stopped service suggests start not restart", () => {
    const a = actionsForService("svc-uuid", "exited:unhealthy");
    expect(controlAction(a)).toBe("start");
    expect(tools(a)).not.toContain("get_logs");
  });
});

describe("BuildsResponse::respond() and scrubSensitive()", () => {
  it("answers { data, _actions?, _pagination? }, dropping suggestions for tools the token cannot see", () => {
    const r = respond({ a: 1 }, [{ tool: "get_application", args: { uuid: "u" } }, { tool: "deploy" }], null, new Set(["deploy"]));
    expect(r).toEqual({ text: '{"data":{"a":1},"_actions":[{"tool":"deploy"}]}', isError: false });
    expect(respond([], []).text).toBe('{"data":[]}');
  });
  it("encodes an empty PHP array as [] and an empty PHP object as {}", () => {
    expect(phpJson({ a: {}, b: phpObject({}), c: "x/y" })).toBe('{"a":[],"b":{},"c":"x/y"}');
  });
  it("scrubs sensitive keys at any depth, keeping the public ones asked for", () => {
    expect(scrubSensitive({ id: 1, uuid: "u", nested: [{ team_id: 2, private_key: "k", name: "n" }] }, ["id"])).toEqual({ id: 1, uuid: "u", nested: [{ name: "n" }] });
  });
});
