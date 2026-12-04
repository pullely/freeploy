// Derived from coollabsio/coolify@91b7e3e:resources/views/components/modal-confirmation.blade.php (the password
// step), resources/views/livewire/security/private-key/partials/key-field.blade.php (reveal()) and
// bootstrap/helpers/shared.php (verifyPasswordConfirmation) (Apache-2.0), modified.
//
// DP-243, DP-244: Coolify sends the password with the action and checks it there. In Freeploy the password goes to
// identity (POST /v1/auth/password/confirm, which confirms the session for 3 hours, as Fortify's password.confirm),
// then the action runs; deploy-core asks identity whether the session holds that confirmation and answers 423
// `password_confirmation_required` when it does not. Whether the step can be left out
// (shouldSkipPasswordConfirmation()) comes from GET /v1/organizations/{org}/deploy/password-confirmation.
import type { ApiError } from "./api";

export const PASSWORD_CONFIRM_PATH = "/v1/auth/password/confirm";

export const PASSWORD_MESSAGES = {
  /** verifyPasswordConfirmation()'s error. */
  incorrect: "The provided password is incorrect.",
  /** modal-confirmation's validatePassword(). */
  required: "Password is required.",
};

/** The console's question: shouldSkipPasswordConfirmation() for this session. */
export function passwordConfirmationPath(orgId: string): string {
  return `/v1/organizations/${orgId}/deploy/password-confirmation`;
}

/** The org's deploy base (`/v1/organizations/{org}/deploy/…`) → the question's path; null for another path. */
export function passwordConfirmationPathFor(deployPath: string): string | null {
  const m = /^\/v1\/organizations\/([^/]+)\/deploy(\/|$)/.exec(deployPath);
  return m ? passwordConfirmationPath(m[1]!) : null;
}

/** An action answered that the session must confirm its password first. */
export function isPasswordConfirmationRequired(error: Pick<ApiError, "status">): boolean {
  return error.status === 423;
}

/** identity's refusal of a password, in Coolify's words: a wrong password is verifyPasswordConfirmation()'s error. */
export function confirmPasswordError(error: Pick<ApiError, "status" | "messages">): string {
  if (error.status === 422) return PASSWORD_MESSAGES.incorrect;
  return error.messages[0] ?? "Something went wrong.";
}

/** modal-confirmation's finalStep: 3 with a password step, else 2. */
export function finalStep(confirmWithPassword: boolean, skipPasswordConfirmation: boolean): 2 | 3 {
  return confirmWithPassword && !skipPasswordConfirmation ? 3 : 2;
}

/** $effectiveStep2ButtonText: without a password step, a "Continue" step 2 is the last and reads "Confirm". */
export function step2ButtonText(text: string, confirmWithPassword: boolean, skipPasswordConfirmation: boolean): string {
  return finalStep(confirmWithPassword, skipPasswordConfirmation) === 2 && text === "Continue" ? "Confirm" : text;
}

/** key-field's reveal(): ask for the password, or send the request (confirming a typed password first). */
export function revealNext(skipPassword: boolean, password: string): "ask" | "confirm-then-reveal" | "reveal" {
  if (!skipPassword && !password) return "ask";
  return password ? "confirm-then-reveal" : "reveal";
}

/**
 * DP-266: an action's refusal inside a password dialog: `{ passwordRequired: true }` for the 423 (the dialog asks
 * for the password again), else `show()` (the page's own error) and nothing.
 */
export function passwordRefusal(error: Pick<ApiError, "status">, show: () => void): { passwordRequired: true } | undefined {
  if (isPasswordConfirmationRequired(error)) return { passwordRequired: true };
  show();
  return undefined;
}
