// freeploy-mcp-server MC1: Coolify's /mcp at the edge — its middleware, laravel/mcp's protocol, CoolifyServer's
// registry and coolify_help, ported from coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpEndpointTest.php and
// laravel/mcp@v1.2.0's server. Cases of McpEndpointTest that need a tool MC2 or MC3 ports (list_projects, get_server,
// manage_project, manage_proxy, …) are listed as todo with their milestone.
//
// identity-worker is faked with the statuses its resolve gives; deploy-core-worker answers the instance switch and
// records the audit lines the edge writes.
import { handleMcp, isMcpRoute } from "@api-edge/mcp/index";
import { memoryLimiterStore } from "@api-edge/api-v1/limiters";
import type { Env } from "@api-edge/env";
import { MCP_SERVER_INSTRUCTIONS, RECIPES } from "@saas/contracts/coolify-mcp";

const ORG = "org_" + "0".repeat(31) + "1";
const USER = "usr_" + "0".repeat(31) + "7";

interface Token {
  abilities: string[];
  status?: "ok" | "invalid_token" | "exceeds_access";
  mcpEnabled?: boolean;
  canReadSensitive?: boolean;
}

function fetcher(handler: (req: Request) => Response | Promise<Response>): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

/** deploy-core's answer to a native tool run (POST /v1/internal/mcp/{org}/tools/{tool}). */
type NativeFake = (tool: string, body: { args: Record<string, unknown>; can_read_sensitive: boolean; abilities: string[] }) => unknown;
const ONE_PROJECT: NativeFake = (tool) =>
  tool === "list_projects" ? { ok: true, data: [{ uuid: "p1", name: "Mine", description: null }], pagination: { page: 1, per_page: 50, total: 1, total_pages: 1 } } : { ok: false, error: `no fake for ${tool}` };

/** deploy-core's /api/v1 answer to a REST bridge sub-request (POST|GET /v1/internal/api-v1/{org}/{path}). */
type RestFake = (method: string, path: string, search: string) => { status?: number; body: unknown };

function harness(opts: { instanceEnabled?: boolean; tokens?: Record<string, Token>; env?: Partial<Env>; native?: NativeFake; rest?: RestFake } = {}) {
  const tokens = opts.tokens ?? { read: { abilities: ["read"] } };
  const audit: Array<{ org: string; event: string; context: Record<string, unknown> }> = [];
  const resolveCalls: string[] = [];
  const nativeCalls: Array<{ worker?: string; path: string; headers: Record<string, string | null>; body: unknown }> = [];
  const restCalls: string[] = [];
  const nativeAnswer = async (req: Request, url: URL, worker?: string): Promise<Response | null> => {
    const tool = url.pathname.match(/^\/v1\/internal\/mcp\/(org_[0-9a-f]{32})\/tools\/([a-z_]+)$/);
    if (!tool) return null;
    const b = (await req.json()) as Parameters<NativeFake>[1];
    nativeCalls.push({ ...(worker ? { worker } : {}), path: url.pathname, headers: { actor: req.headers.get("x-actor-subject-id"), type: req.headers.get("x-actor-subject-type") }, body: b });
    const answer = (opts.native ?? ONE_PROJECT)(tool[2]!, b);
    return answer instanceof Response ? answer : Response.json(answer);
  };
  const env = {
    ENVIRONMENT: "test",
    IDENTITY_WORKER: fetcher(async (req) => {
      const url = new URL(req.url);
      const native = await nativeAnswer(req, url, "identity");
      if (native) return native;
      resolveCalls.push(url.search);
      const auth = req.headers.get("authorization") ?? "";
      const t = tokens[auth.replace(/^Bearer /, "")];
      if (!t) return Response.json({ data: { status: "unauthenticated" } });
      if (t.status === "invalid_token") return Response.json({ data: { status: "invalid_token", userId: USER } });
      if (t.status === "exceeds_access") return Response.json({ data: { status: "exceeds_access", userId: USER, tokenNumber: 9, orgId: ORG, abilities: t.abilities } });
      return Response.json({
        data: {
          status: "ok",
          tokenNumber: 5,
          orgId: ORG,
          userId: USER,
          abilities: t.abilities,
          canReadSensitive: t.canReadSensitive ?? false,
          ...(url.searchParams.get("mcp") === "1" ? { mcpEnabled: t.mcpEnabled ?? true } : {}),
        },
      });
    }),
    DEPLOY_CORE_WORKER: fetcher(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/internal/mcp/enabled") return Response.json({ enabled: opts.instanceEnabled ?? true });
      const native = await nativeAnswer(req, url);
      if (native) return native;
      const rest = url.pathname.match(/^\/v1\/internal\/api-v1\/org_[0-9a-f]{32}\/(.+)$/);
      if (rest && opts.rest) {
        restCalls.push(`${req.method} ${rest[1]}${url.search}`);
        const a = opts.rest(req.method, rest[1]!, url.search);
        return Response.json(a.body, { status: a.status ?? 200 });
      }
      const m = url.pathname.match(/^\/v1\/internal\/api-v1-audit\/(.+)$/);
      if (m) {
        const b = (await req.json()) as { event: string; context: Record<string, unknown> };
        audit.push({ org: m[1]!, ...b });
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 599 });
    }),
    ...opts.env,
  } as Env;
  const limiter = memoryLimiterStore();
  const post = (payload: unknown, token?: string, headers: Record<string, string> = {}) => {
    const h = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "127.0.0.1", ...headers });
    if (token) h.set("authorization", `Bearer ${token}`);
    return handleMcp(new Request("https://api.freeploy.io/mcp", { method: "POST", headers: h, body: typeof payload === "string" ? payload : JSON.stringify(payload) }), env, "req_test", { limiter, now: () => 1767225600 });
  };
  return { env, audit, resolveCalls, nativeCalls, restCalls, post };
}

