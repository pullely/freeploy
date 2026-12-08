// Derived from coollabsio/coolify@91b7e3e:routes/ai.php, app/Http/Middleware/{EnsureMcpEnabled,EnsureTeamMcpEnabled,
// ApiIpAllowed,EnsureTokenBelongsToCurrentTeamMember}.php, app/Exceptions/Handler.php (unauthenticated), and
// laravel/mcp@v1.2.0:src/Server/Registrar.php (web), src/Server/Middleware/{ValidateOrigin,ValidateMcpHeaders,
// AddWwwAuthenticateHeader}.php, src/Transport/HeaderValue.php (Apache-2.0 / MIT), modified.
//
// https://<edge>/mcp — Coolify's MCP server (freeploy-mcp-server), in the order Coolify's route runs it:
//
//   GET, DELETE   ValidateOrigin, then 405 with `Allow: POST` (stateless: no server-sent stream, no session).
//   POST          1. ValidateOrigin: a browser Origin that is not the instance's own (or localhost) is refused.
//                 2. ValidateMcpHeaders: a 2026-07-28 request's MCP-Protocol-Version, Mcp-Method and Mcp-Name headers
//                    match its body; an initialize-era request names a version `initialize` negotiates.
//                 3. AddWwwAuthenticateHeader: every 401 below carries `WWW-Authenticate: Bearer realm="mcp", …`.
//                 4. mcp.enabled: the instance switch (row 0's is_mcp_server_enabled, deploy-core-worker); off → 404.
//                 5. api.ip.allowed: API_ALLOWED_IPS against the client's address.
//                 6. auth:sanctum: the bearer, resolved by identity-worker (as /api/v1 resolves it).
//                 7. api.token.team: the user still belongs to the token's team, and the token has no more access than
//                    them (a JSON-RPC error answered with 200: MCP clients often read only those).
//                 8. mcp.team.enabled: the team's is_mcp_server_enabled (on by default); off → 403.
//                 9. CoolifyServer (registry.ts) through laravel/mcp's server (protocol.ts).
//
// Neither throttle:api nor ThrottleFailedApiRequests (which counts api/* only) runs for /mcp; ApiAllowed's
// is_api_enabled does not either (MCP works with the REST API off). The REST routes a tool runs have their own
// middleware (rest-bridge.ts).
import { COOLIFY_API, coolifyJson, obj, type CoolifyAnswer, type PhpValue } from "@saas/contracts/coolify-api";
import {
  INITIALIZE_SUPPORTED_VERSIONS,
  JSONRPC_ERROR,
  MCP_HEADER,
  MCP_PAGINATION_LENGTH,
  MCP_SERVER_INSTRUCTIONS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  MCP_TEAM_DISABLED_MESSAGE,
  META_KEY,
  SERVER_SUPPORTED_VERSIONS,
  toolListEntry,
  type McpTokenFacts,
} from "@saas/contracts/coolify-mcp";
import { resolveToken, type ApiV1Deps, type Resolved } from "../api-v1/index.js";
import { ipAllowed } from "../api-v1/ip-allowlist.js";
import { durableLimiterStore, memoryLimiterStore } from "../api-v1/limiters.js";
import { writeEdgeAuditLine } from "../api-v1/audit.js";
import { isAllowedOrigin } from "../cors.js";
import type { Env } from "../env.js";
import { handleMcpMessage, isLegacy, requestMeta, requestName, type McpServerContext } from "./protocol.js";
import { visibleTools } from "./registry.js";
import { edgeResources } from "./resources.js";
import { edgePrompts } from "./prompts.js";
import type { ToolCall } from "./tool-context.js";

import { protectedResourceMetadataUrl } from "./oauth.js";

export const MCP_PATH = "/mcp";

/** routes/ai.php: exactly /mcp. */
export function isMcpRoute(pathname: string): boolean {
  return pathname === MCP_PATH;
}

