// DP-240: the email TracksDeliveryFailures sends a team's admins when a channel is turned off. The subject and
// the rendered HTML are held to Coolify's own MailMessage::render() (fixtures/notifications/
// channel-disabled-goldens.json, emitted by channel-disabled-emit.php); notify() sends it through the hosted email
// service, one message per admin, before the other channels get the GeneralNotification.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { channelDisabledMail, sendChannelDisabledEmail } from "@deploy-core-worker/notifications/channel-disabled";
import { renderMailView } from "@deploy-core-worker/notifications/mail-views";
import { notify, type Fetch, type OrgChannelSettings, type SettingsRow } from "@deploy-core-worker/notifications/delivery";
import { buildNotification } from "@deploy-core-worker/notifications/payloads";
import type { PayloadContext } from "@deploy-core-worker/notifications/messages";
import type { HostedEmail, HostedEmailSender } from "@deploy-core-worker/notifications/email";
import type { Channel } from "@deploy-core-worker/notifications/notification";

const goldens = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "notifications", "channel-disabled-goldens.json"), "utf8")) as Record<
  string,
  { channel: string; reason: string; subject: string; view: string; data: Record<string, unknown>; html: string }
>;

/** The context of the goldens: Coolify's name and instance URL. */
const coolify: PayloadContext = {
  baseUrl: "https://coolify.example.com",
  appUrl: "https://app.example.com",
  brand: "Coolify",
  appName: "Coolify",
  discordFooter: "Coolify v4.7.6",
  subscriptionUrl: "https://coolify.example.com/subscription",
  now: () => 1767225600,
};

describe("the email, held to Coolify's PHP", () => {
  it.each(Object.entries(goldens))("%s", (_id, g) => {
    const mail = channelDisabledMail(coolify, g.channel.toLowerCase() as Channel, g.reason);
    expect({ subject: mail.subject, view: mail.view, data: mail.data }).toEqual({ subject: g.subject, view: g.view, data: g.data });
    expect(renderMailView(coolify, mail)).toBe(g.html);
  });

  it("names Freeploy where Coolify names itself", () => {
    const ctx = { ...coolify, brand: "Freeploy", appName: "Freeploy", baseUrl: "https://app.freeploy.io" };
    const mail = channelDisabledMail(ctx, "slack", "Slack returned HTTP 403 (Forbidden).");
    expect(mail.subject).toBe("Freeploy: Slack notifications were disabled");
    expect(renderMailView(ctx, mail)).toContain("<p>Freeploy could not send Slack notifications for your team 3 times in a row, so we disabled Slack notifications.</p>");
    expect(renderMailView(ctx, mail)).toContain('href="https://app.freeploy.io/notifications/slack"');
  });
});

function hostedSpy(answer: (e: HostedEmail) => Awaited<ReturnType<HostedEmailSender>> = () => ({ ok: true })) {
  const sent: HostedEmail[] = [];
  const hosted: HostedEmailSender = async (e) => (sent.push(e), answer(e));
  return { sent, hosted };
}

describe("sendChannelDisabledEmail()", () => {
  it("one message per valid admin address through the hosted service; nothing without it", async () => {
    const { sent, hosted } = hostedSpy();
    const n = await sendChannelDisabledEmail(coolify, { orgId: "org-1", hosted, admins: async () => ["owner@example.com", "not an address", "admin@example.com"], deliveryId: "d1" }, "discord", "Discord returned HTTP 404 (Not Found).");
    expect(n).toBe(2);
    expect(sent.map((e) => [e.orgId, e.to, e.subject])).toEqual([
      ["org-1", "owner@example.com", "Coolify: Discord notifications were disabled"],
      ["org-1", "admin@example.com", "Coolify: Discord notifications were disabled"],
    ]);
    expect(sent[0]!.html).toBe(goldens.discord!.html);
    expect(new Set(sent.map((e) => e.idempotencyKey)).size).toBe(2);
    let read = false;
    expect(await sendChannelDisabledEmail(coolify, { orgId: "org-1", hosted: null, admins: async () => ((read = true), ["a@example.com"]), deliveryId: "d1" }, "discord", "x")).toBe(0);
    expect(read).toBe(false);
  });

  it("a failed send or member read is logged and never thrown", async () => {
    const original = console.warn;
    const logged: unknown[] = [];
    console.warn = (...a: unknown[]) => void logged.push(...a);
    try {
      const { hosted } = hostedSpy((e) => (e.to.startsWith("a") ? { ok: false, reason: "The hosted email service could not send the email.", retry: false } : { ok: true }));
      expect(await sendChannelDisabledEmail(coolify, { orgId: "o", hosted, admins: async () => ["a@example.com", "b@example.com"], deliveryId: "d" }, "slack", "r")).toBe(1);
      expect(await sendChannelDisabledEmail(coolify, { orgId: "o", hosted, admins: async () => Promise.reject(new Error("membership down")), deliveryId: "d" }, "slack", "r")).toBe(0);
    } finally {
      console.warn = original;
    }
    expect(logged).toHaveLength(2);
    expect(logged.join(" ")).not.toContain("a@example.com");
  });
});

describe("notify(): the third failure in a row", () => {
  it("emails the admins, then tells the other channels", async () => {
    const rows: OrgChannelSettings = {
      email: { smtp_enabled: false, resend_enabled: false, use_instance_email_settings: false },
      discord: { discord_enabled: true, discord_webhook_url: "https://discord.com/api/webhooks/1/FAKE", discord_ping_enabled: true, docker_cleanup_failure_discord_notifications: true, failure_count: 2 },
      telegram: { telegram_enabled: false },
      slack: { slack_enabled: true, slack_webhook_url: "https://hooks.slack.com/services/T/B/FAKE", docker_cleanup_failure_slack_notifications: true, failure_count: 0 },
      pushover: { pushover_enabled: false },
      webhook: { webhook_enabled: false },
    };
    const order: string[] = [];
    const fetch: Fetch = async (url) => {
      order.push(url.startsWith("https://discord.com") ? "discord" : "slack");
      return url.startsWith("https://discord.com") ? new Response(JSON.stringify({ message: "Unknown Webhook" }), { status: 404 }) : new Response("ok");
    };
    const { sent, hosted } = hostedSpy((e) => (order.push(`email ${e.to}`), { ok: true }));
    const recorder = {
      recordFailure: async (c: Channel) => {
        const row = rows[c] as SettingsRow;
        row.failure_count = Number(row.failure_count ?? 0) + 1;
        return { failureCount: Number(row.failure_count), enabled: true };
      },
      disable: async (c: Channel) => {
        (rows[c] as SettingsRow)[`${c}_enabled`] = false;
      },
      recordSuccess: async () => undefined,
    };
    const n = buildNotification(coolify, { class: "DockerCleanupFailed", input: { server: { uuid: "srv1", name: "s" }, message: "boom" } });
    const outcomes = await notify(
      { ctx: coolify, fetch, sleep: async () => undefined, recorder, loadSettings: async () => rows, channelDisabled: { orgId: "org-1", hosted, admins: async () => ["owner@example.com"], deliveryId: "d1" } },
      n,
    );
    expect(outcomes[0]).toMatchObject({ channel: "discord", turnedOff: true });
    // The notification to Discord and Slack, then the email to the admins, then Slack's GeneralNotification.
    expect(order).toEqual(["discord", "slack", "email owner@example.com", "slack"]);
    expect(sent[0]!.html).toBe(goldens.discord!.html);
  });
});
