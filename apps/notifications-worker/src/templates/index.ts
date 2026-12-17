/**
 * Static email templates for the notifications worker.
 *
 * Spec 14 allows V1 templates to be static files as long as template
 * versions remain traceable — these renderers are the V1 "static files"
 * form, keyed by the same `templateKey` strings the calling workers pass
 * to POST /v1/notifications.
 *
 * Every substitution is HTML-escaped before it reaches the html body, so a
 * hostile value in `templateData` (or a recipient-controlled field such as
 * an email hint) can never inject markup. Renderers only read the fields
 * they need; unknown extra fields are ignored, and unknown template keys
 * return null so the provider can fail the send with a bounded reason
 * instead of delivering an empty message.
 */
import { renderInvitationLinkMail, TEAM_INVITATION_LINK_TEMPLATE } from "./invitation-link.js";

export { TEAM_INVITATION_LINK_TEMPLATE };

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export type TemplateData = Record<string, string | number | boolean | null>;

export interface TemplateRenderOptions {
  /**
   * Product display name used in subjects/footers (e.g. "Freeploy").
   * Falls back to neutral copy when not configured so a misconfigured
   * deployment still produces a sensible email.
   */
  brandName?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Stringify a templateData value; null/undefined render as "". */
function str(data: TemplateData, key: string): string {
  const v = data[key];
  if (v === null || v === undefined) return "";
  return String(v);
}

/**
 * Render an ISO timestamp as a human-readable UTC string. Falls back to the
 * raw value when it does not parse — a slightly ugly email beats a failed
 * send.
 */
function formatTimestamp(raw: string): string {
  if (!raw) return "";
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? raw : d.toUTCString();
}

/**
 * Shared shell so all transactional emails look consistent. Body fragments
 * passed in MUST already be escaped.
 */
function htmlShell(title: string, bodyHtml: string, footerLine: string): string {
  return [
    '<!DOCTYPE html><html><body style="margin:0;padding:0;background-color:#f4f4f7;">',
    '<div style="max-width:560px;margin:0 auto;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,sans-serif;color:#1a1a2e;">',
    '<div style="background:#ffffff;border-radius:8px;padding:32px;">',
    `<h1 style="margin:0 0 16px;font-size:20px;">${title}</h1>`,
    bodyHtml,
    "</div>",
    `<p style="margin:16px 0 0;font-size:12px;color:#6b6b80;text-align:center;">${footerLine}</p>`,
    "</div></body></html>",
  ].join("");
}

type TemplateRenderer = (data: TemplateData, opts: TemplateRenderOptions) => RenderedEmail;

// Derived from coollabsio/coolify@91b7e3e:resources/views/emails/reset-password.blade.php
// and app/Notifications/TransactionalEmails/ResetPassword.php (Apache-2.0), modified:
// Coolify's subject and copy, brand swapped. (Byte-equal email HTML is DP9's gate.)
const renderPasswordReset: TemplateRenderer = (data, opts) => {
  const brand = opts.brandName ?? "Freeploy";
  const url = str(data, "url");
  const count = str(data, "count");
  const text = `A password reset has been requested for this email address.\n\nClick here (${url}) to reset your password.\n\nThis link will expire in ${count} minutes.`;
  const html = htmlShell(
    `${brand}: Reset Password`,
    `<p>A password reset has been requested for this email address.</p><p>Click <a href="${escapeHtml(url)}">here</a> to reset your password.</p><p>This link will expire in ${escapeHtml(count)} minutes.</p>`,
    brand,
  );
  return { subject: `${brand}: Reset Password`, html, text };
};

// Derived from coollabsio/coolify@91b7e3e:resources/views/emails/email-verification.blade.php
// and User::sendVerificationEmail() (Apache-2.0), modified: subject and copy, brand swapped.
const renderEmailVerification: TemplateRenderer = (data, opts) => {
  const brand = opts.brandName ?? "Freeploy";
  const url = str(data, "url");
  return {
    subject: `${brand}: Verify your email.`,
    text: `Verify your email here (${url}).`,
    html: htmlShell(`${brand}: Verify your email.`, `<p>Verify your email <a href="${escapeHtml(url)}">here</a>.</p>`, brand),
  };
};

// Derived from coollabsio/coolify@91b7e3e:resources/views/emails/email-change-verification.blade.php
// and app/Notifications/TransactionalEmails/EmailChangeVerification.php (Apache-2.0), modified.
const renderEmailChange: TemplateRenderer = (data, opts) => {
  const brand = opts.brandName ?? "Freeploy";
  const newEmail = str(data, "newEmail");
  const code = str(data, "code");
  const minutes = str(data, "expiryMinutes");
  const lines = [
    `You have requested to change your email address to: ${newEmail}`,
    "Please use the following verification code to confirm this change:",
    `Verification Code: ${code}`,
    `This code is valid for ${minutes} minutes.`,
    "If you did not request this change, please ignore this email and your email address will remain unchanged.",
  ];
  return {
    subject: `${brand}: Verify Your New Email Address`,
    text: lines.join("\n\n"),
    html: htmlShell(`${brand}: Verify Your New Email Address`, lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""), brand),
  };
};