const listTools = (h: ReturnType<typeof harness>, token: string) => h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, token);
const callTool = (h: ReturnType<typeof harness>, token: string, name: string, args: Record<string, unknown> = {}) =>
  h.post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, token);
const body = async (r: Response) => JSON.parse(await r.text()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const toolJson = async (r: Response) => JSON.parse((await body(r)).result.content[0].text) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("McpEndpointTest (coollabsio/coolify@91b7e3e)", () => {
  it("routes exactly /mcp", () => {
    expect(isMcpRoute("/mcp")).toBe(true);
    expect(isMcpRoute("/mcp/")).toBe(false);
    expect(isMcpRoute("/mcp/x")).toBe(false);
  });

  it("MCP endpoint returns 404 when the instance setting is disabled", async () => {
    const h = harness({ instanceEnabled: false });
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(404);
  });

  it("MCP endpoint returns 403 when the token team has MCP disabled", async () => {
    const h = harness({ tokens: { read: { abilities: ["read"], mcpEnabled: false } } });
    const r = await listTools(h, "read");
    expect(r.status).toBe(403);
    expect(await body(r)).toEqual({ message: "MCP server is disabled for this team." });
    expect(h.resolveCalls).toEqual(["?mcp=1"]);
  });

  it("MCP endpoint is enabled for teams by default", async () => {
    const h = harness();
    expect((await listTools(h, "read")).status).toBe(200);
  });

  it("MCP endpoint rejects unauthenticated requests", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(r.status).toBe(401);
    expect(await r.text()).toBe('{"message":"Unauthenticated."}');
    expect(r.headers.get("www-authenticate")).toBe('Bearer realm="mcp", error="invalid_token"');
  });

  it("MCP endpoint works when the REST API is disabled", async () => {
    const h = harness({ env: { API_ENABLED: "false" } });
    expect((await listTools(h, "read")).status).toBe(200);
  });

  it("MCP endpoint rejects a token from an IP outside the allow-list", async () => {
    const h = harness({ env: { API_ALLOWED_IPS: "192.0.2.10" } });
    const r = await listTools(h, "read");
    expect(r.status).toBe(403);
    expect(await body(r)).toMatchObject({ message: "You are not allowed to access the API." });
  });

  it("MCP endpoint accepts a token from an IP inside the allow-list", async () => {
    const h = harness({ env: { API_ENABLED: "false", API_ALLOWED_IPS: "192.0.2.10, 127.0.0.0/8" } });
    expect((await listTools(h, "read")).status).toBe(200);
  });

  it("MCP endpoint checks the allow-list against the client IP behind Cloudflare", async () => {
    const h = harness({ env: { API_ALLOWED_IPS: "160.79.104.0/21" } });
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, "read", { "cf-connecting-ip": "160.79.104.10", "x-forwarded-for": "172.71.194.182" });
    expect(r.status).toBe(200);
  });

  // "ignores a CF-Connecting-IP header that does not come from Cloudflare": on Workers every request comes through
  // Cloudflare, which sets CF-Connecting-IP itself; a client cannot send its own.

  it("MCP endpoint lists tools for an authenticated token (MC1: coolify_help)", async () => {
    const h = harness();
    const r = await listTools(h, "read");
    const names = (await body(r)).result.tools.map((t: { name: string }) => t.name);
    expect(names).toContain("coolify_help");
    expect(names).not.toContain("control");
  });
  it("MCP endpoint lists tools for an authenticated token: the read tools ported so far (MC2)", async () => {
    const h = harness();
    const tools = (await body(await listTools(h, "read"))).result.tools as Array<{ name: string }>;
    const names = tools.map((t) => t.name);
    expect(JSON.stringify(tools)).not.toContain("host_path");
    expect(names).toEqual(expect.arrayContaining(["coolify_help", "list_projects", "get_project", "get_environment", "list_resources", "list_resource_tags", "list_tags"]));
    expect(names).not.toEqual(expect.arrayContaining(["get_resource_status"]));
    expect(names).not.toContain("control");
    // CoolifyServer::TOOLS' order.
    expect(names.indexOf("list_projects")).toBeLessThan(names.indexOf("get_project"));
    expect(names.indexOf("list_resource_tags")).toBeLessThan(names.indexOf("list_tags"));
  });
  it.todo("MCP endpoint lists tools for an authenticated token: the rest of the read tools (MC2)");
  it.todo("MCP tools/list shows write tools only to tokens with the ability (MC3)");
  it.todo("MCP grouped tools only list the actions the token can use: manage_proxy (MC3)");
  it.todo("MCP hidden tools cannot be called: manage_project (MC3)");

  it("MCP tools declare read-only and destructive annotations", async () => {
    const h = harness({ tokens: { root: { abilities: ["root"] } } });
    const tools = (await body(await listTools(h, "root"))).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
    const writePrefixes = ["manage_", "create_", "rollback_", "docker_cleanup", "cloud_provider", "control", "deploy", "cancel_deployment"];
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const isWrite = writePrefixes.some((p) => tool.name.startsWith(p));
      expect(tool.annotations.readOnlyHint).toBe(!isWrite);
      if (isWrite) expect(tool.annotations.destructiveHint).toBe(true);
    }
  });

  it("MCP endpoint accepts the legacy initialize handshake", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } } }, "read");
    expect(r.status).toBe(200);
    expect((await body(r)).result.protocolVersion).toBe("2025-06-18");
  });

  it("MCP initialize negotiates when the client requests an unsupported protocol version", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } } }, "read");
    const b = await body(r);
    expect(r.status).toBe(200);
    expect(b.error).toBeUndefined();
    expect(b.result.protocolVersion).toBe("2025-11-25");
  });

  it("MCP endpoint serves 2026-07-28 protocol requests with MCP headers (MC1: coolify_help)", async () => {
    const h = harness();
    const r = await h.post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "coolify_help", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      },
      "read",
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "coolify_help" },
    );
    expect(r.status).toBe(200);
    expect((await toolJson(r)).data.start_here).toEqual(["get_infrastructure_overview", "search_resources", "list_unhealthy_resources"]);
  });
  it("MCP endpoint serves 2026-07-28 protocol requests with MCP headers: list_projects", async () => {
    const h = harness();
    const r = await h.post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_projects", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
      },
      "read",
      { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "list_projects" },
    );
    expect(r.status).toBe(200);
    expect((await toolJson(r))._pagination.total).toBe(1);
  });

  it("list_projects runs in deploy-core for the token's org and user, and answers respond()'s envelope", async () => {
    const h = harness({ tokens: { read: { abilities: ["read"], canReadSensitive: false } } });
    const b = await body(await callTool(h, "read", "list_projects", { per_page: 2 }));
    expect(b.result.isError).toBe(false);
    expect(JSON.parse(b.result.content[0].text)).toEqual({ data: [{ uuid: "p1", name: "Mine", description: null }], _pagination: { page: 1, per_page: 50, total: 1, total_pages: 1 } });
    expect(h.nativeCalls).toEqual([{ path: `/v1/internal/mcp/${ORG}/tools/list_projects`, headers: { actor: USER, type: "user" }, body: { args: { per_page: 2 }, can_read_sensitive: false, abilities: ["read"] } }]);
    expect(h.audit.map((a) => [a.event, a.context])).toEqual([["mcp.tool.called", { tool: "list_projects", outcome: "success" }]]);
  });

  it("a native tool's _actions keep only the tools this token sees", async () => {
    const h = harness({
      native: () => ({ ok: true, data: { uuid: "p1" }, actions: [{ tool: "get_environment", args: { project_uuid: "p1" } }, { tool: "manage_project", args: { action: "update" } }], context: { resource_uuid: "p1" } }),
    });
    const r = await callTool(h, "read", "get_project", { uuid: "p1" });
    expect(await toolJson(r)).toEqual({ data: { uuid: "p1" }, _actions: [{ tool: "get_environment", args: { project_uuid: "p1" } }] });
    expect(h.audit.map((a) => a.context)).toEqual([{ tool: "get_project", outcome: "success", resource_uuid: "p1" }]);
  });

  it("a native tool's error is the tool's error, audited with its context and reason", async () => {
    const h = harness({ native: () => ({ ok: false, error: "Project [x] not found.", context: { resource_uuid: "x" } }) });
    const r = await callTool(h, "read", "get_project", { uuid: "x" });
    expect((await body(r)).result).toMatchObject({ content: [{ type: "text", text: "Project [x] not found." }], isError: true });
    expect(h.audit.map((a) => a.context)).toEqual([{ tool: "get_project", outcome: "error", resource_uuid: "x", reason: "Project [x] not found." }]);
  });

  it("list_projects is denied without the read ability, before deploy-core is asked", async () => {
    const h = harness({ tokens: { none: { abilities: [] } } });
    const r = await callTool(h, "none", "list_projects");
    expect((await body(r)).result.isError).toBe(true);
    expect((await body(await callTool(h, "none", "list_projects"))).result.content[0].text).toContain("Missing required permissions");
    expect(h.nativeCalls).toEqual([]);
    expect(h.audit[0]!.context).toEqual({ tool: "list_projects", outcome: "denied", reason: "missing_ability", required_ability: "read" });
  });

  it("a native tool whose run fails in deploy-core answers laravel/mcp's generic tool error", async () => {
    const h = harness({ native: () => new Response("boom", { status: 500 }) });
    const r = await callTool(h, "read", "list_tags");
    expect((await body(r)).result).toMatchObject({ content: [{ type: "text", text: "An internal server error occurred." }], isError: true });
  });
  it("get_infrastructure_overview returns counts (deploy-core's answer; its rows: mcp-read-orientation.test.ts)", async () => {
    const overview = {
      coolify_version: "4.7.6",
      servers: [],
      projects: [
        { uuid: "p1", name: "One", counts: { applications: 0, services: 0, databases: 0 } },
        { uuid: "p2", name: "Two", counts: { applications: 0, services: 0, databases: 0 } },
      ],
      counts: { servers: 0, projects: 2, open_deployments: 0 },
      health_hints: { unreachable_servers: 0, applications_not_running: 0, services_not_running: 0, databases_not_running: 0, next: "All good." },
    };
    const h = harness({ native: (tool) => (tool === "get_infrastructure_overview" ? { ok: true, data: overview } : { ok: false, error: "no" }) });
    const b = await toolJson(await callTool(h, "read", "get_infrastructure_overview"));
    expect(Object.keys(b.data)).toEqual(expect.arrayContaining(["coolify_version", "servers", "projects", "counts", "health_hints"]));
    expect(b.data.counts.projects).toBe(2);
    expect(b.data.projects).toHaveLength(2);
    expect(Object.keys(b.data.projects[0].counts)).toEqual(["applications", "services", "databases"]);
    expect(Object.keys(b.data.health_hints)).toEqual(["unreachable_servers", "applications_not_running", "services_not_running", "databases_not_running", "next"]);
  });

  it("get_current_team and list_team_members run in identity-worker, the rest in deploy-core", async () => {
    const h = harness({
      native: (tool) =>
        tool === "get_current_team"
          ? { ok: true, data: { name: "Acme", description: null, personal_team: false, member_count: 1, is_mcp_server_enabled: true } }
          : tool === "list_team_members"
            ? { ok: true, data: [{ name: "Ada", email: "ada@example.com", role: "owner" }], pagination: { page: 1, per_page: 50, total: 1, total_pages: 1 } }
            : { ok: true, data: [] },
    });
    expect((await toolJson(await callTool(h, "read", "get_current_team"))).data.name).toBe("Acme");
    expect((await toolJson(await callTool(h, "read", "list_team_members"))).data.map((m: { email: string }) => m.email)).toContain("ada@example.com");
    await callTool(h, "read", "list_tags");
    expect(h.nativeCalls.map((c) => [c.worker ?? "deploy", c.path.split("/").pop(), c.headers])).toEqual([
      ["identity", "get_current_team", { actor: USER, type: "user" }],
      ["identity", "list_team_members", { actor: USER, type: "user" }],
      ["deploy", "list_tags", { actor: USER, type: "user" }],
    ]);
  });
  it("get_server runs in deploy-core (its scrubbing: mcp-read-servers.test.ts) and keeps the server's _actions", async () => {
    const h = harness({
      native: (tool) =>
        tool === "get_server"
          ? { ok: true, data: { uuid: "s1", name: "localhost", connection_timeout: 42 }, actions: [{ tool: "get_server", args: { uuid: "s1" }, hint: "Full details" }, { tool: "list_destinations", args: { server_uuid: "s1" }, hint: "Docker destinations" }], context: { resource_uuid: "s1" } }
          : { ok: false, error: "no" },
    });
    const b = await toolJson(await callTool(h, "read", "get_server", { uuid: "s1" }));
    expect(b.data.connection_timeout).toBe(42);
    expect(b._actions.map((a: { tool: string }) => a.tool)).toEqual(["get_server", "list_destinations"]);
    expect(h.nativeCalls.map((c) => c.path)).toEqual([`/v1/internal/mcp/${ORG}/tools/get_server`]);
  });

  it("tool calls fail when the token lacks the read ability (MC1: coolify_help)", async () => {
    const h = harness({ tokens: { none: { abilities: [] } } });
    const r = await callTool(h, "none", "coolify_help");
    expect(r.status).toBe(200);
    const b = await body(r);
    expect(b.result.isError).toBe(true);
    expect(b.result.content[0].text).toContain("Missing required permissions");
  });

  it("MCP tools audit successful execution with the actual tool name", async () => {
    const h = harness();
    await callTool(h, "read", "coolify_help");
    expect(h.audit).toEqual([{ org: ORG, event: "mcp.tool.called", context: { tool: "coolify_help", outcome: "success" } }]);
  });

  it("MCP tools audit denied execution after ability checks", async () => {
    const h = harness({ tokens: { none: { abilities: [] } } });
    await callTool(h, "none", "coolify_help");
    expect(h.audit).toEqual([{ org: ORG, event: "mcp.tool.called", context: { tool: "coolify_help", outcome: "denied", reason: "missing_ability", required_ability: "read" } }]);
  });

  it("MCP tools audit execution errors after tool handling (MC1: coolify_help's unknown topic)", async () => {
    const h = harness();
    const r = await callTool(h, "read", "coolify_help", { topic: "nope" });
    expect((await body(r)).result.isError).toBe(true);
    expect(h.audit).toEqual([{ org: ORG, event: "mcp.tool.called", context: { tool: "coolify_help", outcome: "error", reason: `Unknown topic. Use: ${Object.keys(RECIPES).join(", ")}.` } }]);
  });

  it("MCP rejects token when user no longer belongs to token team", async () => {
    const h = harness({ tokens: { gone: { abilities: ["read"], status: "invalid_token" } } });
    const r = await callTool(h, "gone", "coolify_help");
    expect(r.status).toBe(401);
    expect(await r.text()).toBe('{"message":"Invalid token."}');
    expect(r.headers.get("www-authenticate")).toBe('Bearer realm="mcp", error="invalid_token"');
  });
});

