// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (throttleValidation, validationRateLimitSeconds,
// validationRateLimits, refundValidationAttempt), database/migrations/2026_10_23_090005_add_server_validation_limits_to_
// instance_settings_table.php and app/Livewire/Settings/Advanced.php (the server_validation_* defaults) (Apache-2.0),
// modified.
//
// The SSH validation rate limit (DP-127). Freeploy is multi-tenant and makes SSH logins to hosts its users type in, as
// Coolify Cloud does, so every step that opens an SSH connection because of a user action counts one attempt first:
// Check connection, Validate server (the page, the API's validate and instant_validate on create and update), Refresh
// server details and the connection check of a new private key. A connection that works gives its attempt back
// (refundValidationAttempt()), so only failed logins use up the limit. When a limit is reached the step does not run and
// answers Coolify's ThrottleRequestsException message (429, with Retry-After on the API).
//
// The limits (generous: a person fixing a server's SSH setup will not reach them; a script trying logins will):
//   - per server address (Coolify's per-IP key, `ip:<normalized address>`): 10 failed attempts per 10 minutes —
//     Coolify's defaults (server_validation_max_failures_per_ip 10, server_validation_rate_limit_seconds 600);
//   - per organization (Coolify's per-team key, `team`): 60 failed attempts per hour. Coolify's default is 30 per the
//     same 10 minutes; one hour bounds a tenant's sustained rate (60 an hour, not 180) while allowing a larger burst.
// Coolify keeps one window for both keys (an instance setting); here each key has its own, stored with its counter.
//
// Where it differs from Coolify:
// - Coolify limits only on Cloud (isCloud()); here the limit applies wherever the worker has the SSH executor
//   (env.SSH_SESSION) — without it nothing connects, and every step answers its 501 as before.
// - The counters are rows of deploy.server_validation_limits (750), confined to the org by row-level security: the
//   per-address counter is per org and address, where Coolify's per-IP counter is shared by every team.
// - The instance settings that tune the limit (Settings → Advanced) are not ported: the numbers are constants here.
import { hitServerValidationLimits, refundServerValidationLimits, serverValidationLimitReached, type ServerValidationLimit } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { normalizeServerIp } from "./ip.js";

/** The limits, by key: its maximum of failed attempts and its window, in seconds. */
export const SERVER_VALIDATION_LIMITS = {
  perAddress: { maxAttempts: 10, decaySeconds: 600 },
  perOrg: { maxAttempts: 60, decaySeconds: 3600 },
} as const;

/** ThrottleRequestsException's message in throttleValidation(). */
export const validationThrottledMessage = (seconds: number): string => `Too many server validations. Please try again in ${seconds} seconds.`;

/** throttleValidation()'s ThrottleRequestsException: the limit is reached; `seconds` is its Retry-After. */
export class ValidationThrottled extends Error {
  constructor(readonly seconds: number) {
    super(validationThrottledMessage(seconds));
  }
}

/** validationRateLimits(): the per-address and the per-organization counter, with their limits. */
export function validationRateLimits(ip: string | null | undefined): ServerValidationLimit[] {
  return [
    { key: "ip:" + normalizeServerIp(ip).toLowerCase(), ...SERVER_VALIDATION_LIMITS.perAddress },
    { key: "team", ...SERVER_VALIDATION_LIMITS.perOrg },
  ];
}

/** The SSH validation rate limit of one org. */
export interface ValidationLimiter {
  /** Server::throttleValidation(): throws ValidationThrottled when a limit is reached, else counts one attempt. */
  throttle(ip: string | null | undefined): Promise<void>;
  /** Server::refundValidationAttempt(): a connection that worked gives its attempt back. */
  refund(ip: string | null | undefined): Promise<void>;
}

/** The limiter over an org's transaction (withOrg()). `now` is the clock, replaceable for tests. */
export function sqlValidationLimiter(tx: SqlExecutor, now: () => Date = () => new Date()): ValidationLimiter {
  return {
    throttle: async (ip) => {
      const limits = validationRateLimits(ip);
      const at = now();
      const seconds = await serverValidationLimitReached(tx, limits, at);
      if (seconds !== null) throw new ValidationThrottled(seconds);
      await hitServerValidationLimits(tx, limits, at);
    },
    refund: async (ip) => {
      await refundServerValidationLimits(
        tx,
        validationRateLimits(ip).map((l) => l.key),
        now(),
      );
    },
  };
}
