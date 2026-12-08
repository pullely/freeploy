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
import { CONFIG_WRITE_TOOLS, INFRASTRUCTURE_WRITE_TOOLS, MCP_SERVER_INSTRUCTIONS, MCP_TOOLS, NATIVE_READ_TOOLS, RECIPES, RESOURCE_WRITE_TOOLS, REST_READ_TOOLS } from "@saas/contracts/coolify-mcp";

/** The grouped write tools a read token is shown, in CoolifyServer::TOOLS' order: those with an action of the read ability. */
const READ_USABLE_WRITE_TOOLS = [...RESOURCE_WRITE_TOOLS, ...CONFIG_WRITE_TOOLS, ...INFRASTRUCTURE_WRITE_TOOLS]
  .filter((d) => d.kind === "rest_action" && Object.values(d.rest!.actions).some((a) => a.ability === "read"))
  .map((d) => d.name)
  .sort((x, y) => MCP_TOOLS.indexOf(x) - MCP_TOOLS.indexOf(y));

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

function harness(opts: { instanceEnabled?: boolean; githubAppExists?: boolean; tokens?: Record<string, Token>; env?: Partial<Env>; native?: NativeFake; rest?: RestFake } = {}) {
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
      if (url.pathname === "/v1/internal/mcp/enabled") return Response.json({ enabled: opts.instanceEnabled ?? true, github_app_exists: opts.githubAppExists ?? false });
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
    // GET /audit-events is the events worker's (DP-107); the REST fake answers it as it does deploy-core's routes.
    EVENTS_WORKER: fetcher(async (req) => {
      const url = new URL(req.url);
      const rest = url.pathname.match(/^\/v1\/internal\/api-v1\/org_[0-9a-f]{32}\/(.+)$/);
      if (!rest || !opts.rest) return new Response("unexpected", { status: 599 });
      restCalls.push(`${req.method} ${rest[1]}${url.search}`);
      const a = opts.rest(req.method, rest[1]!, url.search);
      return Response.json(a.body, { status: a.status ?? 200 });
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

/** AddWwwAuthenticateHeader, with freeploy-mcp-oauth's protected-resource metadata. */
const WWW_AUTHENTICATE = 'Bearer realm="mcp", error="invalid_token", resource_metadata="https://api.freeploy.io/.well-known/oauth-protected-resource/mcp"';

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
    expect(r.headers.get("www-authenticate")).toBe(WWW_AUTHENTICATE);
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
  it("tools/list includes new read tools and lifecycle tools (McpReadToolsTest): every read tool, in CoolifyServer::TOOLS' order", async () => {
    const names = ((await body(await listTools(harness(), "read"))).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "get_project", "get_environment", "list_resources", "list_deployments", "get_deployment", "list_env_keys", "list_storages", "list_destinations", "get_destination",
        "get_server_domains", "get_server_resources", "list_tags", "list_github_apps", "get_current_team", "list_team_members", "list_database_backups",
        "list_service_applications", "list_service_databases", "search_resources", "list_unhealthy_resources", "list_application_previews", "list_shared_env_keys", "coolify_help",
      ]),
    );
    for (const hidden of ["control", "deploy", "cancel_deployment", "get_logs"]) expect(names).not.toContain(hidden);
    // A read token sees every read tool but the read:sensitive ones and the GitHub API tools (no GitHub App here), and
    // the grouped write tools that have an action it can use (manage_dns's status, manage_proxy's get, …).
    const sensitive = ["get_logs", "get_env_values"];
    const grouped = READ_USABLE_WRITE_TOOLS;
    const expected = MCP_TOOLS.filter((t) => ([...NATIVE_READ_TOOLS, ...REST_READ_TOOLS].some((d) => d.name === t) && !sensitive.includes(t) && t !== "list_github_repositories" && t !== "list_github_branches") || grouped.includes(t));
    expect(names).toEqual(["coolify_help", ...expected].sort((x, y) => MCP_TOOLS.indexOf(x) - MCP_TOOLS.indexOf(y)));
  });
  it("MCP tools/list shows write tools only to tokens with the ability", async () => {
    const h = harness({ tokens: { read: { abilities: ["read"] }, deploy: { abilities: ["read", "deploy"] }, root: { abilities: ["root"], canReadSensitive: true } } });
    const names = async (t: string) => ((await body(await listTools(h, t))).result.tools as Array<{ name: string }>).map((x) => x.name);
    const [read, deploy, root] = [await names("read"), await names("deploy"), await names("root")];
    for (const t of ["control", "manage_project", "create_application", "get_logs", "get_env_values"]) expect(read).not.toContain(t);
    for (const t of ["control", "deploy", "rollback_application"]) expect(deploy).toContain(t);
    for (const t of ["manage_project", "get_logs"]) expect(deploy).not.toContain(t);
    for (const t of ["control", "manage_project", "get_logs", "get_env_values"]) expect(root).toContain(t);
    expect(read.length).toBeLessThan(root.length);
  });
  it("MCP grouped tools only list the actions the token can use", async () => {
    const h = harness({ tokens: { read: { abilities: ["read"] }, root: { abilities: ["root"] } } });
    const proxy = async (token: string) => ((await body(await listTools(h, token))).result.tools as Array<{ name: string; inputSchema: { properties: { action: { enum: string[] } } } }>).find((t) => t.name === "manage_proxy")!;
    expect((await proxy("read")).inputSchema.properties.action.enum).toEqual(["get"]);
    expect((await proxy("root")).inputSchema.properties.action.enum).toEqual(["get", "update", "set_configuration", "restart"]);
  });
  it("MCP hidden tools cannot be called: manage_project", async () => {
    const h = harness({ rest: () => ({ body: {} }) });
    const r = await body(await callTool(h, "read", "manage_project", { action: "delete", uuid: "p1", confirm: true }));
    expect(r.error.message).toBe("Tool [manage_project] not found.");
    expect(h.restCalls).toEqual([]);
  });

  it("MCP tools declare read-only and destructive annotations", async () => {
    const h = harness({ tokens: { root: { abilities: ["root"] } } });
    const tools = (await body(await listTools(h, "root"))).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
    const writePrefixes = ["manage_", "create_", "rollback_", "docker_cleanup", "cloud_provider", "control", "deploy", "cancel_deployment"];
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const isWrite = writePrefixes.some((p) => tool.name.startsWith(p));
      expect(tool.annotations.readOnlyHint).toBe(!isWrite);
      // Not at 91b7e3e for manage_image_scanning: ManageImageScanning declares only #[IsReadOnly(false)], and Coolify's
      // own tools/list (fixtures/mcp/goldens.json) has no destructiveHint for it. Freeploy answers as Coolify does.
      if (isWrite && tool.name !== "manage_image_scanning") expect(tool.annotations.destructiveHint).toBe(true);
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
    expect(h.nativeCalls).toEqual([{ path: `/v1/internal/mcp/${ORG}/tools/list_projects`, headers: { actor: USER, type: "user" }, body: { args: { per_page: 2 }, can_read_sensitive: false, abilities: ["read"], visible_tools: expect.arrayContaining(["list_projects", "coolify_help"]) } }]);
    // onlyVisibleTools(): what the token sees goes with the call (a read token does not see get_logs).
    expect((h.nativeCalls[0]!.body as { visible_tools: string[] }).visible_tools).not.toContain("get_logs");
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
    expect(r.headers.get("www-authenticate")).toBe(WWW_AUTHENTICATE);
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
    const past = await h.post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { cursor: btoa(JSON.stringify({ offset: 500 })) } }, "read");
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

  it("lists CoolifyServer's prompts as Prompt::toArray() serializes them, and refuses an unknown one", async () => {
    const h = harness();
    const prompts = (await body(await h.post({ jsonrpc: "2.0", id: 1, method: "prompts/list" }, "read"))).result.prompts;
    expect(JSON.stringify(prompts)).toBe(
      JSON.stringify([
        {
          name: "troubleshoot_application",
          title: "Troubleshoot Application",
          description: "DB-first guided workflow to diagnose an application. Live logs are optional and only when the container is running.",
          arguments: [{ name: "uuid", description: "Application UUID to troubleshoot.", required: true }],
        },
        {
          name: "explain_failed_deploy",
          title: "Explain Failed Deploy",
          description: "Guided workflow to explain a failed Coolify deployment using list/get deployment tools and optional log summary.",
          arguments: [
            { name: "deployment_uuid", description: "Optional deployment UUID. Prefer this when known.", required: false },
            { name: "application_uuid", description: "Optional application UUID when deployment UUID is unknown.", required: false },
          ],
        },
      ]),
    );
    const get = await h.post({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name: "x" } }, "read");
    expect((await body(get)).error).toEqual({ code: -32602, message: "Prompt [x] not found." });
  });
});

