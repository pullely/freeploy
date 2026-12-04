import type { AuthorizationRequest, AuthorizationResponse, PolicySubject, MembershipFact, PolicyResource } from "@saas/contracts/policy";
import { recordTiming, timed } from "@saas/db/hyperdrive";

export interface AuthorizeResult {
  allow: boolean;
  /** Why a request was denied (policy's reason, or what failed on the way); for diagnostics only. */
  reason?: string;
}

/**
 * DP-260: policy-worker's decisions, remembered by the isolate. A decision is a pure function of what is sent (the
 * subject, the action, the resource and the membership facts), so the same question has the same answer: it is kept
 * by the whole question, facts included, and a change of role is a different question. Only well-formed decisions are
 * kept, never a failure to get one; platform actions (decided by policy-worker's PLATFORM_OPERATORS, not by the
 * question) are always asked.
 */
export const POLICY_DECISION_TTL_MS = 60_000;
const DECISIONS_MAX_ENTRIES = 5000;
const decisions = new Map<string, { result: AuthorizeResult; exp: number }>();

let decisionCaching = true;

/** For tests: forget the isolate's decisions, and (with `enabled`) turn keeping them on or off. */
export function clearPolicyDecisionCache(enabled = decisionCaching): void {
  decisions.clear();
  decisionCaching = enabled;
}

export async function authorizeViaPolicy(
  policyWorker: Fetcher,
  subjectId: string,
  subjectType: string,
  action: string,
  resource: PolicyResource,
  memberships: MembershipFact[],
  requestId: string,
  now: () => number = Date.now,
): Promise<AuthorizeResult> {
  const memo = decisionCaching && resource.kind !== "platform";
  const key = memo ? JSON.stringify([subjectType, subjectId, action, resource, memberships]) : "";
  if (memo) {
    const hit = decisions.get(key);
    if (hit && hit.exp > now()) {
      recordTiming("pol_hit", 0);
      return hit.result;
    }
  }
  // DP-274: the binding call as `pol_call` (policy-worker is pure: no database).
  const decided = await timed("pol_call", () => askPolicy(policyWorker, subjectId, subjectType, action, resource, memberships, requestId));
  if (memo && decided.decided) {
    decisions.delete(key);
    decisions.set(key, { result: decided.result, exp: now() + POLICY_DECISION_TTL_MS });
    while (decisions.size > DECISIONS_MAX_ENTRIES) decisions.delete(decisions.keys().next().value!);
  }
  return decided.result;
}

async function askPolicy(
  policyWorker: Fetcher,
  subjectId: string,
  subjectType: string,
  action: string,
  resource: PolicyResource,
  memberships: MembershipFact[],
  requestId: string,
): Promise<{ decided: boolean; result: AuthorizeResult }> {
  const undecided = (reason: string) => ({ decided: false, result: { allow: false, reason } });
  const subject: PolicySubject = {
    type: subjectType as PolicySubject["type"],
    id: subjectId,
  };

  const body: AuthorizationRequest = {
    subject,
    action,
    resource,
    context: { memberships },
  };

  let response: Response;
  try {
    response = await policyWorker.fetch(
      "http://policy-worker/v1/internal/policy/authorize",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-request-id": requestId,
        },
        body: JSON.stringify(body),
      },
    );
  } catch {
    return undecided("policy_unreachable");
  }

  if (!response.ok) {
    return undecided(`policy_status_${response.status}`);
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return undecided("policy_bad_body");
  }

  if (!parsed || typeof parsed !== "object" || !("data" in parsed)) {
    return undecided("policy_bad_body");
  }

  const data = (parsed as { data: unknown }).data;
  if (
    !data ||
    typeof data !== "object" ||
    !("allow" in data) ||
    typeof (data as AuthorizationResponse).allow !== "boolean"
  ) {
    return undecided("policy_bad_body");
  }

  const decision = data as AuthorizationResponse & { reason?: unknown };
  return { decided: true, result: decision.allow ? { allow: true } : { allow: false, reason: typeof decision.reason === "string" ? decision.reason : "denied" } };
}
