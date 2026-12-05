// Derived from coollabsio/coolify@91b7e3e:app/Http/Kernel.php (the global middleware and the `api` group),
// routes/api.php, app/Http/Middleware/{ThrottleFailedApiRequests,ApiAllowed,ApiIpAllowed,ApiAbility,
// ApiSensitiveData,EnsureTokenBelongsToCurrentTeamMember}.php, app/Http/Controllers/Api/OtherController.php
// (healthcheck, version), bootstrap/helpers/shared.php (checkIPAgainstAllowlist) and laravel/sanctum's
// CheckForAnyAbility (Apache-2.0 / MIT), modified.
//
// https://<edge>/api/* — Coolify's API, in the order Coolify's kernel runs it:
//
//   1. ThrottleFailedApiRequests (global): a blocked client gets 429 at once; a counted failure after the answer.
//   2. The route, or the fallback (Coolify's 404 shape) for everything Freeploy has not ported.
//   3. throttle:api (the `api` group): API_RATE_LIMIT a minute per user — the token's, which
//      $request->user() resolves — or per client IP without a valid token; its headers on every answer
//      except auth:sanctum's 401, which Laravel renders from an exception.
//   4. auth:sanctum: the bearer token ("<id>|<plain text>", or the plain text) — identity-worker resolves it
//      (once, before the throttle needs its user).
//   5. api.token.team: the token's user still belongs to its team, and the token has no more access than them.
//   6. ApiAllowed: API_ENABLED (Coolify's instance setting is_api_enabled) and API_ALLOWED_IPS (allowed_ips). The
//      instance routes (/disable, /mcp/*: DP-107) have ApiIpAllowed instead, before api.token.team, and no ApiAllowed.
//   7. api.sensitive, then api.ability:<ability> (root passes).
//   8. The worker that answers: identity-worker (teams), events-worker (audit events, DP-107), deploy-core-worker (the
//      rest), or the edge (version).
//
// The answers are Coolify's bodies byte for byte, never Freeploy's {error:{…}} envelope.
import type { Env } from "../env.js";
import { API_V1_HEADERS, COOLIFY_API, MCP_REST_BRIDGE_HEADER, coolifyText, type CoolifyAnswer } from "@saas/contracts/coolify-api";
import {
  API_FAILED_REQUEST_RATE_LIMIT_DEFAULT,
  API_HEALTH_RATE_LIMIT,
  API_RATE_LIMIT_DEFAULT,
  TOO_MANY_ATTEMPTS_BODY,
  durableLimiterStore,
  failedBlockedBody,
  isCountedFailure,
  limitFromEnv,
  memoryLimiterStore,
  throttleHeaders,
  type LimiterStore,
} from "./limiters.js";
import { matchApiRoute } from "./routes.js";
import { ipAllowed } from "./ip-allowlist.js";
import { writeEdgeAuditLine } from "./audit.js";

export function isApiV1Route(pathname: string): boolean {
  return pathname.startsWith("/api/");
}

/** What identity-worker's /v1/internal/api-tokens/resolve answers. */
export type Resolved =
  | { status: "unauthenticated" }
  | { status: "invalid_token"; userId: string }
  /** DP-340: the token's team and abilities, for its audit line (an older identity-worker answer has neither). */
  | { status: "exceeds_access"; userId: string; tokenNumber?: number; orgId?: string; abilities?: string[] }
  /** mcpEnabled: the team's MCP switch, answered when /mcp asks (freeploy-mcp-server). */
  | { status: "ok"; tokenNumber: number; orgId: string; userId: string; abilities: string[]; canReadSensitive: boolean; mcpEnabled?: boolean };
export type ResolvedOk = Extract<Resolved, { status: "ok" }>;

/**
 * freeploy-mcp-server: a request CallsRestApi::callRestApi() runs inside /mcp. The token is the /mcp request's (the
 * sub-request's user resolver is the original's); `mcp_rest_bridge` skips ApiAllowed's is_api_enabled check (not its IP
 * check), renames the api.* audit lines mcp.*, and is passed on to the worker (MCP_REST_BRIDGE_HEADER).
 */
export interface McpRestBridge {
  token: Resolved;
}

export interface ApiV1Deps {
  limiter?: LimiterStore;
  /** Unix seconds. */
  now?: () => number;
}

const isolateLimiter = memoryLimiterStore();

const toResponse = (a: CoolifyAnswer, extra?: Record<string, string>): Response =>
  new Response(a.body, { status: a.status, headers: { ...a.headers, ...extra } });

