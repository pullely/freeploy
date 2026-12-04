import type { AuthorizationContextResponse, MembershipFact } from "@saas/contracts/policy";
import { contextAccessGrants } from "@saas/contracts/policy";
import { currentDeployAccess, setDeployAccessGrants, type DeployAccessScope } from "@saas/db/deploy";

export type MembershipContextResult =
  | { ok: true; memberships: MembershipFact[] }
  | { ok: false; reason: string };

/** DP-264: the authorization context of the request's own actor, read once per request (router.ts's access scope). */
const requestContexts = new WeakMap<DeployAccessScope, { key: string; result: Promise<MembershipContextResult> }>();

/**
 * membership-worker's authorization context: the subject's role facts in the org and (DP-264) its access_grants fact.
 * Inside the request's access scope (router.ts) for the same org, the grants it carries become the scope's — every
 * deploy query after it is confined to them — and the answer is kept for the rest of the request.
 */
export async function fetchAuthorizationContext(
  membershipWorker: Fetcher,
  subjectId: string,
  subjectType: string,
  orgId: string,
  requestId: string,
): Promise<MembershipContextResult> {
  const scope = currentDeployAccess();
  if (!scope || scope.orgId !== orgId) return readAuthorizationContext(membershipWorker, subjectId, subjectType, orgId, requestId);
  const key = `${subjectType}:${subjectId}`;
  const kept = requestContexts.get(scope);
  if (kept && kept.key === key) return kept.result;
  const result = readAuthorizationContext(membershipWorker, subjectId, subjectType, orgId, requestId).then((r) => {
    // Only the request's actor sets the grants: the scope is opened for it (router.ts), and nobody else is asked about.
    if (r.ok && scope.subject === key) setDeployAccessGrants(orgId, contextAccessGrants(r.memberships, orgId));
    return r;
  });
  if (scope.subject === key) requestContexts.set(scope, { key, result });
  return result;
}

async function readAuthorizationContext(
  membershipWorker: Fetcher,
  subjectId: string,
  subjectType: string,
  orgId: string,
  requestId: string,
): Promise<MembershipContextResult> {
  let response: Response;
  try {
    response = await membershipWorker.fetch(
      "http://membership-worker/v1/internal/membership/authorization-context",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": requestId,
        },
        body: JSON.stringify({
          subject: { type: subjectType, id: subjectId },
          orgId,
        }),
      },
    );
  } catch {
    return { ok: false, reason: "membership_unreachable" };
  }

  if (!response.ok) {
    return { ok: false, reason: `membership_status_${response.status}` };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, reason: "membership_bad_body" };
  }

  if (!parsed || typeof parsed !== "object" || !("data" in parsed)) {
    return { ok: false, reason: "membership_bad_body" };
  }

  const data = (parsed as { data: unknown }).data;
  if (!data || typeof data !== "object" || !("memberships" in data)) {
    return { ok: false, reason: "membership_bad_body" };
  }

  const typed = data as AuthorizationContextResponse;
  if (!Array.isArray(typed.memberships)) {
    return { ok: false, reason: "membership_bad_body" };
  }

  return { ok: true, memberships: typed.memberships };
}

/**
 * The org as membership-worker shows it to the user (GET /v1/organizations/{org}): Coolify's team in /api/v1's
 * answers (DP-78; identity-worker's teams read it the same way, DP-70). Null when it is not shown.
 */
export async function fetchOrganizationFacts(
  membershipWorker: Fetcher,
  orgPublicId: string,
  subjectId: string,
  subjectType: string,
  requestId: string,
): Promise<{ id: string; name: string; createdAt: string } | null> {
  try {
    const res = await membershipWorker.fetch(`http://membership-worker/v1/organizations/${encodeURIComponent(orgPublicId)}`, {
      headers: { "x-request-id": requestId, "x-actor-subject-id": subjectId, "x-actor-subject-type": subjectType },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { organization?: { id?: unknown; name?: unknown; createdAt?: unknown } } };
    const org = body.data?.organization;
    if (!org || typeof org.id !== "string" || typeof org.name !== "string" || typeof org.createdAt !== "string") return null;
    return { id: org.id, name: org.name, createdAt: org.createdAt };
  } catch {
    return null;
  }
}

/**
 * DP-156: the team's is_build_server_fallback_enabled, which a deployment reads when no build server is usable — from
 * membership-worker's internal route, as the deployment Workflow runs without a user. A failure to read it throws: the
 * deployment fails rather than build where the team may not allow it.
 */
export async function fetchTeamBuildServerFallback(membershipWorker: Fetcher | undefined, orgId: string): Promise<boolean> {
  if (!membershipWorker) throw new Error("A deployment needs MEMBERSHIP_WORKER for the team's build server fallback.");
  const res = await membershipWorker.fetch("http://membership-worker/v1/internal/membership/team-build-settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orgId }),
  });
  if (!res.ok) throw new Error(`membership-worker answered ${res.status} for the team's build server fallback.`);
  const body = (await res.json()) as { data?: { isBuildServerFallbackEnabled?: unknown } };
  return body.data?.isBuildServerFallbackEnabled !== false;
}
