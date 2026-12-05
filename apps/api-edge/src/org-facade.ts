import type { Env } from "./env.js";
import { errorResponse, withEdgeTimings } from "./http.js";
import { replayOrExecute } from "./idempotency.js";
import { resolveActor } from "./resolve-actor.js";
import { requirePasswordConfirmationAtEdge } from "./password-gate.js";
import { createTimings } from "@saas/contracts/timing";

const ORG_ROUTES: Record<string, string> = {
  "/v1/organizations": "POST|GET",
};

const ORG_ID_RE = /^\/v1\/organizations\/[^/]+$/;
const ORG_MEMBERS_RE = /^\/v1\/organizations\/[^/]+\/members$/;
const ORG_MEMBER_ID_RE = /^\/v1\/organizations\/[^/]+\/members\/[^/]+$/;
const ORG_INVITATIONS_ACCEPT_RE = /^\/v1\/organizations\/[^/]+\/invitations\/accept$/;
const ORG_INVITATIONS_RE = /^\/v1\/organizations\/[^/]+\/invitations$/;
const ORG_INVITATION_ID_RE = /^\/v1\/organizations\/[^/]+\/invitations\/[^/]+$/;
const ORG_API_KEYS_RE = /^\/v1\/organizations\/[^/]+\/api-keys$/;
const ORG_API_KEY_ID_RE = /^\/v1\/organizations\/[^/]+\/api-keys\/[^/]+$/;
// The deploy console's team pages (freeploy-coolify-parity DP-69), membership-worker's handlers/team.ts.
const ORG_TEAM_RE = /^\/v1\/organizations\/[^/]+\/team$/;
const ORG_TEAM_MEMBERS_RE = /^\/v1\/organizations\/[^/]+\/team\/members$/;
const ORG_TEAM_MEMBER_ID_RE = /^\/v1\/organizations\/[^/]+\/team\/members\/[^/]+$/;
// A member's access grants (DP-264): Team\Member\Access.
const ORG_TEAM_MEMBER_ACCESS_RE = /^\/v1\/organizations\/[^/]+\/team\/members\/[^/]+\/access$/;
const ORG_TEAM_INVITATIONS_RE = /^\/v1\/organizations\/[^/]+\/team\/invitations$/;
const ORG_TEAM_INVITATION_ID_RE = /^\/v1\/organizations\/[^/]+\/team\/invitations\/[^/]+$/;
const TEAM_INVITATION_RE = /^\/v1\/team-invitations\/[^/]+$/;
// The team's Danger Zone (DP-75): its state, and DELETE …/team.
const ORG_TEAM_DANGER_RE = /^\/v1\/organizations\/[^/]+\/team\/danger$/;
// The team avatar (DP-214): Team\Index::uploadAvatar and removeAvatar.
const ORG_TEAM_AVATAR_RE = /^\/v1\/organizations\/[^/]+\/team\/avatar$/;

/** The methods of each team route. */
const TEAM_ROUTES: Array<[RegExp, readonly string[]]> = [
  [ORG_TEAM_RE, ["GET", "PATCH", "DELETE"]],
  [ORG_TEAM_DANGER_RE, ["GET"]],
  [ORG_TEAM_AVATAR_RE, ["POST", "DELETE"]],
  [ORG_TEAM_MEMBERS_RE, ["GET"]],
  [ORG_TEAM_MEMBER_ID_RE, ["PATCH", "DELETE"]],
  [ORG_TEAM_MEMBER_ACCESS_RE, ["GET", "PATCH"]],
  [ORG_TEAM_INVITATIONS_RE, ["GET", "POST"]],
  [ORG_TEAM_INVITATION_ID_RE, ["DELETE"]],
  [TEAM_INVITATION_RE, ["GET", "POST"]],
];

function teamRouteMethods(pathname: string): readonly string[] | null {
  for (const [re, methods] of TEAM_ROUTES) if (re.test(pathname)) return methods;
  return null;
}
/** Keys & Tokens → API Tokens (DP-70): Coolify's tokens, kept by identity-worker. */
const ORG_API_TOKENS_RE = /^\/v1\/organizations\/[^/]+\/api-tokens(?:\/[^/]+)?$/;
const ORG_API_TOKENS_COLLECTION_RE = /^\/v1\/organizations\/[^/]+\/api-tokens$/;

const FORWARDED_HEADERS = [
  "content-type",
  "x-request-id",
  "traceparent",
  "idempotency-key",
];

export function isOrgRoute(pathname: string): boolean {
  return pathname in ORG_ROUTES || teamRouteMethods(pathname) !== null || ORG_ID_RE.test(pathname) || ORG_MEMBERS_RE.test(pathname) || ORG_MEMBER_ID_RE.test(pathname) || ORG_INVITATIONS_ACCEPT_RE.test(pathname) || ORG_INVITATIONS_RE.test(pathname) || ORG_INVITATION_ID_RE.test(pathname) || ORG_API_KEYS_RE.test(pathname) || ORG_API_KEY_ID_RE.test(pathname) || ORG_API_TOKENS_RE.test(pathname);
}

