// Derived from coollabsio/coolify@91b7e3e:app/Livewire/SettingsEmail.php, app/Livewire/Concerns/ManagesSmtpServers.php
// (fillSmtpServerSettings), bootstrap/helpers/notifications.php (email_provider_labels, enabled_email_provider) and
// Laravel's validation messages (lang/en/validation.php) (Apache-2.0 / MIT), modified.
//
// SettingsEmail (Transactional Email) as plain operations on the platform's row 0 (DP-101): the instance's email
// provider, which in a hosted Freeploy is its hosted email service. The state is the component's (camelCase
// properties), loaded from the row and overridden by what the page sends. The rules, messages and toasts are
// Coolify's, and so are the SMTP and Resend rules: DP-67's team email page (notifications/settings.ts) holds
// them, and they are reused here.
//
// DP-253: the named SMTP servers (ManagesSmtpServers' add, switch, rename, delete and templates; smtp_servers), as
// DP-239 ported them for the team's page (notifications/settings.ts runSmtpServerAction(), smtp-servers.ts): the
// server in use stays the smtp_* columns, and a new server's Save keeps it in the list (fillSmtpServerSettings()).
// Not ported: toggleSmtp(), toggleResend(), submitSmtp() and submitResend(), which the page does not call. DP-152/DP-158: "Send test" runs
// Coolify's checks and saves the page's sender; then the handler sends the Test email with the instance's
// provider (Resend, or SMTP over Cloudflare's TCP sockets) — the senders of a team's email channel
// (notifications/email.ts).
import { hostnameError } from "../servers/ip.js";
import {
  NULLABLE,
  R,
  SettingsError,
  ValidationFailed,
  activeEmailProvider,
  isTrue,
  isBlank,
  propsFromRow,
  runSmtpServerAction,
  snake,
  validate,
  validateResendSettings,
  validateSmtpSettings,
  withMessages,
  type Props,
  type RuleList,
  type SettingsRow,
} from "../notifications/settings.js";
import { sendEmail, type EmailTransport } from "../notifications/email.js";
import { keepActiveSmtpServer, savedSmtpServers, smtpPresetOptions, smtpServerOptions } from "../notifications/smtp-servers.js";
import { renderMailView } from "../notifications/mail-views.js";
import type { PayloadContext } from "../notifications/messages.js";
import { buildNotification } from "../notifications/payloads.js";

export const EMAIL_MESSAGES = {
  saved: "Transactional email settings updated.",
  saveProviderFirst: "Save an email provider first.",
  testSent: "Test Email sent.",
  tooManyMessages: "Too many messages sent!",
};

/**
 * mail_from_identity($instanceSettings, $asNotification): with the notification sender, its address and name
 * (the provider's name, then the brand, when it has none) take the provider's sender's place.
 */
export function platformSenderRow(row: SettingsRow, usesNotificationSender: boolean): SettingsRow {
  const address = typeof row.notification_from_address === "string" ? row.notification_from_address.trim() : "";
  if (!usesNotificationSender || address === "") return row;
  const name = typeof row.notification_from_name === "string" ? row.notification_from_name.trim() : "";
  const provider = row.resend_enabled ? "resend" : "smtp";
  const out: SettingsRow = { ...row, [`${provider}_from_address`]: address };
  if (name !== "") out[`${provider}_from_name`] = name;
  return out;
}

/** The Test email of the instance's settings page, to its address, with the instance's provider (Resend or SMTP). */
export async function sendPlatformTestEmail(ctx: PayloadContext, transport: EmailTransport, row: SettingsRow, test: PlatformTestEmail): Promise<{ message: string }> {
  const mail = buildNotification(ctx, { class: "Test", input: {} }).toMail!();
  const instanceRow: SettingsRow = { ...platformSenderRow(row, test.usesNotificationSender), use_instance_email_settings: false };
  const html = renderMailView(ctx, mail)!;
  const result = await sendEmail(ctx, transport, "platform", instanceRow, { to: [test.to], subject: mail.subject, html, idempotencyKey: `test-${transport.randomHex()}` }, true);
  if (result.status !== "delivered") throw new SettingsError(result.reason);
  return { message: EMAIL_MESSAGES.testSent };
}

/** email_provider_labels(). */
export const EMAIL_PROVIDER_LABELS = { none: "None", smtp: "SMTP", resend: "Resend" } as const;

