// Derived from coollabsio/coolify@91b7e3e:routes/web.php (terminal.session.check: the `auth` middleware) and
// docker/coolify-terminal/terminal-utils.js (terminalSessionCheckResult: a 401 revokes the session) (Apache-2.0),
// modified.
//
// DP-235: whether a sign-in session is still live, for the terminal's 60-second check. Coolify's terminal server asks
// Coolify with the browser's session cookie, so a logout ends a running terminal within a minute. Here the terminal's
// Durable Object asks deploy-core-worker, which holds no token: it kept the session's public id (`ses_<hex>`, which
// api-edge took from the bearer the Terminal page was opened with) and asks identity over the service binding.
//
//   GET /v1/internal/sessions/{ses_<hex>}   → { active }   (deploy-core-worker only, over the service binding)
//
// active is false for a session that was revoked (logout, a password change), that expired, or that does not exist.
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { hexToUuid } from "@saas/db/ids";
import { errorResponse, successResponse } from "../http.js";

export const SESSION_STATUS_RE = /^\/v1\/internal\/sessions\/(ses_[0-9a-f]{32})$/;

/** Whether the session (its uuid) is neither revoked nor expired; replaceable for tests. */
export type SessionActive = (env: Env, sessionUuid: string) => Promise<boolean>;

export const sessionActiveInDb: SessionActive = async (env, sessionUuid) => {
  const executor = createSqlExecutor(env.PLATFORM_DB!);
  try {
    const r = await executor.execute<{ active: boolean }>(
      "SELECT (revoked_at IS NULL AND expires_at > now()) AS active FROM identity.sessions WHERE id = $1",
      [sessionUuid],
    );
    return r.rows[0]?.active === true;
  } finally {
    await executor.dispose();
  }
};

export async function handleSessionStatus(request: Request, env: Env, requestId: string, publicId: string, isActive: SessionActive = sessionActiveInDb): Promise<Response> {
  if (request.method !== "GET") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  const uuid = hexToUuid(publicId.slice(4));
  if (!uuid) return successResponse({ active: false }, requestId);
  if (isActive === sessionActiveInDb && !env.PLATFORM_DB) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  try {
    return successResponse({ active: await isActive(env, uuid) }, requestId);
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
