import type { AuthorizationContextResponse, MembershipFact } from "@saas/contracts/policy";
import { contextAccessGrants } from "@saas/contracts/policy";
import { currentDeployAccess, setDeployAccessGrants, type DeployAccessScope } from "@saas/db/deploy";
import { currentTimingSink, recordTiming, timed } from "@saas/db/hyperdrive";
import { importServerTiming } from "@saas/contracts/timing";
import { factsColoCache } from "./facts-colo-cache.js";

export type MembershipContextResult =
  | { ok: true; memberships: MembershipFact[] }
  | { ok: false; reason: string };

/**
 * DP-264: the authorization context of the request's own actor, read once per request (router.ts's access scope).
 * DP-261: `fresh` — whether it came from membership-worker during this request (a write's) or may be the isolate's
 * copy (a read's); a call that needs a fresh answer never takes a kept copy. Kept per access scope, which is the
 * request's own: nothing is shared between requests but the isolate's copy of the facts below.
 */
const requestContexts = new WeakMap<DeployAccessScope, { key: string; fresh: boolean; result: Promise<MembershipContextResult> }>();

/**
 * DP-260: how long a read may rest on membership facts this isolate already fetched — the role facts and (DP-264) the
 * access_grants fact, which travel together. A removed member, a lost role or a narrowed grant can keep *reading* for
 * at most this long on an isolate that holds the facts; a write (and the terminal's check) always asks
 * membership-worker, and its answer replaces the isolate's copy. There is no cross-isolate invalidation: the TTL is
 * the bound.
 */
export const MEMBERSHIP_FACTS_TTL_MS = 30_000;
const FACTS_MAX_ENTRIES = 2000;

interface CachedFacts {
  memberships: MembershipFact[];
  exp: number;
}

const factsCache = new Map<string, CachedFacts>();

let factsCaching = true;

/** For tests: forget the isolate's facts, and (with `enabled`) turn answering reads from them on or off. */
export function clearMembershipFactsCache(enabled = factsCaching): void {
  factsCache.clear();
  factsCaching = enabled;
}

export interface AuthorizationContextOptions {
  /** Whether a fresh copy of the facts may answer (reads only; DP-260). False by default: ask membership-worker. */
  cached?: boolean;
  /** Epoch milliseconds; replaceable for tests. */
  now?: () => number;
}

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
  options: AuthorizationContextOptions = {},
): Promise<MembershipContextResult> {
  const scope = currentDeployAccess();
  if (!scope || scope.orgId !== orgId) return readFacts(membershipWorker, subjectId, subjectType, orgId, requestId, options);
  const key = `${subjectType}:${subjectId}`;
  const kept = requestContexts.get(scope);
  if (kept && kept.key === key && (kept.fresh || options.cached)) return kept.result;
  const result = readFacts(membershipWorker, subjectId, subjectType, orgId, requestId, options).then((r) => {
    // Only the request's actor sets the grants: the scope is opened for it (router.ts), and nobody else is asked about.
    if (r.ok && scope.subject === key) setDeployAccessGrants(orgId, contextAccessGrants(r.memberships, orgId));
    return r;
  });
  if (scope.subject === key) requestContexts.set(scope, { key, fresh: !options.cached, result });
  return result;
}

/** The facts: the isolate's copy for a read that allows it (DP-260), else membership-worker's answer, which replaces it. */
async function readFacts(
  membershipWorker: Fetcher,
  subjectId: string,
  subjectType: string,
  orgId: string,
  requestId: string,
  options: AuthorizationContextOptions,
): Promise<MembershipContextResult> {
  const now = options.now ?? Date.now;
  const key = `${subjectType}\u0000${subjectId}\u0000${orgId}`;
  if (options.cached && factsCaching) {
    const hit = factsCache.get(key);
    if (hit && hit.exp > now()) {
      recordTiming("mbr_hit", 0);
      return { ok: true, memberships: hit.memberships };
    }
    // DP-276: the data centre's copy, which keeps membership's stamp (facts-colo-cache.ts).
    const shared = await timed("mbr_colo", () => factsColoCache().get(key, now()));
    if (shared) {
      recordTiming("mbr_colo_hit", 0);
      rememberFacts(key, shared);
      return { ok: true, memberships: shared.memberships };
    }
  }
  // DP-274: the binding call as `mbr_call`, membership-worker's own entries as `mbr_…`.
  const result = await timed("mbr_call", () => readAuthorizationContext(membershipWorker, subjectId, subjectType, orgId, requestId));
  factsCache.delete(key);
  if (result.ok) {
    const entry = { memberships: result.memberships, exp: now() + MEMBERSHIP_FACTS_TTL_MS };
    rememberFacts(key, entry);
    // A fresh answer (a write's too) replaces the data centre's copy; a failure drops it.
    if (factsCaching) await timed("mbr_colo_put", () => factsColoCache().put(key, entry));
  } else if (factsCaching) {
    await factsColoCache().delete(key);
  }
  return result;
}

function rememberFacts(key: string, entry: CachedFacts): void {
  factsCache.delete(key);
  factsCache.set(key, entry);
  while (factsCache.size > FACTS_MAX_ENTRIES) factsCache.delete(factsCache.keys().next().value!);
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

  importServerTiming(currentTimingSink(), response.headers.get("server-timing"), "mbr_");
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