/** Request::bearerToken() */
function bearerToken(header: string | null): string | null {
  if (!header) return null;
  const at = header.lastIndexOf("Bearer ");
  if (at === -1) return null;
  const token = header.slice(at + 7);
  return token === "" ? null : token;
}

/** client_ip(): Cloudflare's CF-Connecting-IP (the edge is behind Cloudflare). */
function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "0.0.0.0";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function resolveToken(request: Request, env: Env, requestId: string, options?: { mcp?: boolean }): Promise<Resolved | null> {
  if (!env.IDENTITY_WORKER) return null;
  const headers = new Headers({ "x-request-id": requestId });
  const authorization = request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);
  try {
    const res = await env.IDENTITY_WORKER.fetch(`https://identity.internal/v1/internal/api-tokens/resolve${options?.mcp ? "?mcp=1" : ""}`, { method: "POST", headers });
    if (!res.ok) return null;
    return ((await res.json()) as { data: Resolved }).data;
  } catch {
    return null;
  }
}

const SERVICE_UNAVAILABLE: CoolifyAnswer = { status: 503, body: '{"message":"Service Unavailable"}', headers: { "content-type": "application/json" } };

async function forward(request: Request, env: Env, requestId: string, target: "identity" | "deploy" | "events", path: string, token: ResolvedOk, bridge: boolean): Promise<Response> {
  const worker = target === "identity" ? env.IDENTITY_WORKER : target === "events" ? env.EVENTS_WORKER : env.DEPLOY_CORE_WORKER;
  if (!worker) return toResponse(SERVICE_UNAVAILABLE);
  const url = new URL(request.url);
  const internal =
    target === "identity"
      ? `https://identity.internal/v1/internal/api-v1${path}`
      : target === "events"
        ? `https://events.internal/v1/internal/api-v1/${token.orgId}${path}`
        : `https://deploy-core.internal/v1/internal/api-v1/${token.orgId}${path}`;
  const headers = new Headers({
    "x-request-id": requestId,
    "x-actor-subject-id": token.userId,
    "x-actor-subject-type": "user",
    [API_V1_HEADERS.org]: token.orgId,
    [API_V1_HEADERS.user]: token.userId,
    [API_V1_HEADERS.abilities]: token.abilities.join(","),
    [API_V1_HEADERS.canReadSensitive]: token.canReadSensitive ? "1" : "0",
    [API_V1_HEADERS.tokenNumber]: String(token.tokenNumber),
  });
  if (bridge) headers.set(MCP_REST_BRIDGE_HEADER, "1");
  // DP-107: the public URL the request came to (Laravel's url()->current(): a paginator's links name it).
  if (target === "events") headers.set("x-api-v1-url", `${url.origin}${url.pathname}`);
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const init: RequestInit = { method: request.method, headers };
  // The bytes as they came (DP-148: a backup uploaded as multipart is binary, which text() would mangle).
  if (request.method !== "GET" && request.method !== "HEAD") init.body = await request.arrayBuffer();
  try {
    const res = await worker.fetch(internal + url.search, init);
    return new Response(res.body, { status: res.status, headers: res.headers });
  } catch {
    return toResponse(SERVICE_UNAVAILABLE);
  }
}

/** routes/api.php: Route::post('/sentinel/push') in the v1 prefix, without auth:sanctum (DP-178). */
export const SENTINEL_PUSH_PATH = "/api/v1/sentinel/push";
/** What SentinelController::push() reads: the token, Sentinel's version, the body's type. */
const SENTINEL_HEADERS = ["authorization", "content-type", "x-sentinel-version"];

/**
 * POST /api/v1/sentinel/push: throttle:api by the client's IP (Sentinel's token resolves to no user), then
 * deploy-core-worker's /v1/internal/sentinel/push with the headers it reads and the body as it came. Any other method
 * falls through to Coolify's fallback route (404).
 */
