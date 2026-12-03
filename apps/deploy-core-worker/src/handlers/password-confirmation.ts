// Derived from coollabsio/coolify@91b7e3e:resources/views/components/modal-confirmation.blade.php
// ($skipPasswordConfirmation = shouldSkipPasswordConfirmation()) and
// resources/views/livewire/security/private-key/partials/key-field.blade.php (skipPassword) (Apache-2.0), modified.
//
// DP-243, DP-244: what Coolify's views compute when they render a password step:
//
//   GET /v1/organizations/{org}/deploy/password-confirmation   → { skip }
//
// skip is shouldSkipPasswordConfirmation() for the actor's session (see ../password-confirmation.ts): the console's
// confirmation dialogs leave out their password step, and the Private Key page reveals without asking, when it is
// true. The actions check it again themselves (423 without a confirmation).
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { authorizeDeploy } from "./cloud-tokens.js";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { passwordConfirmationDeps, shouldSkipPasswordConfirmation, type PasswordConfirmationDeps } from "../password-confirmation.js";

export const ORG_DEPLOY_PASSWORD_CONFIRMATION_RE = /^\/v1\/organizations\/([^/]+)\/deploy\/password-confirmation\/?$/;

export async function handlePasswordConfirmation(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  request: Request,
  deps: PasswordConfirmationDeps = passwordConfirmationDeps(env, requestId),
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, false);
  if (!auth.ok) return auth.response;
  try {
    return successResponse({ skip: await shouldSkipPasswordConfirmation(actor, deps) }, requestId);
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