describe("laravel/mcp v1.2.0's HTTP transport, as CoolifyServer serves it", () => {
  it("answers GET and DELETE 405 with Allow: POST, and other methods Laravel's 405", async () => {
    const h = harness();
    for (const method of ["GET", "DELETE"]) {
      const r = await handleMcp(new Request("https://api.freeploy.io/mcp", { method }), h.env, "req");
      expect(r.status).toBe(405);
      expect(r.headers.get("allow")).toBe("POST");
    }
    const put = await handleMcp(new Request("https://api.freeploy.io/mcp", { method: "PUT", body: "{}" }), h.env, "req");
    expect(put.status).toBe(405);
    expect(await put.text()).toBe('{"message":"The PUT method is not supported for route mcp. Supported methods: GET, HEAD, POST, DELETE."}');
  });

  it("refuses a browser Origin that is not the instance's own (ValidateOrigin)", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "ping" }, "read", { origin: "https://evil.example" });
    expect(r.status).toBe(403);
    expect(await body(r)).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Forbidden: The request origin is not allowed." } });
    expect((await h.post({ jsonrpc: "2.0", id: 1, method: "ping" }, "read", { origin: "http://localhost:6274" })).status).toBe(200);
  });

  it("answers a notification 202 with no body", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", method: "notifications/initialized" }, "read");
    expect(r.status).toBe(202);
    expect(await r.text()).toBe("");
  });

  it("maps errors to statuses: parse error 400, unknown method 404, invalid request 400", async () => {
    const h = harness();
    const parse = await h.post("{nope", "read");
    expect(parse.status).toBe(400);
    expect(await parse.text()).toBe('{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error: Invalid JSON was received by the server."}}');
    const unknown = await h.post({ jsonrpc: "2.0", id: 3, method: "nope/x" }, "read");
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe('{"jsonrpc":"2.0","id":3,"error":{"code":-32601,"message":"The method [nope\\/x] was not found."}}');
    const list = await h.post([1], "read");
    expect(list.status).toBe(400);
    expect((await body(list)).error.message).toBe("Invalid Request: The request must be a JSON object.");
    const badId = await h.post({ jsonrpc: "2.0", id: 1.5, method: "ping" }, "read");
    expect(await body(badId)).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Invalid Request: The [id] member must be a string, number." } });
    const version = await h.post({ jsonrpc: "1.0", id: 1, method: "ping" }, "read");
    expect((await body(version)).error.message).toBe("Invalid Request: The [jsonrpc] member must be exactly [2.0].");
    const completion = await h.post({ jsonrpc: "2.0", id: 1, method: "completion/complete", params: {} }, "read");
    expect(completion.status).toBe(404);
  });

  it("wraps a result: resultType, cache hints on cacheable methods, the server's info in _meta, slashes escaped", async () => {
    const h = harness();
    const ping = await h.post({ jsonrpc: "2.0", id: "a", method: "ping" }, "read");
    expect(await ping.text()).toBe('{"jsonrpc":"2.0","id":"a","result":{"resultType":"complete","_meta":{"io.modelcontextprotocol\\/serverInfo":{"name":"Coolify","version":"0.3.0"}}}}');
    const tools = await body(await listTools(h, "read"));
    expect(Object.keys(tools.result)).toEqual(["resultType", "ttlMs", "cacheScope", "tools", "_meta"]);
    expect(tools.result.ttlMs).toBe(0);
    expect(tools.result.cacheScope).toBe("private");
  });

  it("answers initialize with Coolify's server info, capabilities and instructions", async () => {
    const h = harness();
    const b = await body(await h.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } }, "read"));
    expect(b.result.serverInfo).toEqual({ name: "Coolify", version: "0.3.0" });
    expect(b.result.capabilities).toEqual({ tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } });
    expect(b.result.instructions).toBe(MCP_SERVER_INSTRUCTIONS);
  });

  it("checks a 2026-07-28 request's headers against its body (ValidateMcpHeaders)", async () => {
    const h = harness();
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
    const missing = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: meta } }, "read");
    expect(missing.status).toBe(400);
    expect(await body(missing)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32020, message: "Header mismatch: The [MCP-Protocol-Version] header is required." } });
    const wrongName = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "coolify_help", _meta: meta } }, "read", {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "other",
    });
    expect((await body(wrongName)).error.message).toBe("Header mismatch: The [Mcp-Name] header value [other] does not match the request body value [coolify_help].");
    const base64Name = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "coolify_help", _meta: meta } }, "read", {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": `=?base64?${btoa("coolify_help")}?=`,
    });
    expect(base64Name.status).toBe(200);
  });

  it("refuses an initialize-era request whose header names a version initialize does not negotiate", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "read", { "MCP-Protocol-Version": "2024-11-05" });
    expect(r.status).toBe(400);
    expect(await body(r)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25", "2025-06-18", "2025-03-26"], requested: "2024-11-05" } } });
  });

  it("refuses a 2026-07-28 _meta naming a version the server does not serve", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "ping", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2025-06-18", "io.modelcontextprotocol/clientCapabilities": {} } } }, "read", {
      "MCP-Protocol-Version": "2025-06-18",
      "Mcp-Method": "ping",
    });
    expect(await body(r)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2026-07-28"], requested: "2025-06-18" } } });
  });

  it("answers a token with more access than its user a JSON-RPC error with 200", async () => {
    const h = harness({ tokens: { over: { abilities: ["write"], status: "exceeds_access" } } });
    const r = await callTool(h, "over", "coolify_help");
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32003, message: "This API token has more access than you have in this team. Revoke it and create a new token." } });
    expect(h.audit.map((a) => a.event)).toEqual(["api.auth.token_exceeds_access"]);
  });

  it("answers an unknown tool -32602 'Tool [x] not found.'", async () => {
    const h = harness();
    const r = await callTool(h, "read", "manage_project", { action: "delete" });
    expect(r.status).toBe(400);
    expect((await body(r)).error).toEqual({ code: -32602, message: "Tool [manage_project] not found." });
  });

  it("refuses tool arguments that are not an object", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "coolify_help", arguments: [1] } }, "read");
    expect((await body(r)).error).toEqual({ code: -32602, message: "Invalid params: The [arguments] member must be an object." });
  });

  it("validates tools/list's cursor and per_page, and pages with a base64 cursor", async () => {
    const h = harness();
    const bad = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { per_page: "2", cursor: 5 } }, "read");
    expect((await body(bad)).error.message).toBe("The cursor field must be a string. The per page field must be an integer.");
    const zero = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { per_page: 0 } }, "read");
    expect((await body(zero)).error.message).toBe("The per page field must be at least 1.");
    const past = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: btoa(JSON.stringify({ offset: 50 })) } }, "read");
    expect((await body(past)).result.tools).toEqual([]);
  });

  it("streams subscriptions/listen as server-sent events", async () => {
    const h = harness();
    const r = await h.post({ jsonrpc: "2.0", id: 7, method: "subscriptions/listen" }, "read");
    expect(r.headers.get("content-type")).toBe("text/event-stream");
    const events = (await r.text()).split("\n\n").filter(Boolean);
    expect(events).toHaveLength(2);
    expect(events[0]).toBe('data: {"jsonrpc":"2.0","method":"notifications\\/subscriptions\\/acknowledged","params":{"_meta":{"io.modelcontextprotocol\\/subscriptionId":7},"notifications":{}}}');
  });

  it("lists no prompts yet (MC2 ports them)", async () => {
    const h = harness();
    expect((await body(await h.post({ jsonrpc: "2.0", id: 1, method: "prompts/list" }, "read"))).result.prompts).toEqual([]);
    expect((await body(await h.post({ jsonrpc: "2.0", id: 1, method: "resources/list" }, "read"))).result.resources.map((r: { uri: string }) => r.uri)).toEqual(["coolify://overview"]);
    const get = await h.post({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "x" } }, "read");
    expect((await body(get)).error).toEqual({ code: -32602, message: "Prompt [x] not found." });
  });
});

