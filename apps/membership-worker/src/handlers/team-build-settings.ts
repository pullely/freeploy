// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (selectBuildServer: the team's
// is_build_server_fallback_enabled) (Apache-2.0), modified.
//
// DP-156: whether a team's deployments may build on their own server when no build server is usable — for
// deploy-core-worker's deployment Workflow, which runs without a signed-in user. Service-binding only, never routed
// by api-edge:
//
//   POST /v1/internal/membership/team-build-settings   { orgId }  → { isBuildServerFallbackEnabled: boolean }
//
// orgId is the organization's uuid (deploy-core-worker's org) or its public org_ id. Nothing is changed.
import type { Env } from "../env.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { findTeamSettings } from "@saas/db/membership";
import { uuidFromPublicId } from "@saas/db/ids";
import { successResponse, errorResponse, methodNotAllowed } from "../http.js";

export const TEAM_BUILD_SETTINGS_PATH = "/v1/internal/membership/team-build-settings";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TeamBuildSettingsDeps {
  db?: SqlExecutor;
}

export async function handleTeamBuildSettings(request: Request, env: Env, requestId: string, deps: TeamBuildSettingsDeps = {}): Promise<Response> {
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
  const owned = deps.db ? null : createSqlExecutor(env.PLATFORM_DB!);
  try {
    const settings = await findTeamSettings(deps.db ?? owned!, orgId);
    if (!settings) return errorResponse("not_found", "Organization not found", 404, requestId);
    return successResponse({ isBuildServerFallbackEnabled: settings.isBuildServerFallbackEnabled }, requestId);
  } catch {
    return errorResponse("internal_error", "Failed to read the organization's settings", 503, requestId);
  } finally {
    if (owned) await owned.dispose();
  }
}