/** The component's #[Validate] rules. */
function propertyRules(): Record<string, RuleList> {
  return {
    smtpEnabled: [R.boolean()],
    smtpFromAddress: [NULLABLE, R.email()],
    smtpFromName: [NULLABLE, R.string()],
    notificationFromAddress: [NULLABLE, R.email()],
    notificationFromName: [NULLABLE, R.string(), R.maxString(255)],
    smtpRecipients: [NULLABLE, R.string()],
    smtpHost: [NULLABLE, R.string()],
    smtpPort: [NULLABLE, R.numeric(), R.minNumeric(1), R.maxNumeric(65535)],
    smtpEncryption: [NULLABLE, R.string(), R.in(["starttls", "tls", "none"])],
    smtpUsername: [NULLABLE, R.string()],
    smtpPassword: [NULLABLE, R.string()],
    smtpTimeout: [NULLABLE, R.numeric()],
    smtpEhloDomain: [NULLABLE, R.string()],
    resendEnabled: [R.boolean()],
    resendApiKey: [NULLABLE, R.string()],
    resendFromAddress: [NULLABLE, R.email()],
    resendFromName: [NULLABLE, R.string()],
    emailProvider: [R.required(), R.in(["none", "smtp", "resend"])],
    testEmailAddress: [NULLABLE, R.email()],
  };
}

/** What syncData(true) writes: smtp_enabled, fillSmtpServerSettings()'s columns, the notification sender, Resend. */
const MODEL_PROPS = [
  "smtpEnabled",
  "smtpFromAddress",
  "smtpFromName",
  "smtpHost",
  "smtpPort",
  "smtpEncryption",
  "smtpUsername",
  "smtpPassword",
  "smtpTimeout",
  "smtpEhloDomain",
  "notificationFromAddress",
  "notificationFromName",
  "resendEnabled",
  "resendApiKey",
  "resendFromAddress",
  "resendFromName",
  // DP-253: the name of the SMTP server in use (a new server's, from addSmtpServer).
  "smtpServerName",
] as const;

/** The page's fields (and the provider list), as the page may send them. */
const PAGE_PROPS = [...MODEL_PROPS, "emailProvider", "testEmailAddress", "testUsesNotificationSender"];

export interface EmailStore {
  /** Row 0's email columns, decrypted. */
  load(): Promise<SettingsRow>;
  /** save(): the changed columns, plaintext (the store encrypts). Answers the columns as saved, decrypted. */
  save(changes: SettingsRow): Promise<SettingsRow>;
}

/** is_transactional_emails_enabled(): a provider is saved. */
export const transactionalEmailsEnabled = (row: SettingsRow): boolean => activeEmailProvider(row) !== "none";

/** The page's view: the properties (the SMTP password and Resend API key only for who can update), the provider, the test's state. */
export function emailSettingsView(row: SettingsRow, canUpdate: boolean, testEmailAddress: string | null): Props {
  const props: Props = {};
  for (const prop of [...MODEL_PROPS, "smtpServerName"]) props[prop] = row[snake(prop)] ?? null;
  props.smtpPort = row.smtp_port === null || row.smtp_port === undefined ? null : String(row.smtp_port);
  props.smtpTimeout = row.smtp_timeout === null || row.smtp_timeout === undefined ? null : String(row.smtp_timeout);
  if (!canUpdate) {
    props.smtpPassword = null;
    props.resendApiKey = null;
  }
  props.emailProvider = activeEmailProvider(row);
  props.activeEmailProvider = activeEmailProvider(row);
  props.testEmailAddress = testEmailAddress;
  props.sendTestReason = transactionalEmailsEnabled(row) ? null : EMAIL_MESSAGES.saveProviderFirst;
  // DP-253: smtp-server-picker's options — never a saved server's settings.
  props.smtpServerOptions = smtpServerOptions(row);
  props.savedSmtpServerCount = savedSmtpServers(row).length;
  props.smtpTemplateOptions = smtpPresetOptions();
  return props;
}

const PLATFORM_EMAIL_ACTIONS = ["submit", "selectEmailProvider", "sendTestEmail", "addSmtpServer", "switchSmtpServer", "renameSmtpServer", "deleteSmtpServer"] as const;
export type EmailAction = (typeof PLATFORM_EMAIL_ACTIONS)[number];
export const isPlatformEmailAction = (a: unknown): a is EmailAction => typeof a === "string" && (PLATFORM_EMAIL_ACTIONS as readonly string[]).includes(a);

/**
 * One of the page's actions with its state (`body`). Answers the saved row and the toast (null: nothing to say,
 * the page only shows the provider's fields); throws ValidationFailed or SettingsError (an error toast, or the
 * test's 501, which stored nothing).
 */
export interface PlatformTestEmail {
  to: string;
  usesNotificationSender: boolean;
}