describe("CoolifyServer's prompts (McpReadToolsTest, coollabsio/coolify@91b7e3e)", () => {
  const getPrompt = async (name: string, args: Record<string, unknown> = {}) =>
    (await body(await harness().post({ jsonrpc: "2.0", id: 1, method: "prompts/get", params: { name, arguments: args } }, "read"))).result as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("MCP lists prompts for troubleshooting workflows", async () => {
    const names = (await body(await harness().post({ jsonrpc: "2.0", id: 1, method: "prompts/list", params: {} }, "read"))).result.prompts.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(["troubleshoot_application", "explain_failed_deploy"]));
  });

  it("troubleshoot_application answers its workflow for the uuid, as one user message", async () => {
    const r = await getPrompt("troubleshoot_application", { uuid: "app-1" });
    expect(r.description).toBe("DB-first guided workflow to diagnose an application. Live logs are optional and only when the container is running.");
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0].role).toBe("user");
    expect(r.messages[0].content.type).toBe("text");
    const text: string = r.messages[0].content.text;
    expect(text.startsWith("You are troubleshooting a Coolify application (UUID: `app-1`) for the authenticated team.\n\nUse Coolify MCP tools")).toBe(true);
    expect(text).toContain("1. `get_application` uuid=`app-1` — name, status, fqdn, git, build pack.");
    expect(text).toContain("8. `get_logs` resource=application uuid=`app-1` lines=100–200.");
    expect(text.endsWith("## Summary format\n- Current status and whether server is reachable\n- Last successful vs last failed deploy (or none)\n- Evidence from deploy log_summary if any\n- Missing env key names if any\n- Recommended next operator actions (or control/deploy if already authorized)\n\nNever request secrets, private keys, or unbounded build logs.")).toBe(true);
    expect((await getPrompt("troubleshoot_application")).messages[0].content.text).toContain("uuid=`{application_uuid}`");
  });

  it("explain_failed_deploy numbers its steps for a deployment, an application or neither", async () => {
    const text = async (args: Record<string, unknown>) => (await getPrompt("explain_failed_deploy", args)).messages[0].content.text as string;
    expect(await text({ deployment_uuid: "dep-1", application_uuid: "app-1" })).toBe(
      [
        "You are explaining a failed Coolify deployment for the authenticated team.",
        "",
        "1. Call `get_deployment` with uuid=`dep-1` and include_log_summary=true, log_lines=60.",
        "2. Note status, commit, finished_at, and log_summary text (already redacted/truncated).",
        "3. If application_uuid is present on the result, call `get_application` for context (branch, build pack, fqdn).",
        "4. Optionally `list_deployments` with that application_uuid to compare with the previous successful deploy.",
        "5. Explain the failure in plain language: root cause hypothesis, evidence from log_summary, and safe next steps for the human operator.",
        "6. Never request or display secret env values, private keys, or full unbounded build logs.",
      ].join("\n"),
    );
    const byApp = await text({ application_uuid: "app-1", deployment_uuid: "" });
    expect(byApp).toContain("1. Call `list_deployments` with application_uuid=`app-1` and review the most recent failed/cancelled items.");
    expect(byApp).toContain("3. Call `get_application` with uuid=`app-1` for build/git context.");
    expect(byApp.split("\n")).toHaveLength(8);
    const none = await text({ application_uuid: 5 });
    expect(none).toContain("1. Call `list_deployments` (no application filter)");
    expect(none.split("\n")).toHaveLength(6);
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
      list_env_keys: "List environment variable key names (never values) for an application, database, or service owned by the authenticated team.",
      list_shared_env_keys: "List shared environment variable key names (never values) for a project or environment owned by the authenticated team.",
      list_storages: "List persistent and file storage mounts for an application, database, or service owned by the authenticated team.",
      list_scheduled_tasks: "List scheduled tasks for an application or service owned by the authenticated team.",
      list_scheduled_task_executions: "List recent executions for a scheduled task on an application or service owned by the authenticated team.",
      list_github_apps: "List GitHub apps available to the authenticated team (team-owned or system-wide).",
      list_services: "List services (multi-container stacks) owned by the authenticated team.",
      get_service: "Get full details for a single service (multi-container stack) by UUID.",
      list_service_applications: "List application components of a service stack owned by the authenticated team.",
      get_service_application: "Get a service application component by UUID, scoped to the authenticated team.",
      list_service_databases: "List database components of a service stack owned by the authenticated team.",
      get_service_database: "Get a service database component by UUID, scoped to the authenticated team.",
      list_service_templates: "List the one-click service templates that create_service accepts as type (name, slogan, category, tags, documentation, port).",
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
      list_deployments: "List deployments for the authenticated team.",
      get_deployment: "Get deployment details by deployment UUID for the authenticated team.",
      list_databases: "List standalone databases owned by the authenticated team.",
      get_database: "Get full details for a standalone database by UUID.",
      list_database_backups: "List backup schedules for a standalone database owned by the authenticated team.",
      list_backup_executions: "List backup executions for a scheduled database backup owned by the authenticated team.",
      list_resource_tags: "List tags attached to an application, database, or service owned by the authenticated team.",
      list_tags: "List tags owned by the authenticated team.",
      get_application_preview: "Get a pull request preview deployment of an application of the authenticated team, or its container logs.",
      list_rollback_images: "List the Docker images on the server that an application of the authenticated team can be rolled back to.",
      get_database_import: "Get the status of a backup import into a standalone database or a service database of the authenticated team.",
      list_audit_events: "List audit events of the authenticated team, newest first.",
      get_vulnerabilities: "Read image vulnerability scan results of the authenticated team: the security status of every resource, or the status, scanned images, and v...",
    });
    // A read token's change tools: the grouped ones it can use an action of.
    expect(Object.keys(data.change_tools)).toEqual(READ_USABLE_WRITE_TOOLS);
    expect(Object.keys(data.recipes)).toEqual(Object.keys(RECIPES));
    expect(data.workflow).toHaveLength(5);
  });

  it("answers a recipe with each step's availability", async () => {
    const h = harness();
    const data = (await toolJson(await callTool(h, "read", "coolify_help", { topic: "debug_failed_deploy" }))).data;
    expect(data.topic).toBe("debug_failed_deploy");
    expect(data.steps[0]).toEqual({ tool: "list_deployments", note: "application_uuid=... for the history.", available: true });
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

describe("RestActionTool: get_database_import (McpDataToolsTest)", () => {
  const IMPORTS: RestFake = (_m, path) =>
    path === "databases/db-mine/imports/7"
      ? { body: { status: "finished", output: null } }
      : path.startsWith("services/")
        ? { status: 404, body: { message: "Database not found." } }
        : { status: 404, body: { message: "Import not found." } };

  it("get_database_import returns an own import and hides imports of other teams", async () => {
    const h = harness({ rest: IMPORTS });
    const ok = await toolJson(await callTool(h, "read", "get_database_import", { action: "get", resource: "database", uuid: "db-mine", activity_id: "7" }));
    expect(ok.data).toEqual({ status: "finished", output: null });
    const foreign = await body(await callTool(h, "read", "get_database_import", { action: "get", resource: "database", uuid: "db-theirs", activity_id: "8" }));
    expect(foreign.result.isError).toBe(true);
    expect(h.restCalls).toEqual(["GET databases/db-mine/imports/7", "GET databases/db-theirs/imports/8"]);
  });

  it("get_database_import rejects a service database of another team, and an unknown resource", async () => {
    const h = harness({ rest: IMPORTS });
    const r = await body(await callTool(h, "read", "get_database_import", { action: "get", resource: "service_database", uuid: "svc-mine", database_uuid: "sdb-theirs", activity_id: "1" }));
    expect(r.result).toMatchObject({ isError: true, content: [{ type: "text", text: "Database not found." }] });
    expect(h.restCalls).toEqual(["GET services/svc-mine/databases/sdb-theirs/imports/1"]);
    const unknown = await body(await callTool(h, "read", "get_database_import", { action: "get", resource: "volume", uuid: "x", activity_id: "1" }));
    expect(unknown.result.content[0].text).toBe("resource must be one of: database, service_database.");
  });
});

describe("RestActionTool: get_env_values (McpDataToolsTest)", () => {
  const tokens = { read: { abilities: ["read"] }, sensitive: { abilities: ["read", "read:sensitive"], canReadSensitive: true } };
  const ENVS: RestFake = (_m, path) =>
    path === "databases/db-mine/envs"
      ? { body: [{ key: "DB_VISIBLE", value: "visible-value" }] }
      : path === "team/envs"
        ? { body: [{ key: "TEAM_VISIBLE", value: "team-value" }] }
        : { status: 404, body: { message: "Database not found." } };

  it("returns values for a read:sensitive token, the team's without a uuid", async () => {
    const h = harness({ tokens, rest: ENVS });
    const database = await toolJson(await callTool(h, "sensitive", "get_env_values", { action: "list", resource: "database", uuid: "db-mine" }));
    expect(database.data).toEqual([{ key: "DB_VISIBLE", value: "visible-value" }]);
    const team = await toolJson(await callTool(h, "sensitive", "get_env_values", { action: "list", resource: "team" }));
    expect(team.data).toEqual([{ key: "TEAM_VISIBLE", value: "team-value" }]);
    const environment = await body(await callTool(h, "sensitive", "get_env_values", { action: "list", resource: "environment", uuid: "prj-1", environment_name_or_uuid: "production" }));
    expect(environment.result.isError).toBe(true);
    expect(h.restCalls).toEqual(["GET databases/db-mine/envs", "GET team/envs", "GET projects/prj-1/environments/production/envs"]);
  });

  it("is not listed, nor callable, without read:sensitive", async () => {
    const h = harness({ tokens, rest: ENVS });
    const names = ((await body(await listTools(h, "read"))).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names).not.toContain("get_env_values");
    const denied = await body(await callTool(h, "read", "get_env_values", { action: "list", resource: "database", uuid: "db-mine" }));
    expect(JSON.stringify(denied)).not.toContain("visible-value");
    expect(h.restCalls).toEqual([]);
  });
});

describe("RestActionTool: list_audit_events and get_vulnerabilities", () => {
  const FAKE: RestFake = (_m, path) =>
    path === "audit-events"
      ? { body: { data: [{ action: "application.deployed" }], total: 1 } }
      : path === "vulnerabilities"
        ? { body: [{ uuid: "app-1", status: "ok" }] }
        : path === "applications/app-1/vulnerabilities"
          ? { body: { status: "ok", images: [], vulnerabilities: [] } }
          : { status: 404, body: { message: "Service not found." } };

  it("list_audit_events reads the REST audit events with the query filters", async () => {
    const h = harness({ rest: FAKE });
    const r = await toolJson(await callTool(h, "read", "list_audit_events", { action: "list", data: { source: "mcp", per_page: 5 } }));
    expect(r.data).toEqual({ data: [{ action: "application.deployed" }], total: 1 });
    expect(h.restCalls).toEqual(["GET audit-events?source=mcp&per_page=5"]);
  });

  it("get_vulnerabilities lists every resource, or reads one by resource type", async () => {
    const h = harness({ rest: FAKE });
    expect((await toolJson(await callTool(h, "read", "get_vulnerabilities", { action: "list", data: { status: "ok" } }))).data).toEqual([{ uuid: "app-1", status: "ok" }]);
    expect((await toolJson(await callTool(h, "read", "get_vulnerabilities", { action: "resource", resource: "application", uuid: "app-1" }))).data).toEqual({ status: "ok", images: [], vulnerabilities: [] });
    const missing = await body(await callTool(h, "read", "get_vulnerabilities", { action: "resource", resource: "service", uuid: "svc-x" }));
    expect(missing.result).toMatchObject({ isError: true, content: [{ type: "text", text: "Service not found." }] });
    const unknown = await body(await callTool(h, "read", "get_vulnerabilities", { action: "resource", resource: "server", uuid: "x" }));
    expect(unknown.result.content[0].text).toBe("resource must be one of: application, service, database.");
    expect(h.restCalls).toEqual(["GET vulnerabilities?status=ok", "GET applications/app-1/vulnerabilities", "GET services/svc-x/vulnerabilities"]);
  });

  it("lists both tools' actions and data fields as Coolify's RestActionTool schema does", async () => {
    const h = harness();
    const tools = (await body(await listTools(h, "read"))).result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }>; required?: string[] } }>;
    const vulns = tools.find((t) => t.name === "get_vulnerabilities")!;
    expect(Object.keys(vulns.inputSchema.properties)).toEqual(["action", "resource", "uuid", "data"]);
    expect(vulns.inputSchema.properties.action!.enum).toEqual(["list", "resource"]);
    expect(vulns.inputSchema.properties.resource!.enum).toEqual(["application", "service", "database"]);
    const audit = tools.find((t) => t.name === "list_audit_events")!;
    expect(Object.keys(audit.inputSchema.properties)).toEqual(["action", "data"]);
  });
});

