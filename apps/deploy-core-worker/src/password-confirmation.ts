// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/shared.php (shouldSkipPasswordConfirmation,
// hasRecentPasswordConfirmation, verifyPasswordConfirmation) and app/Models/User.php (requiresPasswordConfirmation)
// (Apache-2.0), modified.
//
// DP-243, DP-244: Coolify asks for the account password before it reveals a private key (Show::revealPrivateKey),
// removes an additional server of an application (Destination::removeServer) or deletes a server (Server\Delete),
// unless shouldSkipPasswordConfirmation(): the instance's "disable two-step confirmation", a user who has no password
// or signs in with OAuth, or a password confirmed by the session in the last 3 hours (Fortify's password_timeout).
//
// The password stays with identity-worker: the console confirms it there (POST /v1/auth/password/confirm, which
// stamps the session for 3 hours), and deploy-core-worker asks identity over IDENTITY_WORKER whether the actor's
// session (`x-actor-session`, which api-edge forwards since DP-235) holds that stamp — three booleans, never a hash.
// An action without one answers 423 `password_confirmation_required`; the console then asks for the password,
// confirms it and repeats the action. A request without a sign-in session (an API token) cannot confirm one.
import type { Env } from "./env.js";
import type { ActorContext } from "./router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { asPlatformAdmin, readPlatformSettings } from "@saas/db/deploy";
import { errorResponse } from "./http.js";

export const PASSWORD_CONFIRMATION_MESSAGES = {
  /** verifyPasswordConfirmation()'s error; the console shows it when identity refuses the password. */
  incorrect: "The provided password is incorrect.",
  /** Fortify's password.confirm answer (identity's 423). */
  required: "Password confirmation required.",
};

/** The error code of the 423 the console recognizes. */
export const PASSWORD_CONFIRMATION_REQUIRED = "password_confirmation_required";

/** What identity says of a session (GET /v1/internal/sessions/{ses}/password-confirmation). */
export interface SessionPasswordConfirmation {
  active: boolean;
  /** User::requiresPasswordConfirmation(). */
  required: boolean;
  /** hasRecentPasswordConfirmation(). */
  confirmed: boolean;
}

/** The questions shouldSkipPasswordConfirmation() asks; replaceable for tests. */
export interface PasswordConfirmationDeps {
  /** InstanceSettings::get()->disable_two_step_confirmation. */
  twoStepConfirmationDisabled(): Promise<boolean>;
  session(sessionId: string): Promise<SessionPasswordConfirmation>;
}

/** A question that could not be answered (identity unbound or failing, no database): an outage, never a yes. */
export class PasswordConfirmationUnanswered extends Error {}

/** shouldSkipPasswordConfirmation() for the actor's session. */
export async function shouldSkipPasswordConfirmation(actor: ActorContext, deps: PasswordConfirmationDeps): Promise<boolean> {
  if (await deps.twoStepConfirmationDisabled()) return true;
  if (!actor.sessionId) return false;
  const s = await deps.session(actor.sessionId);
  if (!s.active) return false;
  if (!s.required) return true;
  return s.confirmed;
}

/** The questions over the worker's database and its IDENTITY_WORKER binding. */
export function passwordConfirmationDeps(env: Env, requestId: string): PasswordConfirmationDeps {
  return {
    async twoStepConfirmationDisabled() {
      if (!env.PLATFORM_DB) throw new PasswordConfirmationUnanswered("no database");
      const db = createSqlExecutor(env.PLATFORM_DB);
      try {
        return (await asPlatformAdmin(db, (tx) => readPlatformSettings(tx))).disable_two_step_confirmation === true;
      } finally {
        await db.dispose();
      }
    },
    async session(sessionId) {
      if (!env.IDENTITY_WORKER) throw new PasswordConfirmationUnanswered("identity is not bound");
      const res = await env.IDENTITY_WORKER.fetch(`http://identity-worker/v1/internal/sessions/${encodeURIComponent(sessionId)}/password-confirmation`, {
        headers: { "x-request-id": requestId },
      });
      if (!res.ok) throw new PasswordConfirmationUnanswered(`identity answered ${res.status}`);
      const data = ((await res.json()) as { data?: Partial<SessionPasswordConfirmation> }).data;
      if (typeof data?.active !== "boolean" || typeof data.required !== "boolean" || typeof data.confirmed !== "boolean") {
        throw new PasswordConfirmationUnanswered("identity's answer is incomplete");
      }
      return { active: data.active, required: data.required, confirmed: data.confirmed };
    },
  };
}

/**
 * `Cache-Control: no-store`: api-edge keeps no idempotent replay of it — neither a revealed secret nor a 423 that a
 * retry after the confirmation must not get back.
 */
export function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

/** 423: the action waits for a password confirmation. */
export function passwordConfirmationRequired(requestId: string): Response {
  return noStore(errorResponse(PASSWORD_CONFIRMATION_REQUIRED, PASSWORD_CONFIRMATION_MESSAGES.required, 423, requestId));
}

