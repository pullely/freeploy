// Derived from coollabsio/coolify@91b7e3e:resources/views/emails/{test,application-deployment-success,
// application-deployment-failed,application-status-changes,application-restart-limit-reached,
// server-lost-connection,server-revived,backup-failed,backup-success,backup-success-with-s3-warning,
// scheduled-job-recovered,docker-cleanup-failed,docker-cleanup-success,image-vulnerabilities,
// notification-channel-disabled}.blade.php,
// resources/views/components/emails/{layout,header,footer,deployment-commit}.blade.php,
// app/Traits/IncludesDeploymentCommitDetails.php and vendor/laravel/framework Illuminate\Mail\Markdown::parse()
// (Apache-2.0 / MIT), modified.
//
// DP-152: the rendered email of a notification, as MailMessage::render() renders its view: the view's text as
// Blade writes it ({{ }} escaped by e(), a line that holds only a directive gone with its newline), trimmed
// (the component's slot), then Markdown::parse() — CommonMark (core; league/commonmark with
// allow_unsafe_links false, so an unsafe link loses its href) — between the layout's header and footer.
// Held to fixtures/notifications/goldens.json byte for byte. Markdown is commonmark.js, the reference
// implementation league/commonmark was ported from. Not ported: Laravel's TableExtension (GFM tables),
// which only matters when a value that goes into the Markdown (an error output, a name) is itself a table.
//
// Only the views of the classes Freeploy sends are ported (renderMailView answers null for the others).
import { HtmlRenderer, Parser, type Node } from "commonmark";
import type { PayloadContext } from "./messages.js";
import type { MailMessage } from "./notification.js";
import { e, str } from "./php.js";

/** Markdown::parse($text): CommonMark core, raw HTML kept, unsafe links and images without their URL. */
export function markdownParse(text: string): string {
  const parser = new Parser();
  const renderer = new HtmlRenderer({ safe: true }) as HtmlRenderer & {
    html_inline(node: Node): void;
    html_block(node: Node): void;
    lit(s: string): void;
    cr(): void;
  };
  // safe: true drops the href of an unsafe link (allow_unsafe_links false); raw HTML stays (html_input "allow").
  renderer.html_inline = function (node: Node) {
    this.lit(node.literal ?? "");
  };
  renderer.html_block = function (node: Node) {
    this.cr();
    this.lit(node.literal ?? "");
    this.cr();
  };
  return renderer.render(parser.parse(text));
}

/** <x-emails.layout>: the header, the slot as Markdown, the footer (config('app.name') is the brand). */
export function mailLayout(ctx: PayloadContext, slot: string): string {
  return (
    "Hello,\n" +
    markdownParse(slot.trim()) +
    "\n" +
    markdownParse("---") +
    "\n\nThank you,<br>\n" +
    e(ctx.appName) +
    "\n\n" +
    markdownParse("[Contact Support](https://coolify.io/docs/contact)") +
    "\n"
  );
}

/** The commit block of IncludesDeploymentCommitDetails::deploymentCommitDetailsForMail(). */
export interface MailCommit {
  sha: string | null;
  short_sha: string | null;
  url: string | null;
  branch: string | null;
  message: string | null;
}

/** <x-emails.deployment-commit>: nothing without a commit. */
function deploymentCommit(commit: MailCommit | null): string {
  if (!commit) return "";
  let commitLine: string | null = null;
  if (commit.short_sha) {
    const shortSha = e(commit.short_sha);
    commitLine = "**Commit:** " + (commit.url ? `[${shortSha}](` + e(commit.url) + ")" : shortSha);
    if (commit.branch) commitLine += " on " + e(commit.branch);
  }
  const messageBlock = commit.message ? "**Commit message:**\n\n" + e(commit.message) : null;
  return [commitLine, messageBlock].filter((v) => v !== null && v !== "").join("\n\n") + "\n\n";
}