/** EnsureTokenBelongsToCurrentTeamMember::EXCEEDS_ACCESS_MESSAGE, answered to MCP clients as JSON-RPC error −32003. */
const EXCEEDS_ACCESS_MESSAGE = "This API token has more access than you have in this team. Revoke it and create a new token.";
const EXCEEDS_ACCESS_CODE = -32003;

export interface McpDeps extends ApiV1Deps {
  /** EnsureMcpEnabled's InstanceSettings::get()->is_mcp_server_enabled, and GithubApp::query()->exists(); null when they cannot be read. */
  instanceEnabled?: (env: Env, requestId: string) => Promise<InstanceMcpFacts | null>;
}

const isolateLimiter = memoryLimiterStore();

const toResponse = (a: CoolifyAnswer, extra?: Record<string, string>): Response => new Response(a.body, { status: a.status, headers: { ...a.headers, ...extra } });
const SERVICE_UNAVAILABLE: CoolifyAnswer = { status: 503, body: '{"message":"Service Unavailable"}', headers: { "content-type": "application/json" } };

/** What the instance answers for every request: the MCP switch, and whether a GitHub App exists (the GitHub tools' registration). */
export interface InstanceMcpFacts {
  enabled: boolean;
  githubAppExists: boolean;
}

/** deploy-core-worker's GET /v1/internal/mcp/enabled */
async function instanceMcpEnabled(env: Env, requestId: string): Promise<InstanceMcpFacts | null> {
  if (!env.DEPLOY_CORE_WORKER) return null;
  try {
    const res = await env.DEPLOY_CORE_WORKER.fetch("https://deploy-core.internal/v1/internal/mcp/enabled", { headers: { "x-request-id": requestId } });
    if (!res.ok) return null;
    const b = (await res.json()) as { enabled?: unknown; github_app_exists?: unknown };
    return { enabled: b.enabled === true, githubAppExists: b.github_app_exists === true };
  } catch {
    return null;
  }
}

/** ValidateOrigin::normalize(): scheme://host[:port], the default port dropped; null for anything but http(s). */
function normalizeOrigin(origin: string): string | null {
  try {
    const u = new URL(origin.trim().toLowerCase());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/** ValidateOrigin: no Origin, localhost, or the instance's own (app.url: the console and Coolify's UI, cors.ts). */
function originAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  const normalized = normalizeOrigin(origin);
  if (normalized === null) return false;
  const host = new URL(normalized).hostname;
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return true;
  return isAllowedOrigin(normalized, env);
}

const ORIGIN_FORBIDDEN = (): Response =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: JSONRPC_ERROR.INVALID_REQUEST, message: "Forbidden: The request origin is not allowed." } }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });

/** HeaderValue: a value outside printable ASCII travels as =?base64?…?=. */
const BASE64_PREFIX = "=?base64?";
const BASE64_SUFFIX = "?=";
const isBase64Header = (v: string) => v.startsWith(BASE64_PREFIX) && v.endsWith(BASE64_SUFFIX);
function fromHeader(header: string): string {
  if (!isBase64Header(header)) return header;
  try {
    const bin = atob(header.slice(BASE64_PREFIX.length, -BASE64_SUFFIX.length));
    return new TextDecoder("utf-8").decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return header;
  }
}
function headerString(value: string): string {
  if (!isBase64Header(value) && /^[\x21-\x7E]([\x20-\x7E\x09]*[\x21-\x7E])?$/.test(value)) return value;
  const bytes = new TextEncoder().encode(value);
  return `${BASE64_PREFIX}${btoa(String.fromCharCode(...bytes))}${BASE64_SUFFIX}`;
}
/** ValidateMcpHeaders::printable() */
const printable = (value: string): string => (/^[^\p{Cc}]*$/u.test(value) ? value : headerString(value));