export async function runPlatformEmailAction(
  store: EmailStore,
  action: EmailAction,
  body: Props,
  newId: () => string = () => crypto.randomUUID(),
): Promise<{ row: SettingsRow; message: string | null; saved: boolean; test?: PlatformTestEmail; draft?: Props }> {
  const row = await store.load();
  const isNewSmtpServer = isTrue(body.isNewSmtpServer);
  const state: Props = { ...propsFromRow(row), emailProvider: activeEmailProvider(row), testEmailAddress: null, testUsesNotificationSender: false };
  state.smtpPort = row.smtp_port === null || row.smtp_port === undefined ? null : String(row.smtp_port);
  state.smtpTimeout = row.smtp_timeout === null || row.smtp_timeout === undefined ? null : String(row.smtp_timeout);
  if (state.smtpEncryption === null || state.smtpEncryption === undefined) state.smtpEncryption = "starttls";
  for (const prop of PAGE_PROPS) if (prop in body) state[prop] = body[prop] === "" ? null : body[prop];

  /** enableSelectedEmailProvider(): the provider of the list on, then its rules; on a failure the saved provider stays on. */
  const enableSelected = () => {
    state.smtpEnabled = state.emailProvider === "smtp";
    state.resendEnabled = state.emailProvider === "resend";
    if (isTrue(state.smtpEnabled)) validateSmtpSettings(state);
    else if (isTrue(state.resendEnabled)) validateResendSettings(state);
  };

  /** submit(): enableSelectedEmailProvider(), then syncData(true) — every rule, the EHLO hostname, every column — and the toast. */
  const submit = async () => {
    enableSelected();
    validate(state, propertyRules());
    const ehlo = state.smtpEhloDomain;
    if (typeof ehlo === "string" && ehlo !== "") {
      const e = hostnameError("smtp ehlo domain", ehlo);
      if (e) throw new ValidationFailed({ smtpEhloDomain: [e] });
    }
    const changes: SettingsRow = {};
    for (const prop of MODEL_PROPS) {
      const column = snake(prop);
      let value = state[prop];
      if (prop === "smtpEnabled" || prop === "resendEnabled") value = isTrue(value);
      if (prop === "smtpPort" || prop === "smtpTimeout") value = isBlank(value) ? null : Math.trunc(Number(value));
      if (!Object.is(row[column], value ?? null)) changes[column] = value ?? null;
    }
    // DP-253: fillSmtpServerSettings(): a new server first keeps the server in use in the saved list.
    if (isNewSmtpServer) {
      const kept = keepActiveSmtpServer(row, newId);
      if (kept) changes.smtp_servers = kept;
    }
    const saved = Object.keys(changes).length ? await store.save(changes) : row;
    return { row: saved, message: EMAIL_MESSAGES.saved, saved: true };
  };

  switch (action) {
    case "addSmtpServer":
    case "switchSmtpServer":
    case "renameSmtpServer":
    case "deleteSmtpServer":
      return runSmtpServerAction(row, action, body, (changes) => store.save(changes), newId);
    case "submit":
      return submit();
    case "selectEmailProvider":
      try {
        enableSelected();
      } catch (e) {
        // Not complete yet: the page shows the provider's fields and "Not active yet", without an error.
        if (e instanceof ValidationFailed) return { row, message: null, saved: false };
        throw e;
      }
      return submit();
    case "sendTestEmail": {
      const withSender = isTrue(state.testUsesNotificationSender);
      const { rules, names } = withMessages({
        testEmailAddress: [[R.required(), "required"], [R.email(), "email"]],
        notificationFromAddress: withSender ? [[R.required(), "required"], [R.email()]] : [[NULLABLE], [R.email()]],
        notificationFromName: [[NULLABLE], [R.string()], [R.maxString(255)]],
      });
      validate(
        state,
        rules,
        {
          "notificationFromAddress.required": "Notification from address is required to test the notification sender.",
          "testEmailAddress.required": "Test email address is required.",
          "testEmailAddress.email": "Please enter a valid email address.",
        },
        names,
      );
      if (!transactionalEmailsEnabled(row)) throw new SettingsError(EMAIL_MESSAGES.saveProviderFirst);
      // Send with the sender on the page, so that a changed sender can be tested before Save: it is saved first.
      const sender: SettingsRow = {};
      if (row.resend_enabled) {
        validateResendSettings(state);
        sender.resend_from_address = state.resendFromAddress ?? null;
        sender.resend_from_name = state.resendFromName ?? null;
      } else {
        validateSmtpSettings(state);
        sender.smtp_from_address = state.smtpFromAddress ?? null;
        sender.smtp_from_name = state.smtpFromName ?? null;
      }
      sender.notification_from_address = state.notificationFromAddress ?? null;
      sender.notification_from_name = state.notificationFromName ?? null;
      const changes: SettingsRow = {};
      for (const [column, value] of Object.entries(sender)) if (!Object.is(row[column] ?? null, value)) changes[column] = value;
      const saved = Object.keys(changes).length ? await store.save(changes) : row;
      // The handler sends the Test email once this is stored (sendPlatformTestEmail()).
      return { row: saved, message: null, saved: Object.keys(changes).length > 0, test: { to: String(state.testEmailAddress), usesNotificationSender: withSender } };
    }
  }
}