type Data = Record<string, unknown>;
const v = (data: Data, key: string): string => {
  const x = data[key];
  return typeof x === "string" || typeof x === "number" || typeof x === "boolean" ? str(x) : "";
};
/** {{ $key }} */
const t = (data: Data, key: string): string => e(v(data, key));
/** PHP's truthiness (@if ($x)): null, false, 0, "" and "0" are false. */
const isFilled = (data: Data, key: string): boolean => {
  const x = data[key];
  return x !== null && x !== undefined && x !== "" && x !== "0" && x !== false && x !== 0;
};

/** Each ported view: its text once Blade has run, before the slot is trimmed. */
const VIEWS: Record<string, (ctx: PayloadContext, data: Data) => string> = {
  "emails.test": () => "\nIf you are seeing this, it means that your Email settings are correct.\n",

  "emails.application-deployment-success": (_ctx, d) =>
    "\n" +
    (d.pull_request_id === 0
      ? `A new version of ${t(d, "name")} is available at [${t(d, "fqdn")}](${t(d, "fqdn")}) .\n`
      : `Pull request #${t(d, "pull_request_id")} of ${t(d, "name")} deployed successfully\n[${t(d, "fqdn")}](${t(d, "fqdn")}).\n`) +
    "\n" +
    deploymentCommit((d.commit as MailCommit | null) ?? null) +
    `[View Deployment Logs](${t(d, "deployment_url")})\n\n`,

  "emails.application-deployment-failed": (_ctx, d) =>
    "\n" +
    (isFilled(d, "blocked")
      ? `${t(d, "blocked")}.\n\nThe image scan blocked the deployment of ${t(d, "name")}. See the Vulnerabilities page of the application for the results.\n`
      : d.pull_request_id === 0
        ? `Failed to deploy a new version of ${t(d, "name")} at [${t(d, "fqdn")}](${t(d, "fqdn")}) .\n`
        : `Failed to deploy a pull request #${t(d, "pull_request_id")} of ${t(d, "name")} at\n[${t(d, "fqdn")}](${t(d, "fqdn")}).\n`) +
    "\n" +
    deploymentCommit((d.commit as MailCommit | null) ?? null) +
    `[View Deployment Logs](${t(d, "deployment_url")})\n`,

  "emails.application-status-changes": (_ctx, d) =>
    `\n${t(d, "name")} has stopped.\n\nIf it was your intention to stop this resource, you can ignore this email.\n\nIf not, [check what is going on](${t(d, "resource_url")}).\n`,

  "emails.application-restart-limit-reached": (_ctx, d) =>
    `\n${t(d, "name")} has been automatically stopped after ${t(d, "restart_count")} restarts (limit: ${t(d, "max_restart_count")}).\n\n` +
    "The application appears to be in a restart loop. Please investigate the issue and redeploy when ready.\n\n" +
    `[Check what is going on](${t(d, "resource_url")}).\n`,

  "emails.server-lost-connection": (ctx, d) =>
    `\n${e(ctx.brand)} cannot connect to your server (${t(d, "name")}). Please check your server and make sure it is running.\n\n` +
    "All automations & integrations are turned off!\n\n" +
    "IMPORTANT: We automatically try to revive your server and turn on all automations & integrations.\n\n" +
    "If you have any questions, please contact us.\n",

  "emails.server-revived": (_ctx, d) =>
    `\nYour server (${t(d, "name")}) was offline for a while, but it is back online now. All automations & integrations are turned on again.\n`,

  "emails.backup-failed": (_ctx, d) =>
    `\nDatabase backup for ${t(d, "name")} ${isFilled(d, "database_name") ? `(db:${t(d, "database_name")})` : ""} with frequency of ${t(d, "frequency")} was FAILED.\n\n` +
    `### Reason\n\n${t(d, "output")}\n\n` +
    (d.reminder !== null && d.reminder !== undefined ? `${t(d, "reminder")}\n` : ""),

  "emails.backup-success": (_ctx, d) =>
    `\nDatabase backup for ${t(d, "name")} ${isFilled(d, "database_name") ? `(db:${t(d, "database_name")})` : ""} with frequency of ${t(d, "frequency")} was successful.\n`,

  "emails.backup-success-with-s3-warning": (_ctx, d) =>
    `\nDatabase backup for ${t(d, "name")} ${isFilled(d, "database_name") ? `(db:${t(d, "database_name")})` : ""} with frequency of ${t(d, "frequency")} succeeded locally but failed to upload to the backup storage.\n\n` +
    `Storage Error: ${t(d, "s3_error")}\n\n` +
    (isFilled(d, "s3_storage_url") ? `Check Storage Configuration: ${t(d, "s3_storage_url")}\n` : ""),

  "emails.scheduled-job-recovered": (ctx, d) =>
    `\n${t(d, "title")}\n\nThe last run succeeded after failed runs.\n\n` +
    (isFilled(d, "url") ? `Click [here](${t(d, "url")}) to open it in ${e(ctx.brand)}.\n` : ""),

  "emails.docker-cleanup-failed": (_ctx, d) =>
    `\nDocker Cleanup on ${t(d, "name")} FAILED with the following error:\n\n<pre>\n${t(d, "text")}\n</pre>\n\n` +
    (d.reminder !== null && d.reminder !== undefined ? `${t(d, "reminder")}\n` : "") +
    "\n",

  // DP-218: ExploitedProblemFound and VulnerabilityDigest.
  "emails.image-vulnerabilities": (_ctx, d) => {
    const resources = (Array.isArray(d.resources) ? d.resources : []) as Data[];
    const ignores = (Array.isArray(d.ignores) ? d.ignores : []) as Data[];
    const servers = (Array.isArray(d.servers) ? d.servers : []) as Data[];
    let out = `\n${t(d, "intro")}\n`;
    if (resources.length > 0) {
      out += "\n## Resources\n\n";
      for (const r of resources) {
        out += isFilled(r, "url") ? `### [${t(r, "name")}](${t(r, "url")})\n` : `### ${t(r, "name")}\n`;
        out += "\n";
        if (v(r, "summary") !== "") out += `${t(r, "summary")}\n\n`;
        for (const why of Array.isArray(r.why) ? (r.why as unknown[]) : []) out += `- ${e(str(why as string))}\n`;
        out += "\n";
      }
    }
    if (ignores.length > 0) {
      out += "## Ignores that end within 7 days\n\n";
      for (const i of ignores) out += `- ${t(i, "subject")}${e(isFilled(i, "resource") ? " on " + v(i, "resource") : " on all resources")}, ends on ${t(i, "expires_at")}\n`;
      out += "\n";
    }
    if (servers.length > 0) {
      out += "## Servers whose scans failed for 2 days\n\n";
      for (const server of servers) out += `- [${t(server, "name")}](${t(server, "url")})\n`;
      out += "\n";
    }
    return out + `---\n\nSee all results on the [Security page](${t(d, "url")}).\n`;
  },

  // DP-240: TracksDeliveryFailures::sendChannelDisabledEmail() (channel-disabled.ts).
  "emails.notification-channel-disabled": (ctx, d) =>
    `\n${e(ctx.brand)} could not send ${t(d, "channel")} notifications for your team ${t(d, "failures")} times in a row, so we disabled ${t(d, "channel")} notifications.\n\n` +
    `Reason: ${t(d, "reason")}\n\n` +
    `Please fix the settings and enable ${t(d, "channel")} notifications again [here](${t(d, "url")}).\n`,

  "emails.docker-cleanup-success": (_ctx, d) =>
    `\nDocker Cleanup on ${t(d, "name")} succeeded with the following message:\n\n\n<pre>\n${t(d, "text")}\n</pre>\n\n`,
};

/** The views Freeploy renders. */
export const PORTED_MAIL_VIEWS = Object.keys(VIEWS);

/** MailMessage::render(): the HTML of the view in its layout, or null when the view is not ported. */
export function renderMailView(ctx: PayloadContext, mail: MailMessage): string | null {
  const view = VIEWS[mail.view];
  if (!view) return null;
  return mailLayout(ctx, view(ctx, mail.data ?? {}));
}