describe("the GitHub tools' registration (ListGithubRepositories/ListGithubBranches::shouldRegister())", () => {
  const names = async (h: ReturnType<typeof harness>) => ((await body(await listTools(h, "read"))).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>);

  it("lists list_github_apps always, and the GitHub API tools only when the instance has a GitHub App", async () => {
    const without = (await names(harness())).map((t) => t.name);
    expect(without).toContain("list_github_apps");
    expect(without).not.toContain("list_github_repositories");
    expect(without).not.toContain("list_github_branches");
    const tools = await names(harness({ githubAppExists: true }));
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_github_apps", "list_github_repositories", "list_github_branches"]));
    expect(tools.find((t) => t.name === "list_github_branches")!.annotations).toEqual({ title: "List Github Branches", readOnlyHint: true, openWorldHint: true });
    expect(tools.find((t) => t.name === "list_github_apps")!.annotations).toEqual({ title: "List Github Apps", readOnlyHint: true });
  });

  it("is not found without a GitHub App, and asks deploy-core with one", async () => {
    const off = harness({ native: () => ({ ok: true, data: { branches: [] } }) });
    const denied = await body(await callTool(off, "read", "list_github_branches", { github_app_uuid: "a", owner: "o", repo: "r" }));
    expect(denied.error?.message ?? denied.result?.content?.[0]?.text).toBe("Tool [list_github_branches] not found.");
    expect(off.nativeCalls).toHaveLength(0);
    const on = harness({ githubAppExists: true, native: () => ({ ok: true, data: { branches: [] } }) });
    expect((await toolJson(await callTool(on, "read", "list_github_branches", { github_app_uuid: "a", owner: "o", repo: "r" }))).data).toEqual({ branches: [] });
    expect(on.nativeCalls.map((c) => c.path)).toEqual([expect.stringMatching(/\/tools\/list_github_branches$/)]);
  });
});