describe("coolify_help (CoolifyHelp.php)", () => {
  it("is listed exactly as laravel/mcp's Tool::toArray() serializes it", async () => {
    const h = harness();
    const tools = (await body(await listTools(h, "read"))).result.tools;
    const help = tools.find((t: { name: string }) => t.name === "coolify_help");
    expect(JSON.stringify(help)).toBe(
      JSON.stringify({
        name: "coolify_help",
        title: "Coolify Help",
        description: "Start here. Lists the Coolify MCP tools this token can use and step-by-step recipes for multi-step tasks. Optional: topic (recipe name) or search (filter tools).",
        inputSchema: {
          properties: {
            topic: { description: "Optional recipe: step-by-step guide for a multi-step task.", enum: Object.keys(RECIPES), type: "string" },
            search: { description: "Optional: only list tools whose name or summary contains this text.", type: "string" },
          },
          type: "object",
        },
        annotations: { title: "Coolify Help", readOnlyHint: true },
      }),
    );
  });

  it("lists the visible tools, recipes and the workflow", async () => {
    const h = harness();
    const data = (await toolJson(await callTool(h, "read", "coolify_help"))).data;
    expect(data.read_tools).toEqual({
      coolify_help: "Start here.",
      get_infrastructure_overview:
        "High-level overview of the authenticated team: Coolify version, servers, projects with resource counts, open deployments, and SQL-based heal...",
      search_resources: "Fuzzy search across team-owned applications, services, databases, servers, and projects by name, UUID, or domain.",
      list_unhealthy_resources: "List team resources that look unhealthy or down.",
      get_current_team: "Get the team associated with the authenticated API token.",
      list_team_members: "List members of the team associated with the authenticated API token.",
      list_servers: "List servers visible to the authenticated team token.",
      get_server: "Get full details for a single server by UUID.",
      get_server_domains: "List domains hosted on a server owned by the authenticated team.",
      get_server_resources: "List resources defined on a server owned by the authenticated team.",
      list_destinations: "List Docker destinations for the authenticated team.",
      get_destination: "Get a Docker destination by UUID for the authenticated team.",
      get_server_metrics: "Get current and recent Sentinel metrics (CPU %, memory bytes, root disk %, load, network bytes/s) for one server of the authenticated team.",
      list_projects: "List projects owned by the authenticated team.",
      get_project: "Get a project by UUID for the authenticated team, including environments and resource counts.",
      get_environment: "Get an environment by name or UUID within a team-owned project, with capped resource summaries and counts.",
      list_resources: "List all resources (applications, services, databases) owned by the authenticated team.",
      list_applications: "List applications owned by the authenticated team.",
      get_application: "Get full details for a single application by UUID.",
      list_application_previews: "List pull-request preview deployments for an application owned by the authenticated team.",
      list_resource_tags: "List tags attached to an application, database, or service owned by the authenticated team.",
      list_tags: "List tags owned by the authenticated team.",
      get_application_preview: "Get a pull request preview deployment of an application of the authenticated team, or its container logs.",
      list_rollback_images: "List the Docker images on the server that an application of the authenticated team can be rolled back to.",
    });
    expect(data.change_tools).toEqual([]);
    expect(Object.keys(data.recipes)).toEqual(Object.keys(RECIPES));
    expect(data.workflow).toHaveLength(5);
  });

  it("answers a recipe with each step's availability", async () => {
    const h = harness();
    const data = (await toolJson(await callTool(h, "read", "coolify_help", { topic: "debug_failed_deploy" }))).data;
    expect(data.topic).toBe("debug_failed_deploy");
    expect(data.steps[0]).toEqual({ tool: "list_deployments", note: "application_uuid=... for the history.", available: false });
    expect(data.notes).toEqual(["Steps with available=false need more token abilities.", "Ask the user before every action that needs confirm=true."]);
  });

  it("filters by search, and refuses an empty search", async () => {
    const h = harness();
    const none = (await toolJson(await callTool(h, "read", "coolify_help", { search: "zzz" }))).data;
    expect(none.read_tools).toEqual([]);
    const empty = await body(await callTool(h, "read", "coolify_help", { search: "  " }));
    expect(empty.result).toMatchObject({ isError: true, content: [{ type: "text", text: "search must be a non-empty string when provided." }] });
  });
});