/**
 * verifyPasswordConfirmation() before an action: null to go on; else the answer — 423 without a confirmation, 503
 * when the question could not be answered.
 */
export async function requirePasswordConfirmation(actor: ActorContext, requestId: string, deps: PasswordConfirmationDeps): Promise<Response | null> {
  try {
    if (await shouldSkipPasswordConfirmation(actor, deps)) return null;
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
  return passwordConfirmationRequired(requestId);
}

const U = "[^/]+";
const ID = "\\d{1,18}";

/** One console route whose Livewire action calls verifyPasswordConfirmation() (DP-266). */
export interface PasswordConfirmedRoute {
  method: string;
  /** Matched against the path below the org's /deploy/. */
  pattern: RegExp;
  /** The Livewire action Coolify checks the password in. */
  coolify: string;
}

/**
 * DP-266: the console's routes of the other actions whose Livewire method calls verifyPasswordConfirmation() — the
 * dialogs that ask for the password (<x-modal-confirmation> without :confirmWithPassword="false") and whose action
 * checks it. route() asks before it dispatches, so the answer depends on the path alone (never on whether the
 * resource exists or on the actor's rights). DP-243/244's three (Show::revealPrivateKey, Destination::removeServer,
 * Server\Delete::delete) ask in their handlers.
 */
export const PASSWORD_CONFIRMED_ROUTES: PasswordConfirmedRoute[] = [
  { method: "DELETE", pattern: new RegExp(`^applications/${U}$`), coolify: "Project\\Shared\\Danger::delete" },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}$`), coolify: "Project\\Shared\\Danger::delete" },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/danger$`), coolify: "Project\\Shared\\Danger::delete" },
  { method: "POST", pattern: new RegExp(`^databases/${U}/danger/flush$`), coolify: "Project\\Shared\\Danger::flush" },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/parts/${U}$`), coolify: "Project\\Service\\Index::deleteApplication / deleteDatabase" },
  { method: "DELETE", pattern: new RegExp(`^(?:applications|databases)/${U}/storages/volumes/${ID}$`), coolify: "Project\\Shared\\Storages\\All::delete" },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/storages/${U}/volumes/${ID}$`), coolify: "Project\\Shared\\Storages\\All::delete" },
  { method: "DELETE", pattern: new RegExp(`^(?:applications|databases)/${U}/storages/files/${ID}$`), coolify: "Project\\Service\\FileStorage::delete" },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/storages/${U}/files/${ID}$`), coolify: "Project\\Service\\FileStorage::delete" },
  { method: "DELETE", pattern: new RegExp(`^(?:databases/${U}|services/${U}/databases/${U})/backups/${U}$`), coolify: "Project\\Database\\BackupEdit::delete" },
  {
    method: "DELETE",
    pattern: new RegExp(`^databases/${U}/backups/${U}/executions/${U}$`),
    coolify: "Project\\Database\\BackupExecutions::deleteBackup / Backup\\ExecutionHistory::deleteExecution",
  },
  { method: "POST", pattern: new RegExp(`^(?:databases/${U}|services/${U}/databases/${U})/import$`), coolify: "Project\\Database\\ImportForm::runImport / restoreFromS3" },
  { method: "DELETE", pattern: new RegExp(`^(?:applications/${U}/backups|services/${U}/storage-backups)/${U}$`), coolify: "Project\\Shared\\Storages\\VolumeBackups::delete" },
  {
    method: "DELETE",
    pattern: new RegExp(`^(?:applications/${U}/backups|services/${U}/storage-backups)/${U}/executions/${ID}$`),
    coolify: "Project\\Shared\\Storages\\VolumeBackups::deleteBackup",
  },
  // DP-309: removing an environment's never-started duplicates is Danger::delete of each.
  { method: "POST", pattern: new RegExp(`^projects/${U}/environments/${U}/duplicates$`), coolify: "Project\\Shared\\Danger::delete" },
  { method: "POST", pattern: new RegExp(`^servers/${U}/security/terminal$`), coolify: "Server\\Security\\TerminalAccess::toggleTerminal" },
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/security/host-key/(?:trust|reset|check)$`),
    coolify: "Server\\Security\\HostKey::trustPendingKey / resetHostKey / setHostKeyCheckDisabled",
  },
];

/** The route of a console request (its path below /deploy/) that waits for a password confirmation, or null. */
export function passwordConfirmedRoute(method: string, path: string): PasswordConfirmedRoute | null {
  const p = path.replace(/^\/+|\/+$/g, "");
  return PASSWORD_CONFIRMED_ROUTES.find((r) => r.method === method && r.pattern.test(p)) ?? null;
}

/** Replaceable for tests: the questions route() asks for PASSWORD_CONFIRMED_ROUTES. */
export const passwordGate: { deps: (env: Env, requestId: string) => PasswordConfirmationDeps } = { deps: passwordConfirmationDeps };