export async function handleOrgRoute(
  request: Request,
  env: Env,
  requestId: string,
  pathname: string,
): Promise<Response> {
  const allowedMethods = ORG_ROUTES[pathname];
  if (allowedMethods && !allowedMethods.includes(request.method)) {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  const teamMethods = teamRouteMethods(pathname);
  if (teamMethods && !teamMethods.includes(request.method)) {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_INVITATIONS_ACCEPT_RE.test(pathname) && request.method !== "POST") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_MEMBERS_RE.test(pathname) && request.method !== "GET") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_MEMBER_ID_RE.test(pathname) && request.method !== "PATCH" && request.method !== "DELETE") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_INVITATIONS_RE.test(pathname) && request.method !== "POST" && request.method !== "GET") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_INVITATION_ID_RE.test(pathname) && !ORG_INVITATIONS_ACCEPT_RE.test(pathname) && request.method !== "DELETE") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_API_KEYS_RE.test(pathname) && request.method !== "POST" && request.method !== "GET") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_API_KEY_ID_RE.test(pathname) && request.method !== "DELETE") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_API_TOKENS_RE.test(pathname) && !(ORG_API_TOKENS_COLLECTION_RE.test(pathname) ? ["GET", "POST"] : ["DELETE"]).includes(request.method)) {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  if (ORG_ID_RE.test(pathname) && !ORG_API_KEYS_RE.test(pathname) && !ORG_API_KEY_ID_RE.test(pathname) && request.method !== "GET") {
    return errorResponse("unsupported", "Method not allowed", 405, requestId);
  }

  return replayOrExecute(request, requestId, env, "org", async () => {

    if (!env.IDENTITY_WORKER) {
      return errorResponse(
        "internal_error",
        "Authentication service unavailable",
        503,
        requestId,
      );
    }

    if (!env.MEMBERSHIP_WORKER) {
      return errorResponse(
        "internal_error",
        "Membership service unavailable",
        503,
        requestId,
      );
    }

    const timings = createTimings();
    const endTotal = timings.start("edge_total");
    const sessionResult = await timings.measure("edge_auth", () => resolveActor(request, env, requestId));
    if ("error" in sessionResult) {
      return sessionResult.error;
    }
    // DP-321: Delete team waits for a password confirmation (NavbarDeleteTeam::delete), checked here (password-gate.ts).
    const gated = await requirePasswordConfirmationAtEdge(request, env, requestId, pathname, sessionResult);
    if (gated) return gated;

    const headers = new Headers();
    headers.set("x-request-id", requestId);
    headers.set("x-actor-subject-id", sessionResult.subjectId);
    headers.set("x-actor-subject-type", sessionResult.subjectType);
    headers.set("x-actor-email", sessionResult.email);
    if (sessionResult.orgId) {
    }
    for (const name of FORWARDED_HEADERS) {
      if (name === "x-request-id") continue;
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }

    const url = new URL(request.url);
    const isApiKeyRoute = ORG_API_KEYS_RE.test(pathname) || ORG_API_KEY_ID_RE.test(pathname) || ORG_API_TOKENS_RE.test(pathname);
    const targetWorker = isApiKeyRoute ? env.IDENTITY_WORKER! : env.MEMBERSHIP_WORKER!;
    const targetHost = isApiKeyRoute ? "https://identity.internal" : "https://membership.internal";
    const target = new URL(pathname + url.search, targetHost);

    const init: RequestInit = {
      method: request.method,
      headers,
    };

    if (request.method === "POST" || request.method === "PATCH") {
      init.body = request.body;
    }

    try {
      const downstream = await timings.measure("edge_downstream", () => targetWorker.fetch(target.toString(), init));
      const res =
        request.method === "GET" && ORG_API_TOKENS_COLLECTION_RE.test(pathname) && downstream.ok
          ? await withApiEnabled(downstream, env)
          : new Response(downstream.body, {
              status: downstream.status,
              headers: downstream.headers,
            });
      endTotal();
      return withEdgeTimings(res, requestId, "edge.org", timings);
    } catch {
      return errorResponse(
        "internal_error",
        "Membership service unavailable",
        503,
        requestId,
      );
    }
  });
}

/**
 * freeploy-mcp-server MC4: the API tokens page's <x-api-disabled-callout> reads instanceSettings()->is_api_enabled,
 * which in Freeploy is the edge's API_ENABLED (api-v1/index.ts, ApiAllowed). The list answers it as apiEnabled.
 */
async function withApiEnabled(downstream: Response, env: Env): Promise<Response> {
  const body = (await downstream.json().catch(() => null)) as { data?: Record<string, unknown> } | null;
  const headers = new Headers(downstream.headers);
  headers.delete("content-length");
  if (!body || typeof body.data !== "object" || body.data === null) return new Response(JSON.stringify(body), { status: downstream.status, headers });
  return new Response(JSON.stringify({ ...body, data: { ...body.data, apiEnabled: env.API_ENABLED !== "false" } }), { status: downstream.status, headers });
}
