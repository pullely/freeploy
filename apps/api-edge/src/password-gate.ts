// Derived from coollabsio/coolify@91b7e3e:app/Livewire/NavbarDeleteTeam.php (delete: verifyPasswordConfirmation),
// app/Livewire/Subscription/Actions.php (cancelAtPeriodEnd: shouldSkipPasswordConfirmation() || Hash::check) and
// bootstrap/helpers/shared.php (shouldSkipPasswordConfirmation) (Apache-2.0), modified.
//
// DP-321: the password check of the two console actions whose workers cannot ask identity themselves — Delete team
// (membership-worker, DELETE /v1/organizations/{org}/team) and the subscription's cancellation (billing-worker,
// POST /v1/organizations/{org}/billing/subscription/cancel). Binding identity-worker to either would grow the
// billing/membership/notifications/events loop (AGENTS.md; tests/config-worker deployment-config.test.ts), so the
// check runs here, before the request is forwarded, over a binding api-edge already has: deploy-core-worker's
// GET /v1/organizations/{org}/deploy/password-confirmation answers shouldSkipPasswordConfirmation() for the actor's
// sign-in session (the instance's "disable two-step confirmation", a user without a password, or a password the
// session confirmed with identity in the last 3 hours) — the same answer DP-243..DP-266's actions use. Without it the
// request is answered 423 `password_confirmation_required`, and the console's dialog asks for the password again.
import type { Env } from "./env.js";
import { errorResponse } from "./http.js";
import { sessionPublicIdOf } from "./deploy-facade.js";

/** One action that waits for a password confirmation: its method, its path, the org's public id in group 1. */
export interface PasswordConfirmedEdgeRoute {
  method: string;
  pattern: RegExp;
  /** The Livewire action Coolify checks the password in. */
  coolify: string;
}

export const PASSWORD_CONFIRMED_EDGE_ROUTES: readonly PasswordConfirmedEdgeRoute[] = [
  { method: "DELETE", pattern: /^\/v1\/organizations\/([^/]+)\/team$/, coolify: "NavbarDeleteTeam::delete" },
  { method: "POST", pattern: /^\/v1\/organizations\/([^/]+)\/billing\/subscription\/cancel$/, coolify: "Subscription\\Actions::cancelAtPeriodEnd" },
];

/** The org's public id of a request that waits for a password confirmation, or null. */
export function passwordConfirmedOrg(method: string, pathname: string): string | null {
  for (const route of PASSWORD_CONFIRMED_EDGE_ROUTES) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(pathname);
    if (m) return m[1]!;
  }
  return null;
}

/** The error code and message of deploy-core's 423 (password-confirmation.ts), which the console recognizes. */
export const PASSWORD_CONFIRMATION_REQUIRED = "password_confirmation_required";
export const PASSWORD_CONFIRMATION_REQUIRED_MESSAGE = "Password confirmation required.";

/** The actor as the facades forward it. */
export interface GateActor {
  subjectId: string;
  subjectType: string;
  email: string;
}

/**
 * verifyPasswordConfirmation() before the request is forwarded: null to go on; else the answer — 423 without a
 * confirmation (`Cache-Control: no-store`, so no idempotent replay keeps it), 503 when it cannot be asked.
 */
export async function requirePasswordConfirmationAtEdge(request: Request, env: Env, requestId: string, pathname: string, actor: GateActor): Promise<Response | null> {
  const org = passwordConfirmedOrg(request.method, pathname);
  if (org === null) return null;
  const unavailable = () => errorResponse("internal_error", "Service unavailable", 503, requestId);
  if (!env.DEPLOY_CORE_WORKER) return unavailable();
  const headers = new Headers();
  headers.set("x-request-id", requestId);
  headers.set("x-actor-subject-id", actor.subjectId);
  headers.set("x-actor-subject-type", actor.subjectType);
  headers.set("x-actor-email", actor.email);
  // The sign-in session's public id (never its secret): a request without one (an API key) cannot confirm a password.
  const sessionId = sessionPublicIdOf(request.headers.get("authorization"));
  if (actor.subjectType === "user" && sessionId) headers.set("x-actor-session", sessionId);
  let skip: unknown;
  try {
    const res = await env.DEPLOY_CORE_WORKER.fetch(`https://deploy-core.internal/v1/organizations/${org}/deploy/password-confirmation`, { method: "GET", headers });
    // An actor deploy-core does not let read the org (not a member) gets its refusal, as the worker would refuse it.
    if (res.status === 401 || res.status === 403 || res.status === 404) return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
    if (!res.ok) return unavailable();
    skip = ((await res.json()) as { data?: { skip?: unknown } }).data?.skip;
  } catch {
    return unavailable();
  }
  if (skip === true) return null;
  if (skip !== false) return unavailable();
  const refused = errorResponse(PASSWORD_CONFIRMATION_REQUIRED, PASSWORD_CONFIRMATION_REQUIRED_MESSAGE, 423, requestId);
  refused.headers.set("cache-control", "no-store");
  return refused;
}
