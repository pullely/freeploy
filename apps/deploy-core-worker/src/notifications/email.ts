// Derived from coollabsio/coolify@91b7e3e:app/Notifications/Channels/EmailChannel.php, app/Models/Team.php::
// getRecipients(), app/Rules/SafeSmtpHost.php::connectionAddress() and bootstrap/helpers/notifications.php
// (mail_from_identity) (Apache-2.0), modified.
//
// DP-152/DP-158: one email, as EmailChannel::send() sends it, with the provider of the team's settings:
//   - use_instance_email_settings: the hosted email service — notifications-worker's Cloudflare Email from
//     Freeploy's sending domain (Coolify: the instance's own Resend or SMTP settings). One message per
//     recipient (notifications-worker's contract has one recipient), each with its own idempotency key, so a
//     retry does not send twice to whom it already reached. Never counted as the team's delivery failure.
//   - resend_enabled: the Resend API over fetch, every recipient in one message, as Coolify sends it.
//   - smtp_enabled: SMTP over Cloudflare's TCP sockets (smtp.ts), after SafeSmtpHost's check of the host.
// The answer says what the channel's job does next: delivered; rejected (not retried — `counted` when
// TracksDeliveryFailures counts it: Resend's 401/403, an SMTP host that is not allowed, SMTP's 530/535); or
// failed (`retry`: Coolify's job throws and the queue tries again).
// The API key and the SMTP password stay in the request and the socket: no message or log line holds them.
import { buildIdempotencyKey, enqueueNotification, type NotificationsEnvBinding } from "@saas/notifications-client";
import type { PayloadContext } from "./messages.js";
import type { Fetch, SettingsRow } from "./delivery.js";
import { buildMimeMessage } from "./mime.js";
import { mailFromFormatted, resendRequest, SenderNotConfigured } from "./requests.js";
import { sendSmtp, SmtpError, type SmtpConnect } from "./smtp.js";
import { smtpHostError, SMTP_HOST_MESSAGES } from "../api-v1/notifications.js";
import type { HostResolver } from "../s3-storages/safe-url.js";

/** notifications-worker's template for a team notification (apps/notifications-worker/src/templates). */
export const HOSTED_EMAIL_TEMPLATE = "deploy.team_notification";

export interface HostedEmail {
  orgId: string;
  to: string;
  subject: string;
  html: string;
  /** Stable across the retries of one delivery. */
  idempotencyKey: string;
}

/** The hosted email service: "sent", or why not ("failed" is the provider's answer; the rest never reached it). */
export type HostedEmailSender = (email: HostedEmail) => Promise<{ ok: true } | { ok: false; reason: string; retry: boolean }>;

/** notifications-worker over the NOTIFICATIONS_WORKER binding (@saas/notifications-client). */
export function notificationsWorkerSender(env: NotificationsEnvBinding, requestId: string): HostedEmailSender {
  return async (email) => {
    const result = await enqueueNotification(
      env,
      { internalActor: "deploy-core-worker", actorSubjectType: "system", actorSubjectId: "deploy-core-worker", requestId },
      {
        orgId: email.orgId,
        category: "product",
        templateKey: HOSTED_EMAIL_TEMPLATE,
        templateData: { subject: email.subject, html: email.html },
        recipient: { channel: "email", address: email.to.toLowerCase() },
        idempotencyKey: email.idempotencyKey,
      },
    );
    if (!result.ok) {
      if (result.reason === "no_binding") return { ok: false, reason: HOSTED_EMAIL_MESSAGES.notConfigured, retry: false };
      return { ok: false, reason: HOSTED_EMAIL_MESSAGES.unavailable, retry: true };
    }
    if (result.status === "failed") return { ok: false, reason: HOSTED_EMAIL_MESSAGES.notSent, retry: false };
    // "suppressed": the address asked not to get email; Coolify has no such state, and nothing is wrong.
    return { ok: true };
  };
}