/** ValidateMcpHeaders: an answer when the headers do not match the body, else null. */
function validateMcpHeaders(request: Request, raw: string): Response | null {
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.id === undefined || b.id === null || typeof b.method !== "string") return null;
  const params = typeof b.params === "object" && b.params !== null && !Array.isArray(b.params) ? (b.params as Record<string, unknown>) : {};
  const fail = (code: number, message: string, data?: Record<string, PhpValue>) =>
    toResponse(coolifyJson(obj({ jsonrpc: "2.0", id: b.id as string | number, error: obj({ code, message, ...(data ? { data: obj(data) } : {}) }) }), 400));

  if (isLegacy(params)) {
    const version = request.headers.get(MCP_HEADER.PROTOCOL_VERSION);
    if (version === null || version === "" || INITIALIZE_SUPPORTED_VERSIONS.includes(version)) return null;
    return fail(JSONRPC_ERROR.UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: [...INITIALIZE_SUPPORTED_VERSIONS], requested: printable(version) });
  }
  const mismatch = (header: string, expected: unknown, required: boolean, decode: boolean): string | null => {
    const value = request.headers.get(header);
    if (value === null || value === "") return required ? `Header mismatch: The [${header}] header is required.` : null;
    const headerValue = decode ? fromHeader(value) : value;
    if (typeof expected !== "string" || headerValue === expected) return null;
    return `Header mismatch: The [${header}] header value [${printable(headerValue)}] does not match the request body value [${expected}].`;
  };
  const name = requestName(b.method, params);
  const message =
    mismatch(MCP_HEADER.PROTOCOL_VERSION, requestMeta(params)?.[META_KEY.PROTOCOL_VERSION], true, false) ??
    mismatch(MCP_HEADER.METHOD, b.method, true, false) ??
    mismatch(MCP_HEADER.NAME, name.value, name.required, true);
  return message === null ? null : fail(JSONRPC_ERROR.HEADER_MISMATCH, message);
}

/**
 * AddWwwAuthenticateHeader, with freeploy-mcp-oauth's resource_metadata (RFC 9728 §5.1): an MCP client that gets
 * the 401 finds the authorization server there and signs the user in (mcp/oauth.ts).
 */
const withWwwAuthenticate = (r: Response, request: Request): Response => {
  if (r.status === 401) r.headers.set("www-authenticate", `Bearer realm="mcp", error="invalid_token", resource_metadata="${protectedResourceMetadataUrl(request)}"`);
  return r;
};

/** Laravel's 405 for a method the route does not have (MethodNotAllowedHttpException, rendered as JSON). */
function methodNotAllowed(method: string): Response {
  return toResponse(coolifyJson(obj({ message: `The ${method} method is not supported for route mcp. Supported methods: GET, HEAD, POST, DELETE.` }), 405), { allow: "GET, HEAD, POST, DELETE" });
}

/** The /mcp request's JSON-RPC id (`$request->input('id')`), or null. */
function inputId(raw: string): string | number | null {
  try {
    const b: unknown = JSON.parse(raw);
    if (typeof b === "object" && b !== null && !Array.isArray(b)) {
      const id = (b as Record<string, unknown>).id;
      if (typeof id === "string" || typeof id === "number") return id;
    }
  } catch {
    // not JSON
  }
  return null;
}

/** CoolifyServer::createContext() for the token. */
function serverContext(call: Omit<ToolCall, "visible">): McpServerContext {
  const visible = () => visibleTools(call.facts);
  const fullCall: ToolCall = { ...call, visible: () => new Set(visible().map((t) => t.def.name)) };
  return {
    supportedProtocolVersions: SERVER_SUPPORTED_VERSIONS,
    capabilities: { tools: { listChanged: false }, resources: { listChanged: false }, prompts: { listChanged: false } },
    serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    instructions: MCP_SERVER_INSTRUCTIONS,
    maxPaginationLength: MCP_PAGINATION_LENGTH,
    defaultPaginationLength: MCP_PAGINATION_LENGTH,
    tools: () =>
      visible().map((t) => ({
        name: t.def.name,
        toArray: () => toolListEntry(t.def, call.facts),
        handle: (args: Record<string, unknown>) => t.handle(args, fullCall),
      })),
    prompts: () => edgePrompts(),
    resources: () => edgeResources(fullCall),
  };
}

