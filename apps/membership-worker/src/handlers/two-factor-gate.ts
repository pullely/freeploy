// Derived from coollabsio/coolify@91b7e3e:app/Http/Middleware/RequireTeamTwoFactor.php (Apache-2.0), modified.
//
// DP-265: whether a signed-in user must configure two-factor authentication before using a team — for api-edge's
// gate on every request of a session in an org. Service-binding only, never routed by api-edge:
//
//   POST /v1/internal/membership/two-factor-gate   { orgId, subjectId }  → { required, confirmed, blocked }
//
// orgId is the organization's public org_ id (the path's) or its uuid; subjectId the user's usr_ id. `blocked` is
// RequireTeamTwoFactor's test: the team requires it (read from the database, as Coolify does: a session can hold a
// team from before the change), the user is an active member of it, and has no confirmed two-factor authentication.
// A user who is no member is not blocked here: the worker that answers refuses them. Nothing is changed.
import type { Env } from "../env.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { uuidFromPublicId } from "@saas/db/ids";
import { findTwoFactorGate } from "@saas/db/membership";
import { successResponse, errorResponse, methodNotAllowed } from "../http.js";

export const TWO_FACTOR_GATE_PATH = "/v1/internal/membership/two-factor-gate";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TwoFactorGateDeps {
  db?: SqlExecutor;
}

export async function handleTwoFactorGate(request: Request, env: Env, requestId: string, deps: TwoFactorGateDeps = {}): Promise<Response> {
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
  const subjectId = typeof body.subjectId === "string" ? body.subjectId : "";
  // An org or user id of another shape names nobody: nothing to enforce.
  if (!orgId || !uuidFromPublicId(subjectId, "usr")) return successResponse({ required: false, confirmed: false, blocked: false }, requestId);
  const owned = deps.db ? null : createSqlExecutor(env.PLATFORM_DB!);
  try {
    // DP-263: in a transaction, so Hyperdrive's query cache never answers it (a team that starts requiring two-factor
    // authentication is enforced at once here; api-edge's own copy of a "not blocked" is the one bound, for reads).
    const facts = deps.db ? await findTwoFactorGate(deps.db, orgId, subjectId) : await owned!.transaction((tx) => findTwoFactorGate(tx, orgId, subjectId));
    if (!facts) return successResponse({ required: false, confirmed: false, blocked: false }, requestId);
    return successResponse({ required: facts.required, confirmed: facts.confirmed, blocked: facts.required && facts.member && !facts.confirmed }, requestId);
  } catch {
    return errorResponse("internal_error", "Failed to read the team's two-factor requirement", 503, requestId);
  } finally {
    if (owned) await owned.dispose();
  }
}