describe("RestActionTool: get_application_preview and list_rollback_images (McpApplicationToolsTest)", () => {
  const PREVIEW: RestFake = (_m, path) =>
    path === "applications/app-mine/previews/12"
      ? { body: { uuid: "pre1", pull_request_id: 12, fqdn: "https://pr12.example.com" } }
      : path === "applications/app-mine/rollback-images"
        ? { body: { current_tag: "abc", images: [{ tag: "abc", created_at: "2026-05-01" }] } }
        : { status: 404, body: { message: "Application not found." } };
  const tokens = { read: { abilities: ["read"] }, sensitive: { abilities: ["read", "read:sensitive"], canReadSensitive: true } };

  it("get_application_preview returns a preview of the token team only", async () => {
    const h = harness({ tokens, rest: PREVIEW });
    const mine = await body(await callTool(h, "read", "get_application_preview", { action: "get", uuid: "app-mine", pull_request_id: "12" }));
    expect(mine.result.isError).toBeFalsy();
    expect(JSON.parse(mine.result.content[0].text)).toEqual({ data: { uuid: "pre1", pull_request_id: 12, fqdn: "https://pr12.example.com" } });
    const theirs = await body(await callTool(h, "read", "get_application_preview", { action: "get", uuid: "app-theirs", pull_request_id: "12" }));
    expect(theirs.result).toMatchObject({ isError: true, content: [{ type: "text", text: "Application not found." }] });
    expect(h.restCalls).toEqual(["GET applications/app-mine/previews/12", "GET applications/app-theirs/previews/12"]);
  });

  it("get_application_preview logs need read:sensitive", async () => {
    const h = harness({ tokens, rest: PREVIEW });
    const readOnly = await body(await callTool(h, "read", "get_application_preview", { action: "logs", uuid: "app-mine", pull_request_id: "12" }));
    expect(readOnly.result.isError).toBe(true);
    expect(readOnly.result.content[0].text).toContain("read:sensitive");
    expect(h.restCalls).toEqual([]);
    const foreign = await body(await callTool(h, "sensitive", "get_application_preview", { action: "logs", uuid: "app-theirs", pull_request_id: "12" }));
    expect(foreign.result.isError).toBe(true);
    expect(foreign.result.content[0].text).toContain("not found");
    expect(h.restCalls).toEqual(["GET applications/app-theirs/previews/12/logs"]);
  });

  it("list_rollback_images lists images for the token team only", async () => {
    const h = harness({ tokens, rest: PREVIEW });
    const mine = await body(await callTool(h, "read", "list_rollback_images", { action: "list", uuid: "app-mine" }));
    expect(mine.result.isError).toBeFalsy();
    expect(mine.result.content[0].text).toContain("images");
    const theirs = await body(await callTool(h, "read", "list_rollback_images", { action: "list", uuid: "app-theirs" }));
    expect(theirs.result.isError).toBe(true);
    expect(theirs.result.content[0].text).toContain("not found");
  });

  it("validates the action, data and path parameters before calling the REST API", async () => {
    const h = harness({ tokens, rest: PREVIEW });
    const text = async (args: Record<string, unknown>, token = "read") => (await body(await callTool(h, token, "get_application_preview", args))).result.content[0].text as string;
    expect(await text({ action: "nope", uuid: "app-mine", pull_request_id: 12 })).toBe("action must be one of: get.");
    expect(await text({ action: "nope", uuid: "app-mine", pull_request_id: 12 }, "sensitive")).toBe("action must be one of: get, logs.");
    expect(await text({ action: "get", uuid: "app-mine", pull_request_id: 12, data: "x" })).toBe("data must be a JSON object.");
    expect(await text({ action: "get", uuid: ["x"], pull_request_id: 12 })).toBe("uuid must be a string.");
    expect(await text({ action: "get", uuid: "../x", pull_request_id: 12 })).toBe("uuid is missing or has invalid characters.");
    expect(await text({ action: "get", pull_request_id: 12 })).toBe("uuid is missing or has invalid characters.");
    expect(h.restCalls).toEqual([]);
  });

  it("answers a REST error with its validation errors", async () => {
    const h = harness({ tokens, rest: () => ({ status: 422, body: { message: "Validation failed.", errors: { lines: ["The lines field must be an integer."] } } }) });
    const r = await body(await callTool(h, "sensitive", "get_application_preview", { action: "logs", uuid: "app-mine", pull_request_id: 12, data: { lines: "x/y" } }));
    expect(r.result).toMatchObject({ isError: true, content: [{ type: "text", text: 'Validation failed. {"lines":["The lines field must be an integer."]}' }] });
    expect(h.restCalls).toEqual(["GET applications/app-mine/previews/12/logs?lines=x%2Fy"]);
  });
});

