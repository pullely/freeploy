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
import { createTwoFactorStore, type PasswordConfirmationState } from "@saas/db/identity";
import { PASSWORD_TIMEOUT_SECONDS } from "./two-factor.js";
import { errorResponse, successResponse } from "../http.js";

export const SESSION_STATUS_RE = /^\/v1\/internal\/sessions\/(ses_[0-9a-f]{32})$/;

/** Whether the session (its uuid) is neither revoked nor expired; replaceable for tests. */
export type SessionActive = (env: Env, sessionUuid: string) => Promise<boolean>;

export const sessionActiveInDb: SessionActive = async (env, sessionUuid) => {
  const executor = createSqlExecutor(env.PLATFORM_DB!);
  try {
    // DP-260: in a transaction, so Hyperdrive's query cache never answers it (the terminal's check must see a logout).
    const r = await executor.transaction((tx) =>
      tx.execute<{ active: boolean }>("SELECT (revoked_at IS NULL AND expires_at > now()) AS active FROM identity.sessions WHERE id = $1", [sessionUuid]),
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

// DP-243: whether the session holds a fresh password confirmation, for the actions Coolify guards with
// verifyPasswordConfirmation() (revealing a private key, removing an additional server, deleting a server).
// Coolify's shouldSkipPasswordConfirmation(): a user without a password or with an OAuth identity is never asked
// (User::requiresPasswordConfirmation()), and a session that confirmed its password (POST /v1/auth/password/confirm,
// Fortify's password.confirm) within config('auth.password_timeout') — 3 hours — is not asked again. The password and
// its hash never leave identity; deploy-core-worker learns three booleans.
//
//   GET /v1/internal/sessions/{ses_<hex>}/password-confirmation   → { active, required, confirmed }
//
// A session that does not exist answers { active: false, required: true, confirmed: false }.
export const PASSWORD_CONFIRMATION_RE = /^\/v1\/internal\/sessions\/(ses_[0-9a-f]{32})\/password-confirmation$/;

/** The session's facts (its uuid); replaceable for tests. */
export type PasswordConfirmationLookup = (env: Env, sessionUuid: string) => Promise<PasswordConfirmationState | null>;

export const passwordConfirmationInDb: PasswordConfirmationLookup = async (env, sessionUuid) => {
  const executor = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await createTwoFactorStore(executor).passwordConfirmationState(sessionUuid, PASSWORD_TIMEOUT_SECONDS);
  } finally {
    await executor.dispose();
  }
};

export async function handlePasswordConfirmationStatus(
  request: Request,
  env: Env,
  requestId: string,
  publicId: string,
  lookup: PasswordConfirmationLookup = passwordConfirmationInDb,
): Promise<Response> {
  if (request.method !== "GET") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  const none = { active: false, required: true, confirmed: false };
  const uuid = hexToUuid(publicId.slice(4));
  if (!uuid) return successResponse(none, requestId);
  if (lookup === passwordConfirmationInDb && !env.PLATFORM_DB) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  try {
    const state = await lookup(env, uuid);
    if (!state || !state.active) return successResponse(none, requestId);
    return successResponse({ active: true, required: state.required, confirmed: state.confirmed }, requestId);
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