export const HOSTED_EMAIL_MESSAGES = {
  notConfigured: "The hosted email service is not configured on this deployment.",
  unavailable: "The hosted email service is not reachable. Please try again in a few minutes.",
  notSent: "The hosted email service could not send the email.",
} as const;

/** What the email channel reaches, injectable for tests. */
export interface EmailTransport {
  fetch: Fetch;
  smtpConnect: SmtpConnect;
  /** DNS for SafeSmtpHost. */
  resolve: HostResolver;
  hosted: HostedEmailSender;
  /** EHLO's domain when the settings have none (config('mail.mailers.smtp.local_domain')). */
  localDomain: string;
  now: () => number;
  randomHex: () => string;
}

export type EmailSendResult =
  | { status: "delivered" }
  | { status: "rejected"; reason: string; counted: boolean }
  | { status: "failed"; reason: string; retry: boolean };

/** FILTER_VALIDATE_EMAIL, close enough for addresses identity-worker already validated. */
export function isValidEmail(address: string): boolean {
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(address) && !address.includes("..");
}

/** Team::getRecipients(): the members' valid addresses. */
export function validRecipients(emails: readonly string[]): string[] {
  return emails.filter(isValidEmail);
}

async function json(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.clone().json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** EmailChannel's messages for a Resend error, by its status code and error name. */
export function resendErrorMessage(status: number, name: string | null, message: string): string {
  if (name === "restricted_api_key" || (status === 401 && name === null)) return "Your Resend API key has restricted permissions. Please use an API key with Full Access permissions.";
  if (status === 401 || (status === 403 && name !== "validation_error")) return "Invalid Resend API key. Please verify your API key in the Resend dashboard and update it in settings.";
  if (status === 400 || status === 422 || name === "validation_error") return "Email validation failed: " + message;
  if (status === 429 && (name === null || name === "rate_limit_exceeded")) return "Resend rate limit exceeded. Please try again in a few minutes.";
  return "Failed to send email via Resend: " + message;
}

export const RESEND_UNREACHABLE = "Unable to connect to Resend API. Please check your internet connection and try again.";
export const SMTP_AUTH_FAILED = "SMTP authentication failed. Please verify the SMTP username and password.";
/** SafeSmtpHost::connectionAddress()'s messages. */
export const SMTP_HOST_NOT_VALID = "The SMTP host is not a valid hostname or IP address.";
export const SMTP_HOST_NOT_ALLOWED = "The SMTP host is not allowed: it points to a local or private address.";

const text = (row: SettingsRow, key: string): string | null => (typeof row[key] === "string" ? (row[key] as string) : null);

/** mail_from_identity($settings) as SMTP uses it: the SMTP sender, its name or the brand. */
function smtpSender(ctx: PayloadContext, row: SettingsRow): { address: string; name: string } {
  const address = (text(row, "smtp_from_address") ?? "").trim();
  if (address === "") throw new SenderNotConfigured();
  const name = (text(row, "smtp_from_name") ?? "").trim();
  return { address, name: name !== "" ? name : ctx.brand };
}

/**
 * EmailChannel::send() of one message to `to` with the team's settings row. `isTest`: the test email —
 * nothing is counted, and every error is answered as it is.
 */
export async function sendEmail(
  ctx: PayloadContext,
  transport: EmailTransport,
  orgId: string,
  row: SettingsRow,
  email: { to: string[]; subject: string; html: string; idempotencyKey: string },
  isTest: boolean,
): Promise<EmailSendResult> {
  if (email.to.length === 0) return { status: "failed", reason: "No email recipients found", retry: false };

  if (row.use_instance_email_settings) {
    let index = 0;
    for (const to of email.to) {
      const sent = await transport.hosted({ orgId, to, subject: email.subject, html: email.html, idempotencyKey: buildIdempotencyKey(HOSTED_EMAIL_TEMPLATE, email.idempotencyKey, String(index++)) });
      if (!sent.ok) return { status: "failed", reason: sent.reason, retry: sent.retry };
    }
    return { status: "delivered" };
  }

  if (row.resend_enabled) {
    let from: string;
    try {
      from = mailFromFormatted(ctx, {
        resend_enabled: true,
        resend_from_address: text(row, "resend_from_address"),
        resend_from_name: text(row, "resend_from_name"),
        smtp_from_address: text(row, "smtp_from_address"),
        smtp_from_name: text(row, "smtp_from_name"),
      });
    } catch (err) {
      if (err instanceof SenderNotConfigured) return { status: "failed", reason: err.message, retry: false };
      throw err;
    }
    const request = resendRequest(String(row.resend_api_key ?? ""), { from, to: email.to, subject: email.subject, html: email.html });
    let response: Response;
    try {
      response = await transport.fetch(request.url, { method: request.method, headers: request.headers, body: request.body });
    } catch {
      return { status: "failed", reason: RESEND_UNREACHABLE, retry: true };
    }
    const body = await json(response);
    if (response.ok && typeof body.id === "string" && body.id !== "") return { status: "delivered" };
    const status = Number(body.code ?? body.statusCode ?? (response.ok ? 0 : response.status)) || 0;
    const name = typeof body.name === "string" ? body.name : null;
    const message = typeof body.message === "string" ? body.message : "Resend did not accept the email.";
    const reason = resendErrorMessage(status, name, message);
    if (isTest) return { status: "rejected", reason, counted: false };
    // The team's own settings: an invalid key or domain counts; other client errors are only logged.
    if (status === 401 || status === 403) return { status: "rejected", reason, counted: true };
    if (status === 400 || status === 422) return { status: "rejected", reason, counted: false };
    return { status: "failed", reason, retry: true };
  }

  if (row.smtp_enabled) {
    const host = text(row, "smtp_host") ?? "";
    const hostError = await smtpHostError(host === "" ? "-" : host, transport.resolve);
    if (hostError !== null) {
      // A host that did not resolve can be a temporary DNS failure: retried, not counted.
      if (hostError === SMTP_HOST_MESSAGES.unresolved) return isTest ? { status: "rejected", reason: hostError, counted: false } : { status: "failed", reason: hostError, retry: true };
      const reason = hostError === SMTP_HOST_MESSAGES.invalid ? SMTP_HOST_NOT_VALID : SMTP_HOST_NOT_ALLOWED;
      return { status: "rejected", reason, counted: !isTest };
    }
    let from: { address: string; name: string };
    try {
      from = smtpSender(ctx, row);
    } catch (err) {
      if (err instanceof SenderNotConfigured) return { status: "failed", reason: err.message, retry: false };
      throw err;
    }
    const port = Number(row.smtp_port);
    const timeout = Number(row.smtp_timeout);
    const ehlo = (text(row, "smtp_ehlo_domain") ?? "").trim();
    try {
      await sendSmtp(
        transport.smtpConnect,
        {
          host: host.trim(),
          port: Number.isFinite(port) && port > 0 ? port : null,
          encryption: text(row, "smtp_encryption"),
          username: text(row, "smtp_username"),
          password: text(row, "smtp_password"),
          timeout: Number.isFinite(timeout) && timeout > 0 ? timeout : null,
          localDomain: ehlo !== "" ? ehlo : transport.localDomain,
        },
        { from: from.address, to: email.to, data: buildMimeMessage({ from, to: email.to, subject: email.subject, html: email.html }, transport.now(), transport.randomHex()) },
      );
      return { status: "delivered" };
    } catch (err) {
      if (!(err instanceof SmtpError)) throw err;
      if (!isTest && (err.code === 530 || err.code === 535)) return { status: "rejected", reason: SMTP_AUTH_FAILED, counted: true };
      return isTest ? { status: "rejected", reason: err.message, counted: false } : { status: "failed", reason: err.message, retry: true };
    }
  }

  // No provider: EmailChannel sends nothing.
  return { status: "delivered" };
}