describe("the resource write tools (McpWriteToolsTest, McpApplicationToolsTest)", () => {
  const tokens = { read: { abilities: ["read"] }, write: { abilities: ["read", "write"] }, delete: { abilities: ["read", "write", "delete"] }, member: { abilities: ["read", "write"] } };
  const REST: RestFake = (method, path) => {
    if (method === "POST" && path === "projects") return { status: 201, body: { uuid: "p-new" } };
    if (method === "DELETE" && path === "projects/p1") return { body: { message: "Project deleted." } };
    if (method === "PATCH" && path === "applications/a1") return { body: { uuid: "a1" } };
    if (method === "DELETE" && path === "applications/a1") return { body: { message: "Application deletion request queued." } };
    return { status: 404, body: { message: "Not found." } };
  };
  const text = (b: Record<string, any>) => (b.result?.content?.[0]?.text ?? b.error?.message) as string; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("manage_project creates through the REST API, and is not found for a read-only token", async () => {
    const h = harness({ tokens, rest: REST });
    expect((await toolJson(await callTool(h, "write", "manage_project", { action: "create", data: { name: "Mine" } }))).data).toEqual({ uuid: "p-new" });
    expect(text(await body(await callTool(h, "read", "manage_project", { action: "create", data: { name: "Nope" } })))).toContain("Tool [manage_project] not found");
    expect(h.restCalls).toEqual(["POST projects"]);
  });

  it("manage_project rejects a member token with the REST API's refusal", async () => {
    const h = harness({ tokens, rest: () => ({ status: 403, body: { message: "You are not allowed to perform this action." } }) });
    const r = await body(await callTool(h, "member", "manage_project", { action: "create", data: { name: "Nope" } }));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toBe("You are not allowed to perform this action.");
  });

  it("manage_project delete needs confirm=true and the delete ability", async () => {
    const h = harness({ tokens, rest: REST });
    const unconfirmed = await body(await callTool(h, "delete", "manage_project", { action: "delete", uuid: "p1" }));
    expect(unconfirmed.result.isError).toBe(true);
    expect(text(unconfirmed)).toContain("confirm=true");
    const noAbility = await body(await callTool(h, "write", "manage_project", { action: "delete", uuid: "p1", confirm: true }));
    expect(noAbility.result.isError).toBe(true);
    expect(text(noAbility)).toContain("delete");
    expect(h.restCalls).toEqual([]);
    const deleted = await body(await callTool(h, "delete", "manage_project", { action: "delete", uuid: "p1", confirm: true }));
    expect(deleted.result.isError).toBe(false);
    expect(h.restCalls).toEqual(["DELETE projects/p1"]);
  });

  it("manage_project returns REST validation errors", async () => {
    const h = harness({ tokens, rest: () => ({ status: 422, body: { message: "Validation failed.", errors: { name: ["The name field is required."] } } }) });
    const r = await body(await callTool(h, "write", "manage_project", { action: "create", data: { name: "" } }));
    expect(text(r)).toBe('Validation failed. {"name":["The name field is required."]}');
  });

  it.each(["../enable", "a/b", "..", "%2e%2e", "x?y=1"])("write tools reject path parameters that try to reach other routes (%s)", async (uuid) => {
    const h = harness({ tokens, rest: REST });
    const r = await body(await callTool(h, "write", "manage_project", { action: "update", uuid, data: { name: "x" } }));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toContain("invalid characters");
    expect(h.restCalls).toEqual([]);
  });

  it("write tools reject an unknown action", async () => {
    const h = harness({ tokens, rest: REST });
    expect(text(await body(await callTool(h, "write", "manage_project", { action: "drop_everything" })))).toContain("action must be one of");
  });

  it("manage_application accepts scalar and null unused path parameters, and rejects non-scalar ones before updating", async () => {
    const h = harness({ tokens, rest: REST });
    const ok = await body(await callTool(h, "write", "manage_application", { action: "update", uuid: "a1", destination_uuid: null, data: { name: "x" } }));
    expect(ok.result.isError).toBe(false);
    const bad = await body(await callTool(h, "write", "manage_application", { action: "update", uuid: "a1", destination_uuid: ["x"], data: { name: "x" } }));
    expect(text(bad)).toBe("destination_uuid must be a string.");
    expect(h.restCalls).toEqual(["PATCH applications/a1"]);
  });

  it("manage_application deletes only with confirm=true and a delete token", async () => {
    const h = harness({ tokens, rest: REST });
    expect(text(await body(await callTool(h, "delete", "manage_application", { action: "delete", uuid: "a1" })))).toContain("confirm=true");
    expect((await body(await callTool(h, "write", "manage_application", { action: "delete", uuid: "a1", confirm: true }))).result.isError).toBe(true);
    expect((await body(await callTool(h, "delete", "manage_application", { action: "delete", uuid: "a1", confirm: true }))).result.isError).toBe(false);
    expect(h.restCalls).toEqual(["DELETE applications/a1"]);
  });

  it("lists the resource write tools to a write token, and coolify_help counts them as change tools", async () => {
    const h = harness({ tokens });
    const names = ((await body(await listTools(h, "write"))).result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const t of ["manage_project", "create_application", "manage_application", "manage_preview", "create_database", "manage_database", "create_service", "manage_service"]) expect(names).toContain(t);
    const help = (await toolJson(await callTool(h, "write", "coolify_help"))).data;
    expect(Object.keys(help.change_tools)).toEqual(expect.arrayContaining(["manage_project", "create_application"]));
  });
});