const renderMagicLink: TemplateRenderer = (data, opts) => {
  const code = str(data, "code");
  const expires = formatTimestamp(str(data, "expiresAt"));
  const brand = opts.brandName ?? "";
  const subject = brand ? `Your ${brand} login code` : "Your login code";
  const expiryLineText = expires ? `This code expires at ${expires}.` : "This code expires shortly.";

  const text = [
    "Use this code to finish signing in:",
    "",
    code,
    "",
    expiryLineText,
    "If you did not request this code, you can safely ignore this email.",
  ].join("\n");

  const html = htmlShell(
    "Finish signing in",
    [
      '<p style="margin:0 0 16px;font-size:14px;">Use this code to finish signing in:</p>',
      `<p style="margin:0 0 16px;font-size:28px;font-weight:700;letter-spacing:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;">${escapeHtml(code)}</p>`,
      `<p style="margin:0 0 8px;font-size:13px;color:#6b6b80;">${escapeHtml(expiryLineText)}</p>`,
      '<p style="margin:0;font-size:13px;color:#6b6b80;">If you did not request this code, you can safely ignore this email.</p>',
    ].join(""),
    escapeHtml(brand ? `Sent by ${brand}` : "This is an automated security email."),
  );

  return { subject, html, text };
};

const renderInvitationCreated: TemplateRenderer = (data, opts) => {
  const role = str(data, "role");
  const expires = formatTimestamp(str(data, "expiresAt"));
  const brand = opts.brandName ?? "";
  const subject = brand
    ? `You have been invited to an organization on ${brand}`
    : "You have been invited to an organization";
  const roleLineText = role
    ? `You have been invited to join an organization as ${role}.`
    : "You have been invited to join an organization.";
  const expiryLineText = expires ? `The invitation expires at ${expires}.` : "";

  const text = [
    roleLineText,
    expiryLineText,
    "Sign in with this email address to view and accept the invitation.",
    "If you were not expecting this invitation, you can safely ignore this email.",
  ]
    .filter((line) => line.length > 0)
    .join("\n\n");

  const html = htmlShell(
    "You have been invited",
    [
      `<p style="margin:0 0 16px;font-size:14px;">${escapeHtml(roleLineText)}</p>`,
      expiryLineText
        ? `<p style="margin:0 0 16px;font-size:13px;color:#6b6b80;">${escapeHtml(expiryLineText)}</p>`
        : "",
      '<p style="margin:0 0 8px;font-size:14px;">Sign in with this email address to view and accept the invitation.</p>',
      '<p style="margin:0;font-size:13px;color:#6b6b80;">If you were not expecting this invitation, you can safely ignore this email.</p>',
    ].join(""),
    escapeHtml(brand ? `Sent by ${brand}` : "This is an automated email."),
  );

  return { subject, html, text };
};

const renderInvitationAccepted: TemplateRenderer = (data, opts) => {
  const role = str(data, "role");
  const brand = opts.brandName ?? "";
  const subject = brand ? `You have joined an organization on ${brand}` : "You have joined an organization";
  const bodyLineText = role
    ? `Your invitation was accepted and you are now a member with the ${role} role.`
    : "Your invitation was accepted and you are now a member of the organization.";

  const text = [
    bodyLineText,
    "If this was not you, contact your organization administrator.",
  ].join("\n\n");

  const html = htmlShell(
    "Welcome aboard",
    [
      `<p style="margin:0 0 16px;font-size:14px;">${escapeHtml(bodyLineText)}</p>`,
      '<p style="margin:0;font-size:13px;color:#6b6b80;">If this was not you, contact your organization administrator.</p>',
    ].join(""),
    escapeHtml(brand ? `Sent by ${brand}` : "This is an automated email."),
  );

  return { subject, html, text };
};