describe("CoolifyServer's resources (McpReadToolsTest, coollabsio/coolify@91b7e3e)", () => {
  const rpc = (h: ReturnType<typeof harness>, token: string, method: string, params: Record<string, unknown>) => h.post({ jsonrpc: "2.0", id: 1, method, params }, token);
  const OVERVIEW = { coolify_version: "4.7.6", servers: [], projects: [{ uuid: "p1", name: "Prod/€", counts: { applications: 1, services: 1, databases: 1 } }], counts: { servers: 0, projects: 1 } };

  it("MCP resources list includes overview", async () => {
    const b = await body(await rpc(harness(), "read", "resources/list", {}));
    expect(b.result.resources).toEqual([
      { name: "coolify-overview", title: "Infrastructure Overview Resource", description: "Team infrastructure overview JSON for the authenticated Coolify token.", mimeType: "application/json", uri: "coolify://overview" },
    ]);
  });

  it("MCP overview resource returns batched project resource counts, pretty-printed as PHP does", async () => {
    const h = harness({ native: (tool) => (tool === "overview_resource" ? { ok: true, data: OVERVIEW } : { ok: false, error: "no" }) });
    const b = await body(await rpc(h, "read", "resources/read", { uri: "coolify://overview" }));
    expect(b.result.contents).toHaveLength(1);
    const c = b.result.contents[0];
    expect(Object.keys(c)).toEqual(["text", "uri", "mimeType"]);
    expect(c).toMatchObject({ uri: "coolify://overview", mimeType: "application/json" });
    expect(JSON.parse(c.text)).toEqual(OVERVIEW);
    // json_encode(JSON_PRETTY_PRINT): four-space indent, escaped slashes and non-ASCII, [] for an empty list.
    expect(c.text).toContain('\n    "coolify_version": "4.7.6",');
    expect(c.text).toContain('"name": "Prod\\/\\u20ac"');
    expect(c.text).toContain('"servers": [],');
    expect(h.nativeCalls.map((n) => n.path)).toEqual([`/v1/internal/mcp/${ORG}/tools/overview_resource`]);
    // A resource writes no success audit line.
    expect(h.audit).toEqual([]);
  });

  it("the overview resource without the read ability is a JSON-RPC internal error, audited as denied", async () => {
    const h = harness({ tokens: { none: { abilities: [] } } });
    const b = await body(await rpc(h, "none", "resources/read", { uri: "coolify://overview" }));
    expect(b.error).toEqual({ code: -32603, message: "Missing required permissions: read" });
    expect(h.nativeCalls).toEqual([]);
    expect(h.audit.map((a) => a.context)).toEqual([{ tool: "coolify-overview", outcome: "denied", reason: "missing_ability", required_ability: "read" }]);
  });

  it("an unknown resource is invalid params", async () => {
    const b = await body(await rpc(harness(), "read", "resources/read", { uri: "coolify://nope" }));
    expect(b.error).toEqual({ code: -32602, message: "Resource [coolify://nope] not found." });
  });
});