describe("the configuration write tools (McpOperationsToolsTest)", () => {
  const tokens = { read: { abilities: ["read"] }, write: { abilities: ["read", "write"] }, all: { abilities: ["read", "write", "deploy", "delete"] }, member: { abilities: ["read", "write"] } };
  const REST: RestFake = (method) => (method === "POST" ? { status: 201, body: { uuid: "new" } } : { body: { message: "ok" } });
  const text = (b: Record<string, any>) => (b.result?.content?.[0]?.text ?? b.error?.message) as string; // eslint-disable-line @typescript-eslint/no-explicit-any

  it.each(["application", "service"])("manage_scheduled_task creates, updates, executes and deletes the tasks of a %s", async (resource) => {
    const h = harness({ tokens, rest: REST });
    const base = { resource, uuid: "r1" };
    for (const args of [
      { action: "create", data: { name: "cleanup", command: "echo hi", frequency: "daily" } },
      { action: "update", task_uuid: "t1", data: { frequency: "hourly" } },
      { action: "execute", task_uuid: "t1", confirm: true },
      { action: "delete", task_uuid: "t1", confirm: true },
    ]) expect((await body(await callTool(h, "all", "manage_scheduled_task", { ...base, ...args }))).result.isError).toBe(false);
    expect(h.restCalls).toEqual([`POST ${resource}s/r1/scheduled-tasks`, `PATCH ${resource}s/r1/scheduled-tasks/t1`, `POST ${resource}s/r1/scheduled-tasks/t1/execute`, `DELETE ${resource}s/r1/scheduled-tasks/t1`]);
  });

  it("manage_scheduled_task needs confirm for delete and execute, and rejects read-only and member tokens", async () => {
    const h = harness({ tokens, rest: REST });
    for (const action of ["delete", "execute"]) {
      const r = await body(await callTool(h, "all", "manage_scheduled_task", { action, resource: "application", uuid: "r1", task_uuid: "t1" }));
      expect(r.result.isError).toBe(true);
      expect(text(r)).toContain("confirm=true");
    }
    expect(text(await body(await callTool(h, "read", "manage_scheduled_task", { action: "execute", resource: "application", uuid: "r1", task_uuid: "t1", confirm: true })))).toContain("Tool [manage_scheduled_task] not found");
    const noDeploy = await body(await callTool(h, "write", "manage_scheduled_task", { action: "execute", resource: "application", uuid: "r1", task_uuid: "t1", confirm: true }));
    expect(noDeploy.result.isError).toBe(true);
    expect(text(noDeploy)).toContain("deploy");
    expect(h.restCalls).toEqual([]);
    const m = harness({ tokens, rest: () => ({ status: 403, body: { message: "You are not allowed to perform this action." } }) });
    const member = await body(await callTool(m, "member", "manage_scheduled_task", { action: "create", resource: "application", uuid: "r1", data: { name: "x" } }));
    expect(member.result.isError).toBe(true);
    expect(text(member)).toBe("You are not allowed to perform this action.");
  });

  it("manage_backup needs confirm for delete and delete_execution, and is not found for a read-only token", async () => {
    const h = harness({ tokens, rest: REST });
    for (const action of ["delete", "delete_execution"]) {
      const r = await body(await callTool(h, "all", "manage_backup", { action, uuid: "d1", scheduled_backup_uuid: "b1", execution_uuid: "e1" }));
      expect(r.result.isError).toBe(true);
      expect(text(r)).toContain("confirm=true");
    }
    expect(text(await body(await callTool(h, "read", "manage_backup", { action: "create", uuid: "d1", data: { frequency: "daily" } })))).toContain("Tool [manage_backup] not found");
    expect(h.restCalls).toEqual([]);
    await callTool(h, "all", "manage_backup", { action: "delete_execution", uuid: "d1", scheduled_backup_uuid: "b1", execution_uuid: "e1", confirm: true });
    expect(h.restCalls).toEqual(["DELETE databases/d1/backups/b1/executions/e1"]);
  });

  it("manage_storage needs confirm for delete, remove_backup and run_backup", async () => {
    const h = harness({ tokens, rest: REST });
    const args = { resource: "application", uuid: "a1", storage_uuid: "s1" };
    for (const action of ["delete", "remove_backup", "run_backup"]) {
      const r = await body(await callTool(h, "all", "manage_storage", { ...args, action }));
      expect(r.result.isError).toBe(true);
      expect(text(r)).toContain("confirm=true");
    }
    expect(h.restCalls).toEqual([]);
    await callTool(h, "all", "manage_storage", { ...args, action: "run_backup", confirm: true });
    await callTool(h, "all", "manage_storage", { ...args, resource: "database", action: "set_backup", data: { frequency: "daily" } });
    expect(h.restCalls).toEqual(["POST applications/a1/storages/s1/backups/run", "PUT databases/a1/storages/s1/backups"]);
  });

  it("manage_tags creates, renames, attaches, detaches and deletes tags; delete needs confirm", async () => {
    const h = harness({ tokens, rest: REST });
    await callTool(h, "all", "manage_tags", { action: "create", data: { name: "Web" } });
    await callTool(h, "all", "manage_tags", { action: "update", tag_uuid: "t1", data: { name: "frontend" } });
    for (const resource of ["application", "database", "service"]) await callTool(h, "all", "manage_tags", { action: "attach", resource, uuid: "r1", data: { tag_name: "frontend" } });
    await callTool(h, "all", "manage_tags", { action: "detach", resource: "application", uuid: "r1", tag_uuid: "t1" });
    const unconfirmed = await body(await callTool(h, "all", "manage_tags", { action: "delete", tag_uuid: "t1" }));
    expect(text(unconfirmed)).toContain("confirm=true");
    await callTool(h, "all", "manage_tags", { action: "delete", tag_uuid: "t1", confirm: true });
    expect(h.restCalls).toEqual(["POST tags", "PATCH tags/t1", "POST applications/r1/tags", "POST databases/r1/tags", "POST services/r1/tags", "DELETE applications/r1/tags/t1", "DELETE tags/t1"]);
  });

  it("lists the configuration write tools to a write token", async () => {
    const h = harness({ tokens });
    const names = ((await body(await listTools(h, "write"))).result.tools as Array<{ name: string }>).map((t) => t.name);
    for (const t of ["manage_env", "manage_shared_env", "manage_storage", "manage_scheduled_task", "manage_backup", "manage_tags", "manage_dns", "manage_secret_manager"]) expect(names).toContain(t);
  });
});

