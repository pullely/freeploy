// Derived from coollabsio/coolify@91b7e3e:app/Traits/IncludesDeploymentCommitDetails.php and
// app/Models/Application.php::gitCommitLink()/sourceRepositoryUrl() (Apache-2.0), modified.
//
// DP-152: the commit block of the deployment emails, shown when the team's email setting
// "deployment commit details" is on. Plain strings, resolved when the notification is built.
import type { MailCommit } from "./mail-views.js";
import { escapeMailMarkdown } from "./messages.js";
import type { ApplicationData, PreviewData, ScanGateResult } from "./notification.js";
import { phpTrim } from "./php.js";
import { sshGitUrlToHttps } from "../applications/git.js";
import { filterValidateUrl, parseUrl } from "../applications/domains.js";

/** What a deployment notification reads of its ApplicationDeploymentQueue row. */
export interface DeploymentData {
  scan_gate_result?: ScanGateResult | null;
  /** The commit (a SHA, or "HEAD"). */
  commit?: string | null;
  commit_message?: string | null;
}

export interface DeploymentCommitDetails {
  sha: string | null;
  message: string | null;
  url: string | null;
  branch: string | null;
}

const EMPTY: DeploymentCommitDetails = { sha: null, message: null, url: null, branch: null };

/** Str::replaceEnd('.git', '', $s). */
function withoutGitSuffix(s: string): string {
  return s.endsWith(".git") ? s.slice(0, -4) : s;
}

/** Url::fromString($url)->withUserInfo('') (and withPath($path) when given), as Spatie's Url writes it. */
function urlWithoutUserInfo(url: string, path?: string): string | null {
  const p = parseUrl(url);
  if (!p || !p.scheme || !p.host) return null;
  let finalPath = path ?? p.path ?? "/";
  if (finalPath === "") finalPath = "/";
  if (path !== undefined && !finalPath.startsWith("/")) finalPath = "/" + finalPath;
  let out = `${p.scheme.toLowerCase()}://${p.host}${p.port !== undefined ? `:${p.port}` : ""}`;
  if (finalPath !== "/") out += finalPath;
  if (p.query) out += `?${p.query}`;
  if (p.fragment) out += `#${p.fragment}`;
  return out;
}

function isHttpScheme(url: string): boolean {
  const scheme = parseUrl(url)?.scheme;
  return scheme === "http" || scheme === "https";
}

/** Application::gitCommitLink($sha). */
export function gitCommitLink(app: ApplicationData, sha: string): string | null {
  const repository = app.git_repository ?? null;
  if (app.source_html_url && repository !== null && app.git_branch !== null && app.git_branch !== undefined) {
    let base: string;
    const https = sshGitUrlToHttps(repository);
    if (https !== null) base = withoutGitSuffix(https);
    else if (isHttpScheme(repository)) base = urlWithoutUserInfo(withoutGitSuffix(repository)) ?? repository;
    else base = `${app.source_html_url}/${repository}`;
    return app.source_html_url.includes("bitbucket") ? `${base}/commits/${sha}` : `${base}/commit/${sha}`;
  }
  if (repository === null) return null;
  const candidate = sshGitUrlToHttps(repository) ?? repository;
  if (!filterValidateUrl(candidate) || !isHttpScheme(candidate)) return null;
  const stripped = withoutGitSuffix(candidate);
  const path = parseUrl(stripped)?.path ?? "/";
  const commitPath = candidate.includes("bitbucket") ? "commits" : "commit";
  return urlWithoutUserInfo(stripped, (path.endsWith("/") ? path : path + "/") + commitPath + "/" + sha);
}

/** mb_strwidth(): East Asian wide and fullwidth characters count 2. */
function mbStrwidth(s: string): number {
  let width = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2329 && c <= 0x232a) ||
      (c >= 0x2e80 && c <= 0x303e) ||
      (c >= 0x3041 && c <= 0x33ff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0xa000 && c <= 0xa4cf) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1f64f) ||
      (c >= 0x1f900 && c <= 0x1f9ff) ||
      (c >= 0x20000 && c <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}

/** Str::limit($value, $limit): cut to the width, right-trimmed, then "...". */
function strLimit(value: string, limit: number): string {
  if (mbStrwidth(value) <= limit) return value;
  let out = "";
  let width = 0;
  for (const ch of value) {
    const w = mbStrwidth(ch);
    if (width + w > limit) break;
    out += ch;
    width += w;
  }
  return out.replace(/[ \t\n\r\0\x0B]+$/, "") + "...";
}

/** resolveDeploymentCommitDetails(): the SHA and its link, the message, and the branch (not for a preview). */
export function resolveDeploymentCommitDetails(app: ApplicationData, deployment: DeploymentData | null, preview: PreviewData | null): DeploymentCommitDetails {
  if (!deployment) return EMPTY;
  const details: DeploymentCommitDetails = { ...EMPTY };
  const commit = phpTrim(deployment.commit ?? "");
  if (/^[0-9a-f]{7,64}$/i.test(commit)) {
    details.sha = commit;
    details.url = gitCommitLink(app, commit);
  }
  // mb_scrub(): a lone surrogate is not UTF-8.
  const message = phpTrim((deployment.commit_message ?? "").replace(/[\uD800-\uDFFF]/g, (c, i: number, s: string) => {
    const code = c.charCodeAt(0);
    if (code <= 0xdbff) return /[\uDC00-\uDFFF]/.test(s[i + 1] ?? "") ? c : "?";
    return /[\uD800-\uDBFF]/.test(s[i - 1] ?? "") ? c : "?";
  }));
  if (message !== "") details.message = strLimit(message, 1000);
  if (preview === null && app.git_branch !== null && app.git_branch !== undefined && phpTrim(app.git_branch) !== "") details.branch = app.git_branch;
  return details;
}

const R = /\r\n|[\n\r\x0b\x0c\x85\u2028\u2029]/u;

/** formatCommitMessageForMail(): lines escaped and joined by hard breaks, paragraphs kept. */
function formatCommitMessageForMail(message: string): string {
  const paragraphs = message.replace(/\r\n/g, "\n").split(new RegExp(`(?:${R.source})\\s*(?:${R.source})`, "u"));
  return paragraphs
    .map((paragraph) =>
      paragraph
        .split(R)
        .map((line) => escapeMailMarkdown(phpTrim(line)))
        .filter((line) => line !== "")
        .join("\\\n"),
    )
    .filter((p) => p !== "")
    .join("\n\n");
}

/** deploymentCommitDetailsForMail($notifiable): null unless the setting is on and there is a SHA or a message. */
export function deploymentCommitDetailsForMail(details: DeploymentCommitDetails, enabled: boolean): MailCommit | null {
  if (!enabled || (details.sha === null && details.message === null)) return null;
  return {
    sha: details.sha,
    short_sha: details.sha ? details.sha.slice(0, 7) : null,
    url: details.url,
    branch: details.branch ? escapeMailMarkdown(details.branch) : null,
    message: details.message ? formatCommitMessageForMail(details.message) : null,
  };
}
