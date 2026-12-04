// DP-243, DP-244: the console's password step (Coolify's x-modal-confirmation step 3 and the Private Key page's
// reveal()), over identity's confirmation and deploy-core's 423.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  confirmPasswordError,
  finalStep,
  isPasswordConfirmationRequired,
  passwordConfirmationPath,
  passwordConfirmationPathFor,
  PASSWORD_CONFIRM_PATH,
  PASSWORD_MESSAGES,
  passwordRefusal,
  revealNext,
  step2ButtonText,
} from "../src/lib/password-confirmation.ts";

test("the paths: identity's confirmation and deploy-core's question for the org", () => {
  assert.equal(PASSWORD_CONFIRM_PATH, "/v1/auth/password/confirm");
  assert.equal(passwordConfirmationPath("org_1"), "/v1/organizations/org_1/deploy/password-confirmation");
  assert.equal(passwordConfirmationPathFor("/v1/organizations/org_1/deploy/private-keys"), "/v1/organizations/org_1/deploy/password-confirmation");
  assert.equal(passwordConfirmationPathFor("/v1/auth/session"), null);
});

test("a 423 asks for the password; identity's 422 reads as verifyPasswordConfirmation()'s error", () => {
  assert.equal(isPasswordConfirmationRequired({ status: 423 }), true);
  assert.equal(isPasswordConfirmationRequired({ status: 404 }), false);
  assert.equal(confirmPasswordError({ status: 422, messages: ["The provided password was incorrect."] }), "The provided password is incorrect.");
  assert.equal(confirmPasswordError({ status: 429, messages: ["Too many attempts."] }), "Too many attempts.");
  assert.equal(confirmPasswordError({ status: 0, messages: [] }), "Something went wrong.");
  assert.equal(PASSWORD_MESSAGES.required, "Password is required.");
});

test("modal-confirmation: step 3 only with a password to ask; a last step 2 reads Confirm", () => {
  assert.equal(finalStep(true, false), 3);
  assert.equal(finalStep(true, true), 2);
  assert.equal(finalStep(false, false), 2);
  assert.equal(step2ButtonText("Continue", true, false), "Continue");
  assert.equal(step2ButtonText("Continue", true, true), "Confirm");
  assert.equal(step2ButtonText("Delete private key", true, true), "Delete private key");
});

test("key-field reveal(): ask first unless skipped; a typed password is confirmed before the reveal", () => {
  assert.equal(revealNext(false, ""), "ask");
  assert.equal(revealNext(false, "secret"), "confirm-then-reveal");
  assert.equal(revealNext(true, ""), "reveal");
  assert.equal(revealNext(true, "secret"), "confirm-then-reveal");
});

test("DP-266: inside a password dialog, a 423 asks again and any other refusal is the page's own error", () => {
  let shown = 0;
  assert.deepEqual(passwordRefusal({ status: 423 }, () => shown++), { passwordRequired: true });
  assert.equal(shown, 0);
  assert.equal(passwordRefusal({ status: 422 }, () => shown++), undefined);
  assert.equal(shown, 1);
});
