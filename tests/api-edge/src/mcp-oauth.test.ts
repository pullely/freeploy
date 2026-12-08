// freeploy-mcp-oauth at the edge: the discovery metadata, the public registration and token routes (any origin, to
// identity-worker), and the console's /v1/mcp-oauth/* routes as the signed-in user.
import worker from "@api-edge/index";
import type { Env } from "@api-edge/env";

interface Call {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

function identity(calls: Call[]): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as string, init);
      const url = new URL(req.url);
      calls.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
      if (url.pathname === "/v1/auth/resolve") {
        if (req.headers.get("authorization") !== "Bearer sps_ses_abc.secret") return Response.json({ error: { code: "unauthorized", message: "Unauthorized" } }, { status: 401 });
        return Response.json({
          data: {
            actor: { actorType: "user", actorId: "usr_1", email: "u@example.com" },
            session: { id: "ses_1", expiresAt: "2027-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" },
            user: { id: "usr_1", email: "u@example.com" },
          },
        });
      }
      if (url.pathname === "/v1/internal/mcp-oauth/register") return Response.json({ client_id: "dcr_1" }, { status: 201, headers: { "cache-control": "no-store" } });
      if (url.pathname === "/v1/internal/mcp-oauth/token") return Response.json({ access_token: "fpmcp_at_x" }, { headers: { "cache-control": "no-store" } });
      return Response.json({ data: { connections: [] } });
    },
  } as unknown as Fetcher;
}

function setup(extra: Partial<Env> = {}) {
  const calls: Call[] = [];
  const env = { ENVIRONMENT: "prod", CONSOLE_CUSTOM_DOMAIN: "app.freeploy.io", IDENTITY_WORKER: identity(calls), ...extra } as unknown as Env;
  const fetch = (path: string, init?: RequestInit) => worker.fetch!(new Request(`https://api.freeploy.io${path}`, init) as never, env) as Promise<Response>;
  return { calls, fetch };
}

describe("MCP OAuth discovery", () => {
  it("protected-resource metadata names /mcp and the edge as its authorization server", async () => {
    const { fetch } = setup();
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const r = await fetch(path);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      expect(await r.json()).toEqual({ resource: "https://api.freeploy.io/mcp", authorization_servers: ["https://api.freeploy.io"], bearer_methods_supported: ["header"], resource_name: "Freeploy" });
    }
  });

  it("authorization-server metadata: the console's consent page, the edge's token and registration, PKCE S256, public clients", async () => {
    const { fetch } = setup();
    const r = await fetch("/.well-known/oauth-authorization-server");
    expect(await r.json()).toEqual({
      issuer: "https://api.freeploy.io",
      authorization_endpoint: "https://app.freeploy.io/oauth/authorize",
      token_endpoint: "https://api.freeploy.io/oauth/token",
      registration_endpoint: "https://api.freeploy.io/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
    expect(r.headers.get("cache-control")).toBe("public, max-age=300");
  });

  it("answers a preflight from any origin", async () => {
    const { fetch } = setup();
    const r = await fetch("/oauth/token", { method: "OPTIONS", headers: { origin: "https://claude.ai", "access-control-request-method": "POST" } });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("MCP OAuth registration and token", () => {
  it("forwards registration and token to identity-worker, body and content type as sent", async () => {
    const { calls, fetch } = setup();
    const reg = await fetch("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: '{"client_name":"Claude"}' });
    expect(reg.status).toBe(201);
    expect(await reg.json()).toEqual({ client_id: "dcr_1" });
    const tok = await fetch("/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "grant_type=refresh_token" });
    expect(tok.headers.get("access-control-allow-origin")).toBe("*");
    expect(await tok.json()).toEqual({ access_token: "fpmcp_at_x" });
    expect(calls.map((c) => [new URL(c.url).pathname, c.headers.get("content-type"), c.body])).toEqual([
      ["/v1/internal/mcp-oauth/register", "application/json", '{"client_name":"Claude"}'],
      ["/v1/internal/mcp-oauth/token", "application/x-www-form-urlencoded", "grant_type=refresh_token"],
    ]);
  });

  it("only POST", async () => {
    const { fetch } = setup();
    expect((await fetch("/oauth/token")).status).toBe(405);
  });
});

describe("MCP OAuth console routes", () => {
  it("forwards as the signed-in user", async () => {
    const { calls, fetch } = setup();
    const r = await fetch("/v1/mcp-oauth/connections", { headers: { authorization: "Bearer sps_ses_abc.secret", origin: "https://app.freeploy.io" } });
    expect(r.status).toBe(200);
    const forwarded = calls.find((c) => new URL(c.url).pathname === "/v1/mcp-oauth/connections")!;
    expect(forwarded.headers.get("x-actor-subject-id")).toBe("usr_1");
    expect(forwarded.headers.get("x-actor-subject-type")).toBe("user");
    expect(r.headers.get("access-control-allow-origin")).toBe("https://app.freeploy.io");
  });

  it("refuses a request without a session", async () => {
    const { calls, fetch } = setup();
    const r = await fetch("/v1/mcp-oauth/connections");
    expect(r.status).toBe(401);
    expect(calls.some((c) => new URL(c.url).pathname === "/v1/mcp-oauth/connections")).toBe(false);
  });
});
