// Operator sign-in alert: one email to the addresses in LOGIN_ALERT_EMAIL on
// every successful sign-in (password, 2FA, passkey, magic link, OAuth, and the
// session a new registration starts). Off when LOGIN_ALERT_EMAIL is unset.
//
// It never slows or breaks a sign-in: the send runs after the response
// (waitUntil), and enqueueNotification never throws; anything else is caught.
import { enqueueNotification, buildIdempotencyKey } from "@saas/notifications-client";
import type { Env } from "./env.js";
import { extractRequestContext } from "./request-context.js";
import { inBackground } from "./background.js";

const SYSTEM_ORG_ID = "00000000-0000-0000-0000-000000000000";
export const LOGIN_ALERT_TEMPLATE = "auth.login_alert";

export interface LoginAlertDeps {
  enqueue?: typeof enqueueNotification;
  now?: () => Date;
}

/** Comma-separated LOGIN_ALERT_EMAIL, trimmed, empties dropped. */
export function loginAlertRecipients(env: Pick<Env, "LOGIN_ALERT_EMAIL">): string[] {
  return (env.LOGIN_ALERT_EMAIL ?? "")
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a.includes("@"));
}

/** Send the alert for one sign-in, then return the promise (already handed to waitUntil). */
export function sendLoginAlert(
  env: Env,
  request: Request,
  requestId: string,
  user: { id: string; email: string; displayName?: string | null },
  method: string,
  deps: LoginAlertDeps = {},
): Promise<void> {
  const recipients = loginAlertRecipients(env);
  if (recipients.length === 0) return Promise.resolve();
  const work = (async () => {
    const ctx = extractRequestContext(request, requestId);
    const enqueue = deps.enqueue ?? enqueueNotification;
    const at = (deps.now?.() ?? new Date()).toISOString();
    const loginId = crypto.randomUUID();
    for (const address of recipients) {
      try {
        await enqueue(
          env,
          { internalActor: "identity-worker", actorSubjectType: "system", actorSubjectId: "identity-worker", requestId },
          {
            orgId: SYSTEM_ORG_ID,
            category: "security",
            templateKey: LOGIN_ALERT_TEMPLATE,
            templateData: {
              email: user.email,
              userId: user.id,
              displayName: user.displayName ?? null,
              method,
              at,
              ip: ctx.ip ?? null,
              userAgent: ctx.userAgent ?? null,
              environment: env.ENVIRONMENT ?? null,
            },
            recipient: { channel: "email", address },
            idempotencyKey: buildIdempotencyKey(LOGIN_ALERT_TEMPLATE, loginId, String(recipients.indexOf(address))),
            correlationId: requestId,
          },
        );
      } catch {
        // Best-effort: one failed address never stops the next, or the sign-in.
      }
    }
  })().catch(() => undefined);
  inBackground(work);
  return work;
}
