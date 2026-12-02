// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Notifications/*.php::sendTestNotification() and
// Email::sendTestEmail(), app/Notifications/Test.php and app/Notifications/Channels/EmailChannel.php (the
// Resend call and its error messages) (Apache-2.0), modified.
//
// "Send test". Discord, Slack, Pushover and webhook: Coolify queues the Test notification and answers
// "Test notification sent." at once, whatever the channel answers later; here it is sent inside the
// request, once (a queued job would retry 429 and 5xx), and the answer says "Test notification sent." as
// Coolify does, with what the channel answered beside it. Telegram: sent synchronously, as Coolify does,
// so that Telegram's error is shown. A test never counts as a delivery failure.
//
// Email (DP-152, DP-158): the Test email through the team's provider, as EmailChannel sends it (email.ts):
// the hosted email service (notifications-worker), Resend or SMTP.
import { e } from "./php.js";
import type { PayloadContext } from "./messages.js";
import { buildNotification } from "./payloads.js";
import { deliverToChannel, type DeliveryOutcome, type DeliveryRecorder, type Fetch, type SettingsRow } from "./delivery.js";
import { sendEmail, type EmailTransport } from "./email.js";
import { renderMailView } from "./mail-views.js";
import { telegramButtonFallback, telegramRequest } from "./requests.js";
import { SETTINGS_MESSAGES, SettingsError, validateTestEmailAddress } from "./settings.js";

/** A recorder for tests: Coolify passes no settings to a test's job, so nothing is counted. */
const NO_RECORDING: DeliveryRecorder = {
  recordFailure: async () => ({ failureCount: 0, enabled: false }),
  disable: async () => undefined,
  recordSuccess: async () => undefined,
};

async function json(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.clone().json();
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** sendTestNotification() of a chat channel. Answers the toast and what the channel answered. */
export async function sendTestNotification(
  ctx: PayloadContext,
  fetch: Fetch,
  channel: "discord" | "telegram" | "slack" | "pushover" | "webhook",
  row: SettingsRow,
): Promise<{ message: string; delivery: DeliveryOutcome }> {
  const test = buildNotification(ctx, { class: "Test", input: { ping: false } });
  if (channel === "telegram") {
    // new SendMessageToTelegramJob(text, buttons, token, chatId)->sendMessage(): the settings' token and chat, no thread.
    const data = test.toTelegram();
    const send = { text: data.message, buttons: data.buttons ?? [], token: String(row.telegram_token ?? ""), chatId: String(row.telegram_chat_id ?? ""), threadId: null };
    const first = telegramRequest(ctx, send);
    let response = await fetch(first.url, { method: first.method, headers: first.headers, body: first.body });
    const fallback = telegramButtonFallback(ctx, send, response.status, typeof (await json(response)).description === "string" ? ((await json(response)).description as string) : null);
    if (fallback) response = await fetch(fallback.url, { method: fallback.method, headers: fallback.headers, body: fallback.body });
    if (!response.ok) {
      const description = (await json(response)).description;
      const reason = [401, 404].includes(response.status) ? SETTINGS_MESSAGES.telegramInvalidToken : typeof description === "string" ? description : `HTTP ${response.status}`;
      throw new SettingsError(SETTINGS_MESSAGES.telegramRejected, 422, e(reason));
    }
    return { message: SETTINGS_MESSAGES.testSent, delivery: { channel, status: "delivered", httpStatus: response.status } };
  }
  const delivery = await deliverToChannel({ ctx, fetch, sleep: async () => undefined, recorder: NO_RECORDING, tries: 1 }, channel, test, row);
  return { message: SETTINGS_MESSAGES.testSent, delivery };
}

/** RateLimiter::attempt('test-email:'.$team->id, 0, …, 10): one test email per org every 10 seconds. */
export class TestEmailLimiter {
  private readonly until = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}
  attempt(orgId: string): boolean {
    const t = this.now();
    if ((this.until.get(orgId) ?? 0) > t) return false;
    this.until.set(orgId, t + 10_000);
    return true;
  }
}

/**
 * Email::sendTestEmail(): the Test email to the address, with the team's provider — the hosted email service,
 * Resend or SMTP (DP-152, DP-158). The provider's error is the page's message; nothing is counted.
 */
export async function sendTestEmail(
  ctx: PayloadContext,
  transport: EmailTransport,
  orgId: string,
  row: SettingsRow,
  address: unknown,
  limiter: TestEmailLimiter,
): Promise<{ message: string }> {
  const to = validateTestEmailAddress(address);
  if (!limiter.attempt(orgId)) throw new SettingsError(SETTINGS_MESSAGES.tooManyMessages);
  const test = buildNotification(ctx, { class: "Test", input: {} });
  const mail = test.toMail!();
  const result = await sendEmail(ctx, transport, orgId, row, { to: [to], subject: mail.subject, html: renderMailView(ctx, mail)!, idempotencyKey: `test-${transport.randomHex()}` }, true);
  if (result.status !== "delivered") throw new SettingsError(result.reason);
  return { message: SETTINGS_MESSAGES.testEmailSent };
}
