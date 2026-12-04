// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/RequireTeamTwoFactor.php, app/Http/Kernel.php (the
// middleware is in the `web` group only) and bootstrap/helpers/subscriptions.php (allowedPathsForTwoFactorSetup)
// (Apache-2.0), modified.
//
// DP-265: a team that requires two-factor authentication refuses, at the request, a member who has not confirmed it.
// Coolify's middleware runs on every web request of a signed-in user whose current team requires it and answers a
// JSON request abort(403, 'Your team requires two-factor authentication. Configure it to continue.'), except on the
// pages that set it up. Freeploy's team is the org in the path, so the gate is every
// `/v1/organizations/{org}[/…]` request of a sign-in session; the setup, the sign-out, the profile and the org list
// are identity's `/v1/auth/*` and `/v1/organizations`, outside it, and stay reachable.
//
// Tokens follow Coolify's rule for tokens: its `api` middleware group (Sanctum tokens) has no RequireTeamTwoFactor,
// so neither Coolify's /api/v1 nor an API key (a non-session bearer) is gated. membership-worker decides
// (`/v1/internal/membership/two-factor-gate`: the team's flag read from the database, the membership, identity's
// confirmed two-factor); it failing refuses the request (503), as the middleware's own database read would.
import type { Env } from "./env.js";
import { errorResponse } from "./http.js";
import { resolveActor } from "./resolve-actor.js";

/** RequireTeamTwoFactor's abort(403, …). */
export const TWO_FACTOR_REQUIRED_MESSAGE = "Your team requires two-factor authentication. Configure it to continue.";

const ORG_SCOPED_RE = /^\/v1\/organizations\/([^/]+)(?:\/.*)?$/;
const SESSION_BEARER_RE = /^Bearer\s+sps_ses_/i;

/** The org of a request the gate covers: an org-scoped path of a sign-in session; null otherwise. */
export function twoFactorGateOrg(pathname: string, authorization: string | null): string | null {
  if (!SESSION_BEARER_RE.test(authorization ?? "")) return null;
  return pathname.match(ORG_SCOPED_RE)?.[1] ?? null;
}

/** Null to go on; Coolify's 403 when the team requires two-factor authentication the user has not confirmed. */
export async function twoFactorGate(request: Request, env: Env, requestId: string, pathname: string): Promise<Response | null> {
  const org = twoFactorGateOrg(pathname, request.headers.get("authorization"));
  if (!org || request.method === "OPTIONS") return null;
  // The session as every facade resolves it (cached); a failure is the facade's to answer.
  const actor = await resolveActor(request, env, requestId);
  if ("error" in actor || actor.subjectType !== "user") return null;
  if (!env.MEMBERSHIP_WORKER) return errorResponse("internal_error", "Membership service unavailable", 503, requestId);
  try {
    const res = await env.MEMBERSHIP_WORKER.fetch("https://membership.internal/v1/internal/membership/two-factor-gate", {
      method: "POST",
      headers: { "content-type": "application/json", "x-request-id": requestId },
      body: JSON.stringify({ orgId: org, subjectId: actor.subjectId }),
    });
    if (!res.ok) return errorResponse("internal_error", "Membership service unavailable", 503, requestId);
    const body = (await res.json()) as { data?: { blocked?: unknown } };
    if (body.data?.blocked === true) return errorResponse("two_factor_required", TWO_FACTOR_REQUIRED_MESSAGE, 403, requestId);
    return null;
  } catch {
    return errorResponse("internal_error", "Membership service unavailable", 503, requestId);
  }
}