async function sentinelPush(request: Request, env: Env, requestId: string, limiter: LimiterStore, now: number, rateLimit: number, ip: string): Promise<Response> {
  const throttle = await limiter.throttle(`api:ip:${ip}`, rateLimit, now);
  if (!throttle.allowed) return new Response(TOO_MANY_ATTEMPTS_BODY, { status: 429, headers: { "content-type": "application/json", ...throttleHeaders(throttle) } });
  const rl = throttleHeaders(throttle);
  if (request.method.toUpperCase() !== "POST") return toResponse(COOLIFY_API.notFound(), rl);
  if (!env.DEPLOY_CORE_WORKER) return toResponse(SERVICE_UNAVAILABLE, rl);
  const headers = new Headers({ "x-request-id": requestId, "x-internal-caller": "api-edge" });
  for (const name of SENTINEL_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  try {
    const res = await env.DEPLOY_CORE_WORKER.fetch(`https://deploy-core.internal/v1/internal/sentinel/push`, { method: "POST", headers, body: await request.arrayBuffer() });
    const out = new Response(res.body, { status: res.status, headers: res.headers });
    for (const [k, v] of Object.entries(rl)) out.headers.set(k, v);
    return out;
  } catch {
    return toResponse(SERVICE_UNAVAILABLE, rl);
  }
}

/** Steps 2–8: the request inside ThrottleFailedApiRequests (or, from /mcp, the REST bridge's sub-request). */
async function handleRoute(request: Request, env: Env, requestId: string, limiter: LimiterStore, now: number, bridge?: McpRestBridge): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const ip = clientIp(request);
  const rateLimit = limitFromEnv(env.API_RATE_LIMIT, API_RATE_LIMIT_DEFAULT);
  // DP-178: Sentinel's push, outside the authenticated groups: its bearer is a Sentinel token, never a user's.
  if (path === SENTINEL_PUSH_PATH && !bridge) return sentinelPush(request, env, requestId, limiter, now, rateLimit, ip);
  // $request->user(): the token's user, resolved by Sanctum's guard; none without a valid token.
  const token = bridge ? bridge.token : bearerToken(request.headers.get("authorization")) === null ? ({ status: "unauthenticated" } as const) : await resolveToken(request, env, requestId);
  // auditLog(): a line of a request the REST bridge runs is an mcp.* line.
  const ev = <E extends string>(event: E): E => (bridge && event.startsWith("api.") ? (`mcp.${event.slice(4)}` as E) : event);
  if (!token) return toResponse(SERVICE_UNAVAILABLE);
  const method = request.method.toUpperCase();
  const health = (path === "/api/health" || path === "/api/v1/health") && (method === "GET" || method === "HEAD");
  const route = !health && path.startsWith("/api/v1/") ? matchApiRoute(method, path.slice("/api/v1".length)) : null;

  // auth:sanctum runs before throttle:api (Laravel's middleware priority): a request it refuses is not
  // counted, and its 401 (rendered from an exception) has none of the throttle's headers.
  if (route && token.status === "unauthenticated") {
    // DP-340: Handler::unauthenticated()'s line (audit.ts).
    await writeEdgeAuditLine(request, env, requestId, limiter, now, ip, { event: ev("api.auth.unauthenticated"), context: { reason: "Unauthenticated.", guards: ["sanctum"] }, orgId: null, userId: null });
    return toResponse(COOLIFY_API.unauthenticated());
  }

  const throttleKey = token.status === "unauthenticated" ? `api:ip:${ip}` : `api:user:${token.userId}`;
  // RateLimiter::for('api'): 1000 for the path 'api/health', API_RATE_LIMIT for everything else.
  const throttle = await limiter.throttle(throttleKey, path === "/api/health" ? API_HEALTH_RATE_LIMIT : rateLimit, now);
  if (!throttle.allowed) {
    return new Response(TOO_MANY_ATTEMPTS_BODY, { status: 429, headers: { "content-type": "application/json", ...throttleHeaders(throttle) } });
  }
  const rl = throttleHeaders(throttle);

  // OtherController::healthcheck, outside the authenticated groups.
  if (health) return toResponse(coolifyText("OK"), rl);
  if (!route || token.status === "unauthenticated") return toResponse(COOLIFY_API.notFound(), rl);
  // DP-107: api.ip.allowed (ApiIpAllowed) of the instance routes' group, before api.token.team (the same body as ApiAllowed's).
  if (route.instance && !ipAllowed(ip, env.API_ALLOWED_IPS)) return toResponse(COOLIFY_API.ipNotAllowed(), rl);
  // api.token.team
  if (token.status === "invalid_token") return toResponse(COOLIFY_API.invalidTokenTeam(), rl);
  if (token.status === "exceeds_access") {
    // DP-340: EnsureTokenBelongsToCurrentTeamMember's line, in the token's team.
    if (typeof token.orgId === "string" && typeof token.tokenNumber === "number") {
      await writeEdgeAuditLine(request, env, requestId, limiter, now, ip, { event: ev("api.auth.token_exceeds_access"), context: { token_id: token.tokenNumber, abilities: token.abilities ?? [] }, orgId: token.orgId, userId: token.userId });
    }
    return toResponse(COOLIFY_API.exceedsAccess(), rl);
  }
  // ApiAllowed (Freeploy is one hosted instance: the operator's variables are Coolify's instance settings); the instance
  // routes' group has none (DP-107).
  // MCP write tools run REST routes internally; MCP has its own enable switch (ApiAllowed's mcp_rest_bridge).
  if (!route.instance && env.API_ENABLED === "false" && !bridge) return toResponse(COOLIFY_API.apiDisabled(), rl);
  if (!route.instance && !ipAllowed(ip, env.API_ALLOWED_IPS)) return toResponse(COOLIFY_API.ipNotAllowed(), rl);
  // api.ability: root passes; else any one of the route's abilities.
  // DP-340: ApiAbility's catch of MissingAbilityException writes its line first (audit.ts).
  const abilityDenied = async (required: readonly string[]) => {
    await writeEdgeAuditLine(request, env, requestId, limiter, now, ip, { event: ev("api.auth.ability_denied"), context: { required_abilities: [...required], token_id: token.tokenNumber, reason: "Invalid ability provided." }, orgId: token.orgId, userId: token.userId });
    return toResponse(COOLIFY_API.missingAbilities(required), rl);
  };
  if (!token.abilities.includes("root") && !route.abilities.some((a) => token.abilities.includes(a) || token.abilities.includes("*"))) {
    return abilityDenied(route.abilities);
  }
  // A second api.ability middleware (DP-85: api.ability:write then api.ability:deploy): each in turn.
  for (const ability of route.alsoAbilities ?? []) {
    if (!token.abilities.includes("root") && !token.abilities.includes(ability) && !token.abilities.includes("*")) return abilityDenied([ability]);
  }

  if (route.target === "edge") return toResponse(coolifyText(COOLIFY_API.version), rl);
  const res = await forward(request, env, requestId, route.target, path.slice("/api/v1".length), token, bridge !== undefined);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(rl)) out.headers.set(k, v);
  return out;
}

