// Derived from coollabsio/coolify@91b7e3e:app/Traits/TracksDeliveryFailures.php (sendChannelDisabledEmail) and
// resources/views/emails/notification-channel-disabled.blade.php (Apache-2.0), modified.
//
// DP-240: when delivery failures turn a team's channel off, its admins and owners are told by email through the
// instance's email settings, "because the team's own channel does not work". Coolify sends it only when
// is_transactional_emails_enabled() and with send_user_an_email(…, asNotification: true); Freeploy's instance email
// is its hosted email service (notifications-worker over NOTIFICATIONS_WORKER, DP-152's path), so without that
// binding nothing is sent. One message per admin, as Coolify sends one per admin; a failure is logged (without the
// addresses) and never stops the rest — Coolify catches every Throwable of the whole send.
import type { PayloadContext } from "./messages.js";
import type { MailMessage } from "./notification.js";
import type { HostedEmailSender } from "./email.js";
import { renderMailView } from "./mail-views.js";
import { validRecipients } from "./email.js";
import type { Channel } from "./notification.js";

export const CHANNEL_DISABLED_VIEW = "emails.notification-channel-disabled";

/** TracksDeliveryFailures::DELIVERY_FAILURE_THRESHOLD (delivery.ts holds the same number). */
const THRESHOLD = 3;

const NAMES: Record<Channel, string> = { email: "Email", discord: "Discord", telegram: "Telegram", slack: "Slack", pushover: "Pushover", webhook: "Webhook" };

/** The MailMessage sendChannelDisabledEmail() builds ("Coolify: …" reads the brand). */
export function channelDisabledMail(ctx: PayloadContext, channel: Channel, reason: string): MailMessage {
  const name = NAMES[channel];
  return {
    subject: `${ctx.brand}: ${name} notifications were disabled`,
    view: CHANNEL_DISABLED_VIEW,
    data: { channel: name, failures: THRESHOLD, reason, url: `${ctx.baseUrl}/notifications/${name.toLowerCase()}` },
  };
}

/** What the email to the admins needs. */
export interface ChannelDisabledEmailDeps {
  orgId: string;
  /** The hosted email service; null when it is not configured (is_transactional_emails_enabled() false). */
  hosted: HostedEmailSender | null;
  /** The team's admins' and owners' addresses (membership-worker, roles admin and owner). */
  admins(): Promise<string[]>;
  /** For the hosted service's idempotency keys. */
  deliveryId: string;
}

/** sendChannelDisabledEmail(): answers how many admins the email reached. */
export async function sendChannelDisabledEmail(ctx: PayloadContext, deps: ChannelDisabledEmailDeps, channel: Channel, reason: string): Promise<number> {
  if (!deps.hosted) return 0;
  try {
    const mail = channelDisabledMail(ctx, channel, reason);
    const html = renderMailView(ctx, mail)!;
    let sent = 0;
    let index = 0;
    for (const to of validRecipients(await deps.admins())) {
      const result = await deps.hosted({ orgId: deps.orgId, to, subject: mail.subject, html, idempotencyKey: `channel-disabled-${channel}-${deps.deliveryId}-${index++}` });
      if (result.ok) sent++;
      else console.warn(JSON.stringify({ msg: "Failed to send notification channel disabled email", channel, reason: result.reason }));
    }
    return sent;
  } catch (e) {
    console.warn(JSON.stringify({ msg: "Failed to send notification channel disabled email", channel, error: e instanceof Error ? e.message : String(e) }));
    return 0;
  }
}
