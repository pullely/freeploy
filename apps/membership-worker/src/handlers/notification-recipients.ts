// Derived from coollabsio/coolify@91b7e3e:app/Models/Team.php::getRecipients() (Apache-2.0), modified.
//
// DP-152: who a team's email notifications go to — the email address of every active member — for
// deploy-core-worker's email channel. Service-binding only, never routed by api-edge:
//
//   POST /v1/internal/membership/notification-recipients   { orgId, roles? }  → { emails: string[] }
//
// orgId is the organization's uuid (deploy-core-worker's org) or its public org_ id. The caller is a
// worker sending a notification for the org; nothing is changed. Coolify filters the addresses with
// FILTER_VALIDATE_EMAIL; deploy-core-worker does the same with the list. DP-240: `roles` (e.g. ["admin",
// "owner"]) keeps the members holding one of those organization roles — TracksDeliveryFailures'
// `$this->team->members()->wherePivotIn('role', ['admin', 'owner'])`, the admins told that a channel was
// turned off.
import type { Env } from "../env.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { listTeamMembers } from "@saas/db/membership";
import { uuidFromPublicId } from "@saas/db/ids";
import { successResponse, errorResponse, methodNotAllowed } from "../http.js";

export const NOTIFICATION_RECIPIENTS_PATH = "/v1/internal/membership/notification-recipients";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface NotificationRecipientsDeps {
  db?: SqlExecutor;
}

export async function handleNotificationRecipients(request: Request, env: Env, requestId: string, deps: NotificationRecipientsDeps = {}): Promise<Response> {
  if (request.method !== "POST") return methodNotAllowed(requestId);
  if (!deps.db && !env.PLATFORM_DB) return errorResponse("internal_error", "Database not configured", 503, requestId);
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    return errorResponse("bad_request", "Invalid JSON body", 400, requestId);
  }
  const raw = typeof body.orgId === "string" ? body.orgId : "";
  const orgId = UUID_RE.test(raw) ? raw.toLowerCase() : uuidFromPublicId(raw, "org");
  if (!orgId) return errorResponse("not_found", "Organization not found", 404, requestId);
  let roles: string[] | null = null;
  if (body.roles !== undefined) {
    if (!Array.isArray(body.roles) || !body.roles.every((r) => typeof r === "string")) return errorResponse("bad_request", "roles must be a list of role names", 400, requestId);
    roles = body.roles as string[];
  }
  const owned = deps.db ? null : createSqlExecutor(env.PLATFORM_DB!);
  try {
    const members = await listTeamMembers(deps.db ?? owned!, orgId);
    const emails = members.flatMap((m) => (m.email && (roles === null || m.roles.some((r) => roles.includes(r))) ? [m.email] : []));
    return successResponse({ emails }, requestId);
  } catch {
    return errorResponse("internal_error", "Failed to read the organization's members", 503, requestId);
  } finally {
    if (owned) await owned.dispose();
  }
}