/** https://<edge>/mcp */
export async function handleMcp(request: Request, env: Env, requestId: string, deps?: McpDeps): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "DELETE") {
    if (!originAllowed(request, env)) return ORIGIN_FORBIDDEN();
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }
  if (method !== "POST") return methodNotAllowed(method);
  if (!originAllowed(request, env)) return ORIGIN_FORBIDDEN();

  const raw = await request.text();
  const headerError = validateMcpHeaders(request, raw);
  if (headerError) return headerError;

  return withWwwAuthenticate(await authenticated(request, env, requestId, raw, deps), request);
}

/** Steps 4–9. */
async function authenticated(request: Request, env: Env, requestId: string, raw: string, deps?: McpDeps): Promise<Response> {
  const instance = await (deps?.instanceEnabled ?? instanceMcpEnabled)(env, requestId);
  if (instance === null) return toResponse(SERVICE_UNAVAILABLE);
  // abort(404), rendered as JSON: the exception's (empty) message.
  if (!instance.enabled) return toResponse(coolifyJson(obj({ message: "" }), 404));

  const ip = request.headers.get("cf-connecting-ip") ?? "0.0.0.0";
  if (!ipAllowed(ip, env.API_ALLOWED_IPS)) return toResponse(COOLIFY_API.ipNotAllowed());

  const authorization = request.headers.get("authorization");
  const hasBearer = authorization !== null && authorization.lastIndexOf("Bearer ") !== -1 && authorization.slice(authorization.lastIndexOf("Bearer ") + 7) !== "";
  const token: Resolved | null = hasBearer ? await resolveToken(request, env, requestId, { mcp: true }) : { status: "unauthenticated" };
  if (token === null) return toResponse(SERVICE_UNAVAILABLE);
  // Handler::unauthenticated(): no audit line outside api/*.
  if (token.status === "unauthenticated") return toResponse(COOLIFY_API.unauthenticated());
  if (token.status === "invalid_token") return toResponse(COOLIFY_API.invalidTokenTeam());

  const limiter = deps?.limiter ?? (env.RATE_LIMITER_DO ? durableLimiterStore(env.RATE_LIMITER_DO) : isolateLimiter);
  const now = (deps?.now ?? (() => Math.floor(Date.now() / 1000)))();
  if (token.status === "exceeds_access") {
    if (typeof token.orgId === "string" && typeof token.tokenNumber === "number") {
      await writeEdgeAuditLine(request, env, requestId, limiter, now, ip, { event: "api.auth.token_exceeds_access", context: { token_id: token.tokenNumber, abilities: token.abilities ?? [] }, orgId: token.orgId, userId: token.userId });
    }
    return toResponse(coolifyJson(obj({ jsonrpc: "2.0", id: inputId(raw), error: obj({ code: EXCEEDS_ACCESS_CODE, message: EXCEEDS_ACCESS_MESSAGE }) }), 200));
  }
  // EnsureTeamMcpEnabled
  if (token.mcpEnabled !== true) return toResponse(coolifyJson(obj({ message: MCP_TEAM_DISABLED_MESSAGE }), 403));

  const facts: McpTokenFacts = { abilities: token.abilities, canReadSensitive: token.canReadSensitive, coversWholeTeam: true, githubAppExists: instance.githubAppExists };
  const answer = await handleMcpMessage(raw, serverContext({ request, env, requestId, token, facts, limiter, now, ip, ...(deps ? { deps } : {}) }));
  return new Response(answer.status === 202 ? null : answer.body, { status: answer.status, headers: answer.headers });
}