/**
 * DP-152: a team's deploy notification email (deploy-core-worker's email channel on the hosted email
 * service). The body is Coolify's email view, rendered by deploy-core-worker from escaped values
 * (apps/deploy-core-worker/src/notifications/mail-views.ts: Blade's e() before Markdown), so it is sent as
 * it comes; the plain-text part is that HTML without its tags. An internal-only key: enqueue is reachable
 * only over service bindings, by the internal actors of NOTIFICATIONS_INTERNAL_ACTOR_VALUES.
 */
export const DEPLOY_TEAM_NOTIFICATION_TEMPLATE = "deploy.team_notification";

function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>\n?/gi, "\n")
    .replace(/<\/(p|h[1-6]|li|pre|tr)>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n---\n")
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => (label === href ? label : `${label} (${href})`))
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const renderDeployTeamNotification: TemplateRenderer = (data) => {
  const subject = str(data, "subject");
  const html = str(data, "html");
  return { subject, html, text: htmlToText(html) };
};

/**
 * DP-200: a team invitation sent by email (membership-worker's InviteLink::viaEmail()). Coolify's
 * emails.invitation-link view in its layout, byte for byte (./invitation-link.ts), from the team's name and
 * the invitation link; the plain-text part is that HTML without its tags.
 */
const renderTeamInvitationLink: TemplateRenderer = (data, opts) => {
  const { subject, html } = renderInvitationLinkMail(str(data, "team"), str(data, "invitation_link"), opts.brandName ?? "Freeploy");
  return { subject, html, text: htmlToText(html) };
};

/**
 * Operator alert: someone signed in (identity-worker's ./login-alert.ts). Sent
 * to the operator's own address, never to the user. Every value is escaped.
 */
const renderLoginAlert: TemplateRenderer = (data, opts) => {
  const brand = opts.brandName ?? "Freeploy";
  const email = str(data, "email");
  const rows: Array<[string, string]> = [
    ["Account", email],
    ["Name", str(data, "displayName")],
    ["User id", str(data, "userId")],
    ["Sign-in method", str(data, "method")],
    ["Time", formatTimestamp(str(data, "at"))],
    ["IP address", str(data, "ip")],
    ["Browser", str(data, "userAgent")],
    ["Environment", str(data, "environment")],
  ].filter(([, v]) => v !== "") as Array<[string, string]>;
  const subject = `${brand}: new sign-in by ${email || "a user"}`;
  const text = [`${email || "A user"} signed in to ${brand}.`, "", ...rows.map(([k, v]) => `${k}: ${v}`)].join("\n");
  const table = rows
    .map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#6b6b80;white-space:nowrap;">${escapeHtml(k)}</td><td style="padding:4px 0;word-break:break-all;">${escapeHtml(v)}</td></tr>`)
    .join("");
  const html = htmlShell(
    `${escapeHtml(brand)}: new sign-in`,
    `<p>${escapeHtml(email || "A user")} signed in.</p><table style="border-collapse:collapse;font-size:14px;">${table}</table>`,
    `${escapeHtml(brand)} sign-in alert`,
  );
  return { subject, html, text };
};

const TEMPLATES: Record<string, TemplateRenderer> = {
  [DEPLOY_TEAM_NOTIFICATION_TEMPLATE]: renderDeployTeamNotification,
  [TEAM_INVITATION_LINK_TEMPLATE]: renderTeamInvitationLink,
  "auth.magic_link": renderMagicLink,
  "auth.password_reset": renderPasswordReset,
  "auth.email_verification": renderEmailVerification,
  "auth.email_change": renderEmailChange,
  "auth.login_alert": renderLoginAlert,
  "invitation.created": renderInvitationCreated,
  "invitation.accepted": renderInvitationAccepted,
};

/**
 * Render the email for a template key, or null when the key has no
 * registered template. Callers (the provider adapters) MUST treat null as a
 * bounded send failure — never deliver an empty or generic body.
 */
export function renderEmailTemplate(
  templateKey: string,
  templateData: TemplateData,
  opts: TemplateRenderOptions = {},
): RenderedEmail | null {
  const renderer = TEMPLATES[templateKey];
  if (!renderer) return null;
  return renderer(templateData, opts);
}
