// MCP OAuth (freeploy-mcp-oauth): MCP clients (Claude, Claude Code, Cursor, VS Code, ChatGPT) connect to /mcp by
// signing in in a browser, as Orun Cloud's MCP connection works. The edge is the authorization server's public face:
//
//   GET  /.well-known/oauth-protected-resource[/mcp]    RFC 9728: /mcp's resource and its authorization server
//   GET  /.well-known/oauth-authorization-server[/mcp]  RFC 8414: the endpoints below
//   POST /oauth/register                                RFC 7591 dynamic client registration (identity-worker)
//   POST /oauth/token                                   RFC 6749 token endpoint (identity-worker)
//   GET  <console>/oauth/authorize                      the authorization endpoint: the console's consent page
//   /v1/mcp-oauth/*                                     the consent page's and MCP connections page's API, as the
//                                                       signed-in user (identity-worker)
//
// The public routes answer any origin (no credentials): an MCP host may call them from its own web app. /mcp's 401
// names the protected-resource metadata in WWW-Authenticate (mcp/index.ts).
import type { Env } from "../env.js";
import { deployWebWorkersDevOrigin } from "../app-config.js";
import { errorResponse } from "../http.js";
import { resolveActor } from "../resolve-actor.js";

const PROTECTED_RESOURCE_PATHS = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);
const AUTHORIZATION_SERVER_PATHS = new Set(["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]);
const REGISTER_PATH = "/oauth/register";
const TOKEN_PATH = "/oauth/token";
const SESSION_RE = /^\/v1\/mcp-oauth\/(?:clients|authorize|connections)(?:\/[^/]+)?$/;

/** The public, credential-free OAuth routes (discovery, registration, token). */
export function isMcpOauthPublicRoute(pathname: string): boolean {
  return PROTECTED_RESOURCE_PATHS.has(pathname) || AUTHORIZATION_SERVER_PATHS.has(pathname) || pathname === REGISTER_PATH || pathname === TOKEN_PATH;
}

/** The console's routes, as the signed-in user. */
export function isMcpOauthSessionRoute(pathname: string): boolean {
  return SESSION_RE.test(pathname);
}

/** The edge's own origin: the issuer, and /mcp's origin. */
export function issuerOf(request: Request): string {
  return new URL(request.url).origin;
}

/** The console, where the consent page is: its custom domain, or its workers.dev origin. */
export function consoleOrigin(env: Env): string {
  if (env.CONSOLE_CUSTOM_DOMAIN) return `https://${env.CONSOLE_CUSTOM_DOMAIN}`;
  const environment = env.ENVIRONMENT === "stage" || env.ENVIRONMENT === "prod" ? env.ENVIRONMENT : "dev";
  return deployWebWorkersDevOrigin(environment);
}

/** RFC 9728's metadata URL, which /mcp's 401 names. */
export function protectedResourceMetadataUrl(request: Request): string {
  return `${issuerOf(request)}/.well-known/oauth-protected-resource/mcp`;
}

const PUBLIC_CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, mcp-protocol-version",
  "access-control-max-age": "86400",
};

function withPublicCors(response: Response): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(PUBLIC_CORS)) out.headers.set(k, v);
  return out;
}

function metadata(body: unknown): Response {
  return Response.json(body, { headers: { "cache-control": "public, max-age=300" } });
}

/** The public routes: discovery is answered here, registration and token by identity-worker. */
export async function handleMcpOauthPublic(request: Request, env: Env, requestId: string): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return withPublicCors(new Response(null, { status: 204 }));
  const issuer = issuerOf(request);

  if (PROTECTED_RESOURCE_PATHS.has(url.pathname) || AUTHORIZATION_SERVER_PATHS.has(url.pathname)) {
    if (request.method !== "GET" && request.method !== "HEAD") return withPublicCors(new Response(null, { status: 405, headers: { allow: "GET" } }));
    if (PROTECTED_RESOURCE_PATHS.has(url.pathname)) {
      return withPublicCors(metadata({ resource: `${issuer}/mcp`, authorization_servers: [issuer], bearer_methods_supported: ["header"], resource_name: "Freeploy" }));
    }
    // scopes_supported is left out on purpose: a connection's abilities are chosen on the consent page.
    return withPublicCors(
      metadata({
        issuer,
        authorization_endpoint: `${consoleOrigin(env)}/oauth/authorize`,
        token_endpoint: `${issuer}${TOKEN_PATH}`,
        registration_endpoint: `${issuer}${REGISTER_PATH}`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        // An https client_id names its Client ID Metadata Document (identity-worker mcp-oauth/rules.ts).
        client_id_metadata_document_supported: true,
      }),
    );
  }

  if (request.method !== "POST") return withPublicCors(new Response(null, { status: 405, headers: { allow: "POST" } }));
  if (!env.IDENTITY_WORKER) return withPublicCors(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
  const target = url.pathname === REGISTER_PATH ? "/v1/internal/mcp-oauth/register" : "/v1/internal/mcp-oauth/token";
  const headers = new Headers({ "x-request-id": requestId });
  const type = request.headers.get("content-type");
  if (type) headers.set("content-type", type);
  try {
    const downstream = await env.IDENTITY_WORKER.fetch(`https://identity.internal${target}`, { method: "POST", headers, body: await request.text() });
    return withPublicCors(new Response(downstream.body, { status: downstream.status, headers: downstream.headers }));
  } catch {
    return withPublicCors(Response.json({ error: "temporarily_unavailable" }, { status: 503 }));
  }
}

/** The console's routes: forwarded to identity-worker with the signed-in user. */
export async function handleMcpOauthSession(request: Request, env: Env, requestId: string, pathname: string): Promise<Response> {
  if (!env.IDENTITY_WORKER) return errorResponse("internal_error", "Authentication service unavailable", 503, requestId);
  const actor = await resolveActor(request, env, requestId);
  if ("error" in actor) return actor.error;
  if (actor.subjectType !== "user") return errorResponse("forbidden", "Only a signed-in user can manage MCP connections.", 403, requestId);
  const headers = new Headers({
    "x-request-id": requestId,
    "x-actor-subject-id": actor.subjectId,
    "x-actor-subject-type": actor.subjectType,
    "x-actor-email": actor.email,
  });
  const type = request.headers.get("content-type");
  if (type) headers.set("content-type", type);
  const search = new URL(request.url).search;
  const init: RequestInit = { method: request.method, headers };
  if (request.method === "POST") init.body = await request.text();
  try {
    const downstream = await env.IDENTITY_WORKER.fetch(`https://identity.internal${pathname}${search}`, init);
    return new Response(downstream.body, { status: downstream.status, headers: downstream.headers });
  } catch {
    return errorResponse("internal_error", "Authentication service unavailable", 503, requestId);
  }
}