/**
 * freeploy-mcp-server: CallsRestApi's sub-request through the route's own middleware (throttle:api, auth:sanctum with
 * the /mcp request's token, api.token.team, ApiAllowed without its is_api_enabled check, api.sensitive, api.ability),
 * without the global ThrottleFailedApiRequests, which a route pipeline does not run.
 */
export async function handleApiV1Bridge(request: Request, env: Env, requestId: string, token: Resolved, deps?: ApiV1Deps): Promise<Response> {
  const limiter = deps?.limiter ?? (env.RATE_LIMITER_DO ? durableLimiterStore(env.RATE_LIMITER_DO) : isolateLimiter);
  const now = (deps?.now ?? (() => Math.floor(Date.now() / 1000)))();
  return handleRoute(request, env, requestId, limiter, now, { token });
}

/** https://<edge>/api/* */
export async function handleApiV1(request: Request, env: Env, requestId: string, deps?: ApiV1Deps): Promise<Response> {
  const limiter = deps?.limiter ?? (env.RATE_LIMITER_DO ? durableLimiterStore(env.RATE_LIMITER_DO) : isolateLimiter);
  const now = (deps?.now ?? (() => Math.floor(Date.now() / 1000)))();
  const path = new URL(request.url).pathname;
  const failedLimit = limitFromEnv(env.API_FAILED_REQUEST_RATE_LIMIT, API_FAILED_REQUEST_RATE_LIMIT_DEFAULT);
  // ThrottleFailedApiRequests: off at 0, and never for the health checks.
  if (failedLimit <= 0 || path === "/api/health" || path === "/api/v1/health") return handleRoute(request, env, requestId, limiter, now);

  const bearer = bearerToken(request.headers.get("authorization"));
  const key = bearer ? `failed:token:${await sha256Hex(bearer)}` : `failed:ip:${clientIp(request)}`;
  const blockedFor = await limiter.failedBlockedFor(key, now);
  if (blockedFor > 0) {
    return new Response(failedBlockedBody(blockedFor), { status: 429, headers: { "content-type": "application/json", "retry-after": String(blockedFor) } });
  }
  const response = await handleRoute(request, env, requestId, limiter, now);
  if (isCountedFailure(response.status, bearer !== null)) {
    // The team's ApiTokenFailingNotification is not sent (DP-70's note).
    await limiter.failedRecord(key, failedLimit, now);
  }
  return response;
}