describe("the infrastructure write tools (McpServerToolsTest)", () => {
  const tokens = { read: { abilities: ["read"] }, write: { abilities: ["read", "write"] }, deploy: { abilities: ["read", "write", "deploy"] }, all: { abilities: ["read", "write", "deploy", "delete"] } };
  const REST: RestFake = (method) => (method === "POST" ? { status: 201, body: { uuid: "new" } } : { body: { ok: true } });
  const text = (b: Record<string, any>) => (b.result?.content?.[0]?.text ?? b.error?.message) as string; // eslint-disable-line @typescript-eslint/no-explicit-any

  it("docker_cleanup reads, updates, lists and runs cleanup on a server", async () => {
    const h = harness({ tokens, rest: REST });
    for (const args of [{ action: "get" }, { action: "update", data: { docker_cleanup_threshold: 55 } }, { action: "executions" }, { action: "run", confirm: true }])
      expect((await body(await callTool(h, "deploy", "docker_cleanup", { uuid: "s1", ...args }))).result.isError).toBe(false);
    expect(h.restCalls).toEqual(["GET servers/s1/docker-cleanup", "PATCH servers/s1/docker-cleanup", "GET servers/s1/docker-cleanup/executions", "POST servers/s1/docker-cleanup/run"]);
  });

  it("docker_cleanup run needs confirm and the deploy ability; a read token may only read", async () => {
    const h = harness({ tokens, rest: REST });
    expect(text(await body(await callTool(h, "deploy", "docker_cleanup", { action: "run", uuid: "s1" })))).toContain("confirm=true");
    const noDeploy = await body(await callTool(h, "write", "docker_cleanup", { action: "run", uuid: "s1", confirm: true }));
    expect(noDeploy.result.isError).toBe(true);
    expect(text(noDeploy)).toContain("deploy");
    const readUpdate = await body(await callTool(h, "read", "docker_cleanup", { action: "update", uuid: "s1", data: {} }));
    expect(readUpdate.result.isError).toBe(true);
    expect(h.restCalls).toEqual([]);
    expect((await body(await callTool(h, "read", "docker_cleanup", { action: "get", uuid: "s1" }))).result.isError).toBe(false);
    expect(h.restCalls).toEqual(["GET servers/s1/docker-cleanup"]);
  });

  it("manage_server creates, updates, validates, and deletes only with confirm and the delete ability", async () => {
    const h = harness({ tokens, rest: REST });
    await callTool(h, "write", "manage_server", { action: "create", data: { name: "box", ip: "10.0.0.2", private_key_uuid: "k1" } });
    await callTool(h, "write", "manage_server", { action: "update", uuid: "s1", data: { name: "box2" } });
    await callTool(h, "write", "manage_server", { action: "validate", uuid: "s1" });
    expect(text(await body(await callTool(h, "all", "manage_server", { action: "delete", uuid: "s1" })))).toContain("confirm=true");
    expect((await body(await callTool(h, "write", "manage_server", { action: "delete", uuid: "s1", confirm: true }))).result.isError).toBe(true);
    await callTool(h, "all", "manage_server", { action: "delete", uuid: "s1", confirm: true });
    expect(h.restCalls).toEqual(["POST servers", "PATCH servers/s1", "POST servers/s1/validate", "DELETE servers/s1"]);
  });

  it("cloud_provider routes catalogs and provisioning by resource, and passes the REST API's deploy refusal through", async () => {
    const h = harness({ tokens, rest: (method, path, search) => (path === "servers/hostinger" ? { status: 403, body: { message: "Missing required permissions: deploy" } } : REST(method, path, search)) });
    await callTool(h, "write", "cloud_provider", { action: "list_tokens" });
    await callTool(h, "write", "cloud_provider", { action: "catalog", resource: "hetzner_locations", data: { cloud_provider_token_uuid: "c1" } });
    await callTool(h, "write", "cloud_provider", { action: "provision_server", resource: "hetzner", confirm: true, data: { name: "x" } });
    const hostinger = await body(await callTool(h, "write", "cloud_provider", { action: "provision_server", resource: "hostinger", confirm: true, data: { post_install_script_id: 73 } }));
    expect(hostinger.result.isError).toBe(true);
    expect(text(hostinger)).toContain("Missing required permissions: deploy");
    expect(h.restCalls).toEqual(["GET cloud-tokens", "GET hetzner/locations?cloud_provider_token_uuid=c1", "POST servers/hetzner", "POST servers/hostinger"]);
  });

  it("manage_notifications reads and updates a channel by resource", async () => {
    const h = harness({ tokens, rest: REST });
    await callTool(h, "write", "manage_notifications", { action: "get", resource: "discord" });
    await callTool(h, "write", "manage_notifications", { action: "update", resource: "slack", data: { slack_enabled: true } });
    expect(h.restCalls).toEqual(["GET notifications/discord", "PATCH notifications/slack"]);
  });

  it("lists the infrastructure tools to a root token with Coolify's annotations", async () => {
    const h = harness({ tokens: { root: { abilities: ["root"] } } });
    const tools = (await body(await listTools(h, "root"))).result.tools as Array<{ name: string; annotations: Record<string, unknown> }>;
    const ann = (n: string) => tools.find((t) => t.name === n)!.annotations;
    for (const d of INFRASTRUCTURE_WRITE_TOOLS) expect(tools.map((t) => t.name)).toContain(d.name);
    expect(ann("cloud_provider")).toEqual({ title: "Cloud Provider", readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(ann("manage_notifications")).toEqual({ title: "Manage Notifications", readOnlyHint: false, destructiveHint: true, idempotentHint: true });
    expect(ann("manage_image_scanning")).toEqual({ title: "Manage Image Scanning", readOnlyHint: false });
  });
});

describe("the lifecycle tools (McpOperationsToolsTest, McpDeployQueueTest, McpDeployPullRequestIdRangeTest, McpEndpointTest)", () => {
  const tokens = { read: { abilities: ["read"] }, write: { abilities: ["read", "write"] }, deploy: { abilities: ["read", "deploy"] }, member: { abilities: ["read", "deploy"] } };
  const text = (b: Record<string, any>) => (b.result?.content?.[0]?.text ?? b.error?.message) as string; // eslint-disable-line @typescript-eslint/no-explicit-any
  const QUEUED: NativeFake = (tool, b) =>
    tool === "deploy"
      ? {
          ok: true,
          data: { ok: true, message: "Deployment request queued.", application_uuid: b.args.uuid, deployment_uuid: "dep-1", force: false, pull_request_id: 0, next_tools: [{ tool: "get_deployment", args: { uuid: "dep-1", include_log_summary: true }, hint: "Poll status / failure summary" }] },
          context: { resource_uuid: b.args.uuid, deployment_uuid: "dep-1" },
          audit: { event: "mcp.deploy", context: { application_uuid: b.args.uuid, deployment_uuid: "dep-1", force_rebuild: false, pull_request_id: 0 } },
        }
      : { ok: true, data: { ok: true, message: "Deployment cancelled successfully.", deployment_uuid: b.args.uuid, status: "cancelled-by-user" }, context: { resource_uuid: b.args.uuid }, audit: { event: "mcp.deployment.cancelled", context: { deployment_uuid: b.args.uuid } } };
  const TAGGED: RestFake = (method, path) =>
    method === "POST" && path === "deploy" ? { body: { message: ["Application web deployment queued."], details: [{ message: "Application web deployment queued.", resource_uuid: "app-own", deployment_uuid: "dep-2" }] } } : { status: 404, body: { message: "No resources found." } };

  it("deploy by tag deploys through the REST API's deploy route and writes mcp.deploy", async () => {
    const h = harness({ tokens, rest: TAGGED });
    const r = await body(await callTool(h, "deploy", "deploy", { tag: "prod", confirm: true }));
    expect(r.result.isError).toBe(false);
    expect(text(r)).toContain("app-own");
    expect(JSON.parse(text(r)).data).toEqual({ ok: true, tag: "prod", force: false, messages: ["Application web deployment queued."], deployments: [{ message: "Application web deployment queued.", resource_uuid: "app-own", deployment_uuid: "dep-2" }] });
    expect(h.restCalls).toEqual(["POST deploy"]);
    expect(h.nativeCalls).toEqual([]);
    expect(h.audit.map((a) => [a.event, a.context])).toEqual([
      ["mcp.deploy", { tag: "prod", force_rebuild: false }],
      ["mcp.tool.called", { tool: "deploy", outcome: "success", tag: "prod", status: 200 }],
    ]);
  });

  it("deploy by a tag that only another team has deploys nothing", async () => {
    const h = harness({ tokens, rest: () => ({ status: 404, body: { message: "No resources found." } }) });
    const r = await body(await callTool(h, "deploy", "deploy", { tag: "theirs", confirm: true }));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toBe("No resources found.");
  });

  it.each([
    [{ tag: "prod" }, "confirm=true"],
    [{ tag: "prod", uuid: "app-own", confirm: true }, "exactly one"],
    [{}, "exactly one"],
    [{ tag: "prod", pull_request_id: 3, confirm: true }, "pull_request_id"],
    [{ uuid: "app-own", cancel_previous: "everything" }, "cancel_previous must be one of: none, queued, building."],
    [{ tag: 5, confirm: true }, "tag must be a string."],
    [{ uuid: 5 }, "uuid argument is required."],
  ])("deploy refuses %j before anything runs", async (args, message) => {
    const h = harness({ tokens, rest: TAGGED, native: QUEUED });
    const r = await body(await callTool(h, "deploy", "deploy", args));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toContain(message);
    expect(h.restCalls).toEqual([]);
    expect(h.nativeCalls).toEqual([]);
  });

  it("deploy rejects read-only and member tokens", async () => {
    const h = harness({ tokens, rest: () => ({ status: 403, body: { message: "You are not allowed to deploy." } }) });
    expect(text(await body(await callTool(h, "write", "deploy", { tag: "prod", confirm: true })))).toBe("Tool [deploy] not found.");
    const member = await body(await callTool(h, "member", "deploy", { tag: "prod", confirm: true }));
    expect(member.result.isError).toBe(true);
    expect(text(member)).toBe("You are not allowed to deploy.");
  });

  it("deploy by uuid runs in deploy-core and writes mcp.deploy before the tool line", async () => {
    const h = harness({ tokens, native: QUEUED });
    const r = await body(await callTool(h, "deploy", "deploy", { uuid: "app-own", force: true }));
    expect(r.result.isError).toBe(false);
    expect(JSON.parse(text(r)).data.deployment_uuid).toBe("dep-1");
    expect(h.nativeCalls.map((c) => [c.path, (c.body as { args: unknown }).args])).toEqual([["/v1/internal/mcp/" + ORG + "/tools/deploy", { uuid: "app-own", force: true }]]);
    expect(h.audit.map((a) => a.event)).toEqual(["mcp.deploy", "mcp.tool.called"]);
  });

  it("deploy passes deploy-core's refusals through (McpDeployPullRequestIdRangeTest)", async () => {
    const h = harness({ tokens, native: () => ({ ok: false, error: "pull_request_id must be between 0 and 2147483647.", context: { resource_uuid: "app-own" } }) });
    const r = await body(await callTool(h, "deploy", "deploy", { uuid: "app-own", pull_request_id: 3000000000 }));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toContain("pull_request_id must be between 0 and 2147483647");
    expect(h.audit.map((a) => a.event)).toEqual(["mcp.tool.called"]);
  });

  it("does not write an audit line deploy-core names that is not a tool's own", async () => {
    const h = harness({ tokens, native: () => ({ ok: true, data: { ok: true }, audit: { event: "api.auth.ability_denied", context: {} } }) });
    await callTool(h, "deploy", "cancel_deployment", { uuid: "dep-1" });
    expect(h.audit.map((a) => a.event)).toEqual(["mcp.tool.called"]);
  });

  it("cancel_deployment runs in deploy-core and writes mcp.deployment.cancelled", async () => {
    const h = harness({ tokens, native: QUEUED });
    const r = await body(await callTool(h, "deploy", "cancel_deployment", { uuid: "dep-1" }));
    expect(JSON.parse(text(r)).data).toEqual({ ok: true, message: "Deployment cancelled successfully.", deployment_uuid: "dep-1", status: "cancelled-by-user" });
    expect(h.audit.map((a) => a.event)).toEqual(["mcp.deployment.cancelled", "mcp.tool.called"]);
    expect(text(await body(await callTool(h, "write", "cancel_deployment", { uuid: "dep-1" })))).toBe("Tool [cancel_deployment] not found.");
  });

  it("rollback_application queues the REST API's rollback, with confirm", async () => {
    const h = harness({ tokens, rest: () => ({ body: { message: "Rollback queued.", deployment_uuid: "dep-3" } }) });
    expect(text(await body(await callTool(h, "deploy", "rollback_application", { action: "rollback", uuid: "app-own", data: { commit: "abc" } })))).toContain("confirm=true");
    await callTool(h, "deploy", "rollback_application", { action: "rollback", uuid: "app-own", confirm: true, data: { commit: "abc" } });
    expect(h.restCalls).toEqual(["POST applications/app-own/rollback"]);
  });

  const CHILD: RestFake = (method, path) => {
    const m = /^services\/svc-own\/(applications|databases)\/(part-own)\/(start|restart|stop)$/.exec(path);
    if (method === "POST" && m) return { body: { message: m[3] === "start" ? "Service application deploy request queued." : `Service ${m[1] === "applications" ? "application" : "database"} ${m[3]} request queued.` } };
    return { status: 404, body: { message: "Service application not found." } };
  };

  it("control starts, restarts, and stops a service application and service database through their REST routes", async () => {
    const h = harness({ tokens, rest: CHILD });
    const start = await body(await callTool(h, "deploy", "control", { resource: "service_application", action: "start", service_uuid: "svc-own", uuid: "part-own" }));
    expect(start.result.isError).toBe(false);
    expect(text(start)).toContain("deploy request queued");
    expect(JSON.parse(text(start)).data).toEqual({ ok: true, resource: "service_application", uuid: "part-own", service_uuid: "svc-own", action: "start", message: "Service application deploy request queued." });
    expect(text(await body(await callTool(h, "deploy", "control", { resource: "service_database", action: "restart", service_uuid: "svc-own", uuid: "part-own" })))).toContain("restart request queued");
    expect((await body(await callTool(h, "deploy", "control", { resource: "service_application", action: "stop", service_uuid: "svc-own", uuid: "part-own", confirm: true }))).result.isError).toBe(false);
    expect(h.restCalls).toEqual(["POST services/svc-own/applications/part-own/start", "POST services/svc-own/databases/part-own/restart", "POST services/svc-own/applications/part-own/stop"]);
    expect(h.nativeCalls).toEqual([]);
    expect(h.audit.filter((a) => a.event === "mcp.control").map((a) => a.context)).toEqual([
      { resource: "service_application", action: "start", resource_uuid: "part-own", service_uuid: "svc-own" },
      { resource: "service_database", action: "restart", resource_uuid: "part-own", service_uuid: "svc-own" },
      { resource: "service_application", action: "stop", resource_uuid: "part-own", service_uuid: "svc-own" },
    ]);
  });

  it.each([
    ["service_application", "svc-own"],
    ["service_application", "svc-theirs"],
    ["service_database", "svc-own"],
    ["service_database", "svc-theirs"],
  ])("control rejects a %s of another team (under %s)", async (resource, service) => {
    const h = harness({ tokens, rest: CHILD });
    const r = await body(await callTool(h, "deploy", "control", { resource, action: "restart", service_uuid: service, uuid: "part-theirs" }));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toContain("not found");
  });

  it.each([
    [{ resource: "service_application", action: "stop", service_uuid: "svc-own", uuid: "part-own" }, "confirm=true"],
    [{ resource: "service_database", action: "start", uuid: "part-own" }, "service_uuid argument is required for service_database."],
    [{ resource: "server", action: "start", uuid: "x" }, "resource must be application, database, service, service_application, or service_database."],
    [{ resource: "application", action: "pause", uuid: "x" }, "action must be start, stop, or restart."],
    [{ resource: "application", action: "start" }, "uuid argument is required."],
    [{ resource: "application", action: "stop", uuid: "app-own" }, "stop requires confirm=true."],
  ])("control refuses %j before anything runs", async (args, message) => {
    const h = harness({ tokens, rest: CHILD, native: QUEUED });
    const r = await body(await callTool(h, "deploy", "control", args));
    expect(r.result.isError).toBe(true);
    expect(text(r)).toContain(message);
    expect(h.restCalls).toEqual([]);
    expect(h.nativeCalls).toEqual([]);
  });

  it("control rejects read-only and member tokens", async () => {
    const h = harness({ tokens, rest: () => ({ status: 403, body: { message: "This action is unauthorized." } }) });
    const args = { resource: "service_application", action: "restart", service_uuid: "svc-own", uuid: "part-own" };
    expect(text(await body(await callTool(h, "write", "control", args)))).toBe("Tool [control] not found.");
    expect((await body(await callTool(h, "member", "control", args))).result.isError).toBe(true);
  });

  it("control of an application, a database or a service runs in deploy-core and writes mcp.control", async () => {
    const h = harness({
      tokens,
      native: (tool, b) => ({ ok: true, data: { ok: true, resource: b.args.resource, uuid: b.args.uuid, action: b.args.action, message: "Database restart request queued." }, context: { resource_uuid: b.args.uuid, action: b.args.action }, audit: { event: "mcp.control", context: { resource: b.args.resource, action: b.args.action, resource_uuid: b.args.uuid } } }),
    });
    const r = await body(await callTool(h, "deploy", "control", { resource: "database", action: "restart", uuid: "db-own" }));
    expect(JSON.parse(text(r)).data.message).toBe("Database restart request queued.");
    expect(h.nativeCalls.map((c) => c.path)).toEqual(["/v1/internal/mcp/" + ORG + "/tools/control"]);
    expect(h.audit.map((a) => a.event)).toEqual(["mcp.control", "mcp.tool.called"]);
  });

  it("lists control, deploy, cancel_deployment and rollback_application only to a token that can deploy", async () => {
    const h = harness({ tokens });
    const names = async (t: string) => ((await body(await listTools(h, t))).result.tools as Array<{ name: string }>).map((x) => x.name);
    for (const t of ["control", "deploy", "cancel_deployment", "rollback_application"]) {
      expect(await names("deploy")).toContain(t);
      expect(await names("write")).not.toContain(t);
    }
  });
});

describe("get_logs (McpReadToolsTest, McpEndpointTest)", () => {
  const tokens = { read: { abilities: ["read"] }, sensitive: { abilities: ["read", "read:sensitive"], canReadSensitive: true }, root: { abilities: ["root"], canReadSensitive: true } };
  const NOT_RUNNING = { ok: true, data: { ok: false, reason: "not_running", next_tools: [{ tool: "list_unhealthy_resources", args: { __php_object__: true }, hint: "See all unhealthy resources" }] }, context: { resource_uuid: "app-1", outcome: "unavailable" } };

  it("is listed only for a token that can read sensitive data", async () => {
    const h = harness({ tokens });
    const names = async (token: string) => ((await body(await listTools(h, token))).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(await names("read")).not.toContain("get_logs");
    expect(await names("sensitive")).toContain("get_logs");
    expect(await names("root")).toContain("get_logs");
  });

  it("is not found for a read token, and asks deploy-core with the tools the token sees", async () => {
    const h = harness({ tokens, native: (tool) => (tool === "get_logs" ? NOT_RUNNING : { ok: false, error: "no" }) });
    const denied = await body(await callTool(h, "read", "get_logs", { resource: "application", uuid: "app-1" }));
    expect(denied.error?.message ?? denied.result?.content?.[0]?.text).toBe("Tool [get_logs] not found.");
    expect(h.nativeCalls).toHaveLength(0);

    const r = await toolJson(await callTool(h, "sensitive", "get_logs", { resource: "application", uuid: "app-1" }));
    // `new \stdClass` comes back as {}, not [].
    expect(r.data).toEqual({ ok: false, reason: "not_running", next_tools: [{ tool: "list_unhealthy_resources", args: {}, hint: "See all unhealthy resources" }] });
    const sent = h.nativeCalls[0]!.body as { visible_tools: string[]; abilities: string[] };
    expect(sent.abilities).toEqual(["read", "read:sensitive"]);
    expect(sent.visible_tools).toContain("get_logs");
    expect(sent.visible_tools).not.toContain("control");
    // mcpSuccess(…, ['outcome' => 'unavailable']): the context's outcome is the line's.
    expect(h.audit.at(-1)).toEqual({ org: ORG, event: "mcp.tool.called", context: { tool: "get_logs", outcome: "unavailable", resource_uuid: "app-1" } });
  });
});

describe("get_deployment's log summary gate (McpReadToolsTest)", () => {
  it("get_deployment include_log_summary requires sensitive read ability, before deploy-core is asked", async () => {
    const h = harness({
      tokens: { read: { abilities: ["read"] }, sensitive: { abilities: ["read", "read:sensitive"], canReadSensitive: true } },
      native: (tool) => (tool === "get_deployment" ? { ok: true, data: { deployment_uuid: "d1", log_summary: { available: true, lines: 1, truncated: false, text: "done" } }, context: { resource_uuid: "d1" } } : { ok: false, error: "no" }),
    });
    const denied = await body(await callTool(h, "read", "get_deployment", { uuid: "d1", include_log_summary: true }));
    expect(denied.result).toMatchObject({ isError: true, content: [{ type: "text", text: "Missing required permissions: read:sensitive" }] });
    expect(h.nativeCalls).toHaveLength(0);
    expect(h.audit.at(-1)).toEqual({ org: ORG, event: "mcp.tool.called", context: { tool: "get_deployment", outcome: "denied", reason: "missing_ability", required_ability: "read:sensitive" } });
    // "false" is not a request for the summary.
    expect((await body(await callTool(h, "read", "get_deployment", { uuid: "d1", include_log_summary: "false" }))).result.isError).toBeFalsy();
    const allowed = await toolJson(await callTool(h, "sensitive", "get_deployment", { uuid: "d1", include_log_summary: "yes" }));
    expect(allowed.data.log_summary.text).toBe("done");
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

  it("MCP resources list includes overview and application template", async () => {
    const b = await body(await rpc(harness(), "read", "resources/list", {}));
    expect(b.result.resources).toEqual([
      { name: "coolify-overview", title: "Infrastructure Overview Resource", description: "Team infrastructure overview JSON for the authenticated Coolify token.", mimeType: "application/json", uri: "coolify://overview" },
    ]);
    const t = await body(await rpc(harness(), "read", "resources/templates/list", {}));
    expect(JSON.stringify(t.result.resourceTemplates)).toBe(
      JSON.stringify([
        {
          name: "coolify-application",
          title: "Application Resource",
          description: "Application summary JSON for a team-owned application UUID (coolify://application/{uuid}).",
          mimeType: "application/json",
          uriTemplate: "coolify://application/{uuid}",
        },
      ]),
    );
  });

  it("the application resource reads the team's application by the uri's uuid, pretty-printed", async () => {
    const SUMMARY = { uuid: "app-1", name: "Web", status: "running:healthy", fqdn: "https://web.example.com", git_repository: null, git_branch: "main", build_pack: "nixpacks", project_uuid: "p1", project_name: "Prod", environment_uuid: "e1", environment_name: "production" };
    const h = harness({ native: (tool, b) => (tool === "application_resource" ? (b.args.uuid === "app-1" ? { ok: true, data: SUMMARY } : { ok: false, error: `Application [${String(b.args.uuid)}] not found.` }) : { ok: false, error: "no" }) });
    const ok = await body(await rpc(h, "read", "resources/read", { uri: "coolify://application/app-1" }));
    expect(ok.result.contents).toEqual([{ text: expect.any(String), uri: "coolify://application/app-1", mimeType: "application/json" }]);
    expect(JSON.parse(ok.result.contents[0].text)).toEqual(SUMMARY);
    expect(ok.result.contents[0].text).toContain('\n    "fqdn": "https:\\/\\/web.example.com",');
    expect(h.nativeCalls.map((c) => [c.path, c.body])).toEqual([[`/v1/internal/mcp/${ORG}/tools/application_resource`, { args: { uuid: "app-1" }, can_read_sensitive: false, abilities: ["read"], visible_tools: expect.arrayContaining(["get_application"]) }]]);

    const missing = await body(await rpc(h, "read", "resources/read", { uri: "coolify://application/nope" }));
    expect(missing.error).toEqual({ code: -32603, message: "Application [nope] not found." });
    // One path segment: coolify://application/a/b is no resource.
    const nested = await body(await rpc(h, "read", "resources/read", { uri: "coolify://application/a/b" }));
    expect(nested.error).toEqual({ code: -32602, message: "Resource [coolify://application/a/b] not found." });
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
