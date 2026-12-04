// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Webhook/Github.php (manual, normal,
// handleWorkflowJob, githubPushComparedFiles), app/Http/Controllers/Webhook/Concerns/*.php,
// app/Jobs/ProcessGithubPullRequestWebhook.php, app/Actions/Application/CleanupPreviewDeployment.php,
// app/Models/ApplicationPreview.php (generate_preview_fqdn, generatedPreviewDomain, recordSameRepository),
// app/Models/{Application,Server}.php (isDeployable, isPRDeployable, isFunctional) and
// bootstrap/helpers/shared.php (handleError) (Apache-2.0), modified.
//
// GitHub's webhooks: /webhooks/source/github/events (a GitHub App's, signed with the App's webhook secret)
// and /webhooks/source/github/events/manual (a repository's own webhook, signed with the application's manual
// secret). The signature is checked as Coolify checks it — HMAC-SHA256 of the raw body, compared in constant
// time — before anything of the delivery is acted on, and the answers are Coolify's answers.
//
// A pull request is handed to ProcessGithubPullRequestWebhook (run in-line here, after the answer is made, as Coolify's
// queue runs it after its answer): its preview row is created as Coolify creates it.
//
// DP-144: where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound (the deps carry `startDeployment`, the org context
// `queueDeployment`), a push to a deployable application is queued with queue_application_deployment() (is_webhook, the
// pushed commit) and answered "Deployment queued."; an opened, synchronized or reopened pull request queues its preview's
// deployment (the pull request, its head commit, git_type github); a closed one deletes the preview's pull request comment
// and runs CleanupPreviewDeployment (a Workflow instance, deployments/preview-jobs.ts). The deployments that start are
// handed to their Workflow after the transaction. Without the bindings a push still answers Freeploy's "not available
// yet" in place of "Deployment queued.", and a pull request's deployment is not queued.
import type {
  DeployApplicationPreviewRow,
  DeployDeploymentRow,
  DeployGithubAppRow,
  DeployOauthSourceRow,
  DeployWebhookApplicationRow,
  NewSkippedDeployment,
  OauthSourceKind,
  WebhookTarget,
} from "@saas/db/deploy";
import type { QueueOutcome } from "../deployments/service.js";
import type { PreviewJobParams } from "../deployments/preview-jobs.js";
import { sendPullRequestComment } from "./pr-comments.js";
import {
  dataGet,
  InvalidWebhookPayload,
  isWebhookBranchDeletionPush,
  manualWebhookRepositoryFullName,
  manualWebhookRepositoryMatches,
  manualWebhookRepositoryPattern,
  readGithubPullRequestPayload,
  shouldSkipDeploy,
  shouldSkipDeployAny,
  UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE,
  webhookCommitSha,
  webhookPayloadDatabaseId,
  webhookPushBranch,
  webhookPushChangedFiles,
  webhookPushCommitMessages,
  webhookPushMatchesWatchPaths,
  matchWatchPaths,
  type Payload,
  type PullRequestPayload,
} from "./webhook-payload.js";
import { githubCommitMessage, githubCommitRangeFiles, githubPullRequestFiles, type GithubAppCredentials, type InstallationTokens, type SourceHttp } from "./github.js";
import { hmacSha256Hex, hashEquals } from "./signatures.js";
import { newPublicId } from "../helpers/names.js";
import { generatedPreviewDomain } from "./preview-domain.js";
import { handleWorkflowJob, type WorkflowJobDeps } from "./github-workflow-job.js";

/** What a receiver answers: Laravel's response($content), a string (text/html) or a JSON value. */
export interface WebhookAnswer {
  status: number;
  body: string | unknown[] | Record<string, unknown>;
  headers?: Record<string, string>;
}

/** The delivery as the receiver reads it. */
export interface WebhookDelivery {
  headers: Headers;
  /** The raw body, exactly as signed. */
  raw: string;
}

/** One org's rows, inside its withOrg() transaction. */
export interface WebhookOrgContext {
  orgId: string;
  githubApp(id: string | number): Promise<DeployGithubAppRow | null>;
  decrypt(column: string, stored: string): Promise<string>;
  applications(ids: Array<string | number>): Promise<DeployWebhookApplicationRow[]>;
  githubAppApplications(githubAppId: string | number, repositoryProjectId: number, branch: string | null): Promise<DeployWebhookApplicationRow[]>;
  credentials(app: DeployGithubAppRow): Promise<GithubAppCredentials>;
  findPreview(applicationId: string | number, pullRequestId: number): Promise<DeployApplicationPreviewRow | null>;
  insertPreview(preview: { uuid: string; applicationId: string | number; pullRequestId: number; pullRequestHtmlUrl: string; gitType: string; dockerComposeDomains: string | null }): Promise<DeployApplicationPreviewRow>;
  updatePreview(id: string | number, changes: { fqdn?: string | null; domain_port_overrides?: Record<string, number> | null; is_same_repository?: boolean }): Promise<void>;
  previewHasDeployments(applicationId: string | number, pullRequestId: number): Promise<boolean>;
  /**
   * DP-149: generate_preview_fqdn_compose() of a Docker Compose application's new preview (its pull request parse runs
   * on the application's rows) — where previews can be deployed; without it the preview keeps the application's domains.
   */
  generateComposePreviewDomains?(applicationId: string | number, preview: DeployApplicationPreviewRow): Promise<void>;
  deletePreview(id: string | number): Promise<boolean>;
  insertSkippedDeployment(deployment: Omit<NewSkippedDeployment, "orgId">): Promise<void>;
  /** GithubAppPermissionJob, best effort. */
  syncPermissions(app: DeployGithubAppRow): Promise<void>;
  /** DP-144: queue_application_deployment() in this transaction, where deployments can run; throws DeploymentError. */
  queueDeployment?(applicationUuid: string, options: WebhookQueueOptions): Promise<QueueOutcome | null>;
  /** DP-153: a GitLab or Gitea App of the org by id (its webhook token or secret encrypted), for Gitlab/Gitea::normal(). */
  oauthSource?(kind: OauthSourceKind, id: string | number): Promise<DeployOauthSourceRow | null>;
  /** DP-153: the applications of a GitLab or Gitea App's repository[, on the branch], by id. */
  oauthSourceApplications?(kind: OauthSourceKind, sourceId: string | number, repositoryProjectId: number, branch: string | null): Promise<DeployWebhookApplicationRow[]>;
  /** DP-223: the workflow_job demand's rows, run event and jobs, where the runner jobs can run. */
  runnerDemand?(app: DeployGithubAppRow): WorkflowJobDeps;
  /**
   * DP-271: claims a relayed delivery (X-GitHub-Delivery) in this transaction — false when it was already acted on, so
   * a retried relay does nothing (deploy.platform_github_deliveries).
   */
  claimDelivery?(deliveryId: string, event: string): Promise<boolean>;
  /** DP-271: the answer's status on the claimed delivery. */
  recordDeliveryAnswer?(deliveryId: string, status: number): Promise<void>;
}

/** What a webhook queues a deployment with (DP-144). */
export interface WebhookQueueOptions {
  commit: string | null;
  pullRequestId?: number;
  gitType?: string | null;
}

export interface WebhookDeps {
  /** asPlatformAdmin(): which org's App this is. */
  githubAppTarget(appId: number, installationId: number | null): Promise<WebhookTarget | null>;
  /** asPlatformAdmin(): which orgs' applications a manual webhook may be for. */
  manualTargets(pattern: string, branches: string[] | null): Promise<WebhookTarget[]>;
  /** DP-153, asPlatformAdmin(): the GitLab or Gitea Apps that have a webhook token or secret, across orgs. */
  oauthSourceTargets?(kind: OauthSourceKind): Promise<WebhookTarget[]>;
  inOrg<T>(orgId: string, fn: (ctx: WebhookOrgContext) => Promise<T>): Promise<T>;
  http: SourceHttp;
  tokens: InstallationTokens;
  now: () => Date;
  /** DP-144: ApplicationDeploymentJob::dispatch() of a deployment the delivery started, after its transaction. */
  startDeployment?(orgId: string, deployment: DeployDeploymentRow): Promise<void>;
  /** DP-144: CleanupPreviewDeployment::run() of a closed pull request's preview. */
  cleanupPreview?(orgId: string, applicationUuid: string, params: PreviewJobParams): Promise<void>;
}

export const WEBHOOK_MESSAGES = {
  /** Freeploy's, in place of "Deployment queued.": queue_application_deployment() needs the SSH executor. */
  deployUnavailable: "Deploying the application needs the SSH executor, which is not available yet.",
} as const;

const text = (body: string, status = 200): WebhookAnswer => ({ status, body });
const json = (body: unknown[] | Record<string, unknown>, status = 200): WebhookAnswer => ({ status, body });

/** Server::isFunctional(): reachable, usable, not disabled, a real IP. */
export function serverIsFunctional(app: Pick<DeployWebhookApplicationRow, "server_id" | "server_is_reachable" | "server_is_usable" | "server_force_disabled" | "server_ip">): boolean {
  return (
    app.server_id !== null &&
    Boolean(app.server_is_reachable) &&
    Boolean(app.server_is_usable) &&
    app.server_force_disabled === false &&
    !(app.server_ip === null || app.server_ip.trim() === "" || ["1.2.3.4", "0.0.0.0", "::"].includes(app.server_ip))
  );
}

/** $applications->groupBy(fn ($app) => $app->destination->server_id), flattened: by server in order of first appearance. */
function byServer<T extends { server_id: string | number | null }>(applications: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const a of applications) {
    const key = String(a.server_id ?? "");
    const group = groups.get(key);
    if (group) group.push(a);
    else groups.set(key, [a]);
  }
  return [...groups.values()].flat();
}

/** Str::after($header, 'sha256='). */
const afterSha256 = (value: string | null): string => {
  const v = value ?? "";
  const at = v.indexOf("sha256=");
  return at === -1 ? v : v.slice(at + "sha256=".length);
};

/** $request->collect(): the JSON body for a JSON request, else the form fields. */
export function requestPayload(delivery: WebhookDelivery): Payload {
  const type = delivery.headers.get("content-type") ?? "";
  if (type.includes("/json") || type.includes("+json")) {
    try {
      const parsed: unknown = JSON.parse(delivery.raw);
      return parsed !== null && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  const form: Record<string, string> = {};
  new URLSearchParams(delivery.raw).forEach((v, k) => (form[k] = v));
  return form;
}

// ── The PR job ─────────────────────────────────────────────────────────────────────────────────────────

export interface PullRequestJob {
  application: DeployWebhookApplicationRow;
  githubApp: DeployGithubAppRow | null;
  pr: PullRequestPayload;
  fullName: string;
}

const deploymentPath = (a: DeployWebhookApplicationRow, deploymentUuid: string): string => `/project/${a.project_uuid}/environment/${a.environment_uuid}/application/${a.uuid}/deployment/${deploymentUuid}`;

/** ProcessGithubPullRequestWebhook::recordSkippedDeployment(): a finished, skipped row with the reason. */
async function recordSkippedDeployment(ctx: WebhookOrgContext, deps: WebhookDeps, job: PullRequestJob, reason: string, details: string[] = []): Promise<void> {
  const uuid = newPublicId();
  const { application } = job;
  const timestamp = deps.now().toISOString().replace(/\.\d{3}Z$/, ".000000Z");
  await ctx.insertSkippedDeployment({
    applicationId: application.id,
    applicationName: application.name,
    deploymentUuid: uuid,
    deploymentUrl: deploymentPath(application, uuid),
    serverId: application.server_id,
    serverName: application.server_name,
    destinationId: application.destination_id,
    pullRequestId: job.pr.pullRequestId,
    commit: job.pr.commitSha,
    commitMessage: reason,
    gitType: "github",
    logs: [reason, ...details].map((line, i) => ({ command: null, output: line.trim(), type: "stdout", timestamp, hidden: false, batch: 1, order: i + 1 })),
  });
}

export { generatedPreviewDomain };

/**
 * ProcessGithubPullRequestWebhook::handle(). Opened, synchronize and reopened: the skip markers, the fork
 * rule, the watch paths, then the preview row (created once, with generate_preview_fqdn()) and
 * recordSameRepository(); the deployment Coolify queues next needs the SSH executor and is not queued.
 * Closed: CleanupPreviewDeployment — nothing happens on a server that is not functional; on a functional one
 * the preview row goes when nothing of it can be on the server (no deployment of the pull request was ever
 * queued), as DeleteResourceJob would find nothing to stop; otherwise stopping it needs the SSH executor.
 */
export async function processGithubPullRequest(ctx: WebhookOrgContext, deps: WebhookDeps, job: PullRequestJob): Promise<DeployDeploymentRow | null> {
  const { application, pr } = job;
  const githubApp = job.githubApp ? await ctx.credentials(job.githubApp) : null;
  if (pr.action === "closed" || pr.action === "close") {
    const found = await ctx.findPreview(application.id, pr.pullRequestId);
    if (!found) return null;
    if (deps.cleanupPreview) {
      // DP-144: ApplicationPullRequestUpdateJob::dispatchSync(CLOSED) — the comment deleted —, then CleanupPreviewDeployment.
      try {
        await sendPullRequestComment(
          { github: { http: deps.http, tokens: deps.tokens }, baseUrl: "", now: deps.now, saveCommentId: async () => undefined },
          { name: application.name, uuid: application.uuid, project_uuid: application.project_uuid, environment_uuid: application.environment_uuid, build_pack: application.build_pack, git_repository: application.git_repository ?? "" },
          { pull_request_id: found.pull_request_id, fqdn: found.fqdn, docker_compose_domains: found.docker_compose_domains, pull_request_issue_comment_id: found.pull_request_issue_comment_id },
          githubApp ?? (await sourceCredentials(ctx, application)),
          "closed",
          null,
        );
      } finally {
        await deps.cleanupPreview(ctx.orgId, application.uuid, { orgId: ctx.orgId, job: "cleanup-preview", applicationId: String(application.id), pullRequestId: pr.pullRequestId, previewId: String(found.id), closed: true });
      }
      return null;
    }
    // Without the executor: nothing happens on a server that is not functional; on a functional one the preview row goes
    // when nothing of it can be on the server (no deployment of the pull request was ever queued).
    if (!serverIsFunctional(application)) return null;
    if (!(await ctx.previewHasDeployments(application.id, pr.pullRequestId))) await ctx.deletePreview(found.id);
    return null;
  }
  if (!["opened", "synchronize", "reopened"].includes(pr.action)) return null;
  if (!application.is_preview_deployments_enabled) return null;
  const [owner = "", repo = ""] = job.fullName.split("/");
  const headCommitMessage = await githubCommitMessage(deps.http, deps.tokens, githubApp, owner, repo, pr.commitSha);
  if (shouldSkipDeployAny([pr.pullRequestTitle, headCommitMessage])) {
    await recordSkippedDeployment(ctx, deps, job, "Skipped the preview deployment: the pull request title or the head commit message contains a skip marker ([skip ci] or [skip cd]).");
    return null;
  }
  if (pr.isForkPullRequest && !application.is_pr_deployments_public_enabled) {
    await recordSkippedDeployment(ctx, deps, job, "Skipped the preview deployment: the pull request comes from a fork and public PR deployments are disabled.");
    return null;
  }
  let changedFiles: string[] | null = [];
  if (pr.action === "synchronize" && pr.beforeSha && pr.afterSha) changedFiles = await githubCommitRangeFiles(deps.http, deps.tokens, githubApp, owner, repo, pr.beforeSha, pr.afterSha);
  else if (pr.action === "opened" || pr.action === "reopened") changedFiles = await githubPullRequestFiles(deps.http, deps.tokens, githubApp, owner, repo, pr.pullRequestId);
  if (application.watch_paths !== null && application.watch_paths.trim() !== "" && changedFiles !== null) {
    const paths = application.watch_paths.split("\n");
    if (matchWatchPaths(changedFiles, paths).length === 0) {
      await recordSkippedDeployment(ctx, deps, job, "Skipped the preview deployment: no changed file matches the watch paths.", [
        `Watch paths: ${paths
          .map((p) => p.trim())
          .filter((p) => p !== "" && p !== "0")
          .join(", ")}`,
        `Changed files (${changedFiles.length}): ${changedFiles.slice(0, 50).join(", ")}${changedFiles.length > 50 ? ", ..." : ""}`,
      ]);
      return null;
    }
  }
  await ensurePreview(ctx, application, { pullRequestId: pr.pullRequestId, pullRequestHtmlUrl: pr.pullRequestHtmlUrl, gitType: "github" }, !pr.isForkPullRequest);
  // DP-144: queue_application_deployment(pull_request_id, commit: the head, is_webhook, git_type: 'github'), where it can run.
  if (!ctx.queueDeployment) return null;
  const outcome = await ctx.queueDeployment(application.uuid, { commit: pr.commitSha, pullRequestId: pr.pullRequestId, gitType: "github" });
  return outcome && outcome.status === "queued" ? outcome.dispatch : null;
}

/**
 * The preview of a pull request, created once — ApplicationPreview::create() with generate_preview_fqdn(), or a Docker
 * Compose application's docker_compose_domains and generate_preview_fqdn_compose() (DP-149) — then recordSameRepository().
 * Shared by every provider's receiver (DP-153).
 */
export async function ensurePreview(
  ctx: WebhookOrgContext,
  application: DeployWebhookApplicationRow,
  pr: { pullRequestId: number; pullRequestHtmlUrl: string; gitType: string },
  isSameRepository: boolean,
): Promise<DeployApplicationPreviewRow> {
  let preview = await ctx.findPreview(application.id, pr.pullRequestId);
  if (!preview) {
    const compose = application.build_pack === "dockercompose";
    preview = await ctx.insertPreview({
      uuid: newPublicId(),
      applicationId: application.id,
      pullRequestId: pr.pullRequestId,
      pullRequestHtmlUrl: pr.pullRequestHtmlUrl,
      gitType: pr.gitType,
      dockerComposeDomains: compose ? application.docker_compose_domains : null,
    });
    // generate_preview_fqdn(), or a Compose application's generate_preview_fqdn_compose() (DP-149).
    if (compose) await ctx.generateComposePreviewDomains?.(application.id, preview);
    else if (application.fqdn !== null && application.fqdn !== "" && application.fqdn !== "0") {
      const source = application.fqdn.includes(",") ? application.fqdn.split(",")[0]! : application.fqdn;
      const overrides = application.domain_port_overrides !== null && typeof application.domain_port_overrides === "object" ? (application.domain_port_overrides as Record<string, number>) : null;
      const generated = generatedPreviewDomain(source, application.preview_url_template, pr.pullRequestId, overrides, newPublicId());
      await ctx.updatePreview(preview.id, { fqdn: generated.url, domain_port_overrides: generated.port !== null ? { [generated.url]: generated.port } : null });
    }
  }
  if (Boolean(preview.is_same_repository) !== isSameRepository) await ctx.updatePreview(preview.id, { is_same_repository: isSameRepository });
  return preview;
}

/** $application->source of a manual webhook's application: its GitHub App's credentials, or null (public or none). */
async function sourceCredentials(ctx: WebhookOrgContext, application: DeployWebhookApplicationRow): Promise<GithubAppCredentials | null> {
  if (application.source_type !== "App\\Models\\GithubApp" || application.source_id === null || String(application.source_id) === "0") return null;
  const app = await ctx.githubApp(application.source_id);
  return app && !app.is_public ? ctx.credentials(app) : null;
}

/** queue_application_deployment() of a push (DP-144): the outcome, a full queue, or Freeploy's refusal. */
export type PushQueued = { kind: "queued" | "skipped"; status: string; message: string; deploymentUuid: string; dispatch: DeployDeploymentRow | null } | { kind: "full"; message: string } | { kind: "refused"; message: string };

/** queue_application_deployment() of a webhook; a pull request's preview with `pr` (DP-153). */
export async function queuePush(ctx: WebhookOrgContext, application: DeployWebhookApplicationRow, commit: string | null, pr?: { pullRequestId: number; gitType: string }): Promise<PushQueued> {
  if (!ctx.queueDeployment) return { kind: "refused", message: WEBHOOK_MESSAGES.deployUnavailable };
  try {
    const outcome = await ctx.queueDeployment(application.uuid, { commit: commit ?? "HEAD", ...(pr ? { pullRequestId: pr.pullRequestId, gitType: pr.gitType } : {}) });
    if (!outcome) return { kind: "refused", message: "Application not found." };
    if (outcome.status === "skipped") return { kind: "skipped", status: "skipped", message: outcome.message, deploymentUuid: outcome.deploymentUuid, dispatch: null };
    return { kind: "queued", status: "queued", message: outcome.message, deploymentUuid: outcome.deploymentUuid, dispatch: outcome.dispatch };
  } catch (e) {
    const status = (e as { status?: unknown }).status;
    const message = e instanceof Error ? e.message : String(e);
    if (status === 409) return { kind: "full", message };
    if (typeof status === "number") return { kind: "refused", message };
    throw e;
  }
}

/** response($message, 429)->header('Retry-After', 60) */
export const queueFull = (message: string): WebhookAnswer => ({ status: 429, body: message, headers: { "Retry-After": "60" } });

// ── The receivers ───────────────────────────────────────────────────────────────────────────────────────

/** What the receiver hands to the PR job after it answered. */
export type AfterAnswer = () => Promise<void>;

export interface Handled {
  answer: WebhookAnswer;
  after: AfterAnswer[];
}

/**
 * The deploy step of a push: what Coolify answers with queue_application_deployment()'s result, here the
 * "not available yet" of a deployment that cannot be queued.
 */
const pushUnavailable = (application: DeployWebhookApplicationRow, manual: boolean): Record<string, unknown> =>
  manual
    ? { application: application.name, status: "failed", message: WEBHOOK_MESSAGES.deployUnavailable, application_uuid: application.uuid, application_name: application.name }
    : { status: "failed", message: WEBHOOK_MESSAGES.deployUnavailable, application_uuid: application.uuid, application_name: application.name, deployment_uuid: null };

/** Github::manual(). */
export async function githubManualWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const event = (delivery.headers.get("X-GitHub-Event") ?? "").toLowerCase();
    const signature = afterSha256(delivery.headers.get("X-Hub-Signature-256"));
    const contentType = delivery.headers.get("Content-Type");
    let payload: Payload = requestPayload(delivery);
    if (event === "ping") return { answer: text("pong"), after };
    if (contentType !== "application/json") {
      const form = dataGet(payload, "payload");
      if (typeof form === "string") {
        try {
          payload = JSON.parse(form) as Payload;
        } catch {
          payload = null;
        }
      } else payload = null;
    }
    let branch: string | null = null;
    let fullName: unknown = null;
    let commit: string | null = null;
    let changedFiles: string[] | null = null;
    let skip = false;
    let pr: PullRequestPayload | null = null;
    if (event === "push") {
      branch = webhookPushBranch(dataGet(payload, "ref"));
      fullName = dataGet(payload, "repository.full_name");
      commit = webhookCommitSha(payload, "after");
      changedFiles = webhookPushChangedFiles(payload);
      skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
    }
    if (event === "pull_request") {
      pr = readGithubPullRequestPayload(payload);
      branch = pr.branch;
      fullName = dataGet(payload, "repository.full_name");
    }
    if (event !== "push" && event !== "pull_request") return { answer: text(`Nothing to do. Event '${event}' is not supported.`), after };
    if (!branch || (event === "pull_request" && pr!.action !== "closed" && !pr!.baseBranch)) return { answer: text("Nothing to do. No branch found in the request."), after };
    if (event === "push" && isWebhookBranchDeletionPush(payload)) return { answer: text("Nothing to do. Branch deleted."), after };
    const name = manualWebhookRepositoryFullName(fullName);
    if (name === null) return { answer: text("Nothing to do. Invalid repository."), after };
    const matchedBranch = event === "push" ? branch : pr!.action === "closed" ? null : pr!.baseBranch;
    const targets = await deps.manualTargets(manualWebhookRepositoryPattern(name), matchedBranch === null ? null : [matchedBranch]);
    // One withOrg() per org; the applications in Coolify's order (by id, then by server).
    const byOrg = new Map<string, Array<string | number>>();
    for (const t of targets) byOrg.set(t.org_id, [...(byOrg.get(t.org_id) ?? []), t.id]);
    const loaded: Array<{ orgId: string; app: DeployWebhookApplicationRow; secret: string | null }> = [];
    for (const [orgId, ids] of byOrg) {
      const rows = await deps.inOrg(orgId, async (ctx) =>
        Promise.all(
          (await ctx.applications(ids))
            .filter((a) => manualWebhookRepositoryMatches(a.git_repository, name))
            .map(async (app) => ({ orgId, app, secret: app.manual_webhook_secret_github ? await ctx.decrypt("applications.manual_webhook_secret_github", app.manual_webhook_secret_github) : null })),
        ),
      );
      loaded.push(...rows);
    }
    loaded.sort((a, b) => Number(a.app.id) - Number(b.app.id));
    if (loaded.length === 0) return { answer: json([{ ...UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE }]), after };
    const payloads: Array<Record<string, unknown>> = [];
    const failure = (): Record<string, unknown> => ({ ...UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE });
    for (const { orgId, app, secret } of byServer(loaded.map((l) => ({ ...l, server_id: l.app.server_id })))) {
      if (secret === null || secret === "") {
        payloads.push(failure());
        continue;
      }
      if (!hashEquals(signature, await hmacSha256Hex(secret, delivery.raw))) {
        payloads.push(failure());
        continue;
      }
      if (!serverIsFunctional(app)) {
        payloads.push({ application: app.name, status: "failed", message: "Server is not functional." });
        continue;
      }
      if (event === "push") {
        if (!app.is_auto_deploy_enabled) {
          payloads.push({ status: "failed", message: "Deployments disabled.", application_uuid: app.uuid, application_name: app.name });
        } else if (!webhookPushMatchesWatchPaths(app.watch_paths, changedFiles)) {
          payloads.push({
            status: "failed",
            message: "Changed files do not match watch paths. Ignoring deployment.",
            application_uuid: app.uuid,
            application_name: app.name,
            details: { changed_files: changedFiles, watch_paths: (app.watch_paths ?? "").split("\n") },
          });
        } else if (skip) {
          payloads.push({ application: app.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]. Skipping deployment.", application_uuid: app.uuid, application_name: app.name });
        } else if (deps.startDeployment) {
          // DP-144: queue_application_deployment(commit, is_webhook), where it can run.
          const queued = await deps.inOrg(orgId, (ctx) => (ctx.queueDeployment ? queuePush(ctx, app, commit) : Promise.resolve<PushQueued>({ kind: "refused", message: WEBHOOK_MESSAGES.deployUnavailable })));
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          if (queued.kind === "skipped") payloads.push({ application: app.name, status: "skipped", message: queued.message });
          else if (queued.kind === "refused") payloads.push({ application: app.name, status: "failed", message: queued.message, application_uuid: app.uuid, application_name: app.name });
          else {
            if (queued.dispatch) {
              const started = queued.dispatch;
              after.push(() => deps.startDeployment!(orgId, started));
            }
            payloads.push({ application: app.name, status: "success", message: "Deployment queued.", application_uuid: app.uuid, application_name: app.name, deployment_uuid: queued.deploymentUuid });
          }
        } else {
          void commit;
          payloads.push(pushUnavailable(app, true));
        }
      }
      if (event === "pull_request") {
        if (!app.is_preview_deployments_enabled && pr!.action !== "closed") {
          payloads.push({ application: app.name, status: "failed", message: "Preview deployments disabled." });
          continue;
        }
        const job: PullRequestJob = { application: app, githubApp: null, pr: pr!, fullName: name };
        after.push(async () => {
          const started = await deps.inOrg(orgId, (ctx) => processGithubPullRequest(ctx, deps, job));
          if (started) await deps.startDeployment?.(orgId, started);
        });
        payloads.push({ application: app.name, status: "queued", message: "PR webhook received, processing queued." });
      }
    }
    // manualWebhookResponse(): only the authorized payloads; none authorized answers as unauthenticated.
    const authorized = payloads.filter((p) => !(p.status === UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE.status && p.message === UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE.message && Object.keys(p).length === 2));
    if (authorized.length === 0 && payloads.length > 0) return { answer: json([{ ...UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE }]), after: [] };
    return { answer: json(authorized), after };
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: text(e.message), after: [] };
    throw e;
  }
}

/** Github::handleWorkflowJob() with no runner configuration: what Coolify answers then (where the runner jobs cannot run). */
function workflowJob(app: DeployGithubAppRow, payload: Payload): WebhookAnswer {
  const action = dataGet(payload, "action");
  const rawJobId = dataGet(payload, "workflow_job.id");
  const jobId = typeof rawJobId === "number" ? Math.trunc(rawJobId) : typeof rawJobId === "string" && /^\s*[+-]?\d/.test(rawJobId) ? parseInt(rawJobId, 10) : 0;
  if (!(jobId > 0)) return text("Nothing to do. No workflow job found.");
  const installationId = dataGet(payload, "installation.id");
  const numeric = typeof installationId === "number" || (typeof installationId === "string" && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(installationId));
  if (app.installation_id === null || !numeric || Math.trunc(Number(installationId)) !== Number(app.installation_id)) return text("Nothing to do. The job belongs to another installation of the GitHub App.");
  if (action === "queued") return text("Nothing to do. No runner configuration matches the job labels.");
  if (action === "completed") return text("Queued runner cancelled.");
  return text("Nothing to do.");
}

/** Github::normal(). */
export async function githubAppWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const event = (delivery.headers.get("X-GitHub-Event") ?? "").toLowerCase();
    const targetId = delivery.headers.get("X-GitHub-Hook-Installation-Target-Id");
    const signature = afterSha256(delivery.headers.get("X-Hub-Signature-256"));
    const payload = requestPayload(delivery);
    if (event === "ping") return { answer: text("pong"), after };
    const installation = dataGet(payload, "installation.id");
    const installationId = typeof installation === "number" ? Math.trunc(installation) : typeof installation === "string" && /^\s*\d+\s*$/.test(installation) ? Number(installation) : null;
    // Without the header Coolify asks where('app_id', null), which finds its public source (app_id NULL, no
    // secret): "Invalid signature." Freeploy has no such row, so it answers that at once.
    if (targetId === null) return { answer: text("Invalid signature."), after };
    // app_id is an integer column: a target id that is not one names no App.
    const target = targetId !== null && /^\d{1,10}$/.test(targetId) && Number(targetId) <= 2147483647 ? await deps.githubAppTarget(Number(targetId), installationId) : null;
    if (!target) return { answer: text("Nothing to do. No GitHub App found."), after };
    return await deps.inOrg(target.org_id, async (ctx): Promise<Handled> => {
      const app = await ctx.githubApp(target.id);
      if (!app) return { answer: text("Nothing to do. No GitHub App found."), after };
      const secret = app.webhook_secret ? await ctx.decrypt("github_apps.webhook_secret", app.webhook_secret) : null;
      if (secret === null || secret === "") return { answer: text("Invalid signature."), after };
      if (!hashEquals(signature, await hmacSha256Hex(secret, delivery.raw))) return { answer: text("Invalid signature."), after };
      if (event === "installation" || event === "installation_repositories") {
        if (dataGet(payload, "action") === "new_permissions_accepted") after.push(() => deps.inOrg(target.org_id, (c) => c.syncPermissions(app)));
        return { answer: text("cool"), after };
      }
      return verifiedGithubAppEvent(deps, ctx, target.org_id, app, event, payload, after);
    });
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: text(e.message), after: [] };
    throw e;
  }
}

/**
 * DP-247: a delivery of the Freeploy GitHub App, relayed by api-edge after integrations-worker checked its signature with
 * the platform App's webhook secret (once, at the one ingress URL every tenant shares) and routed it by installation id
 * to the org's connection, whose source row is `githubAppId`. From here it is Github::normal() after its signature check:
 * the same deployments, previews, pull request cleanup and runner demand as a team's own App.
 */
export async function platformGithubAppWebhook(deps: WebhookDeps, delivery: WebhookDelivery, route: { orgId: string; githubAppId: string | number }): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const event = (delivery.headers.get("X-GitHub-Event") ?? "").toLowerCase();
    const payload = requestPayload(delivery);
    if (event === "ping") return { answer: text("pong"), after };
    return await deps.inOrg(route.orgId, async (ctx): Promise<Handled> => {
      const app = await ctx.githubApp(route.githubAppId);
      if (!app) return { answer: text("Nothing to do. No GitHub App found."), after };
      return verifiedGithubAppEvent(deps, ctx, route.orgId, app, event, payload, after);
    });
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: text(e.message), after: [] };
    throw e;
  }
}

/** Github::normal() once the delivery is the App's: workflow_job, push and pull_request. */
async function verifiedGithubAppEvent(deps: WebhookDeps, ctx: WebhookOrgContext, orgId: string, app: DeployGithubAppRow, event: string, payload: Payload, after: AfterAnswer[]): Promise<Handled> {
  const target = { org_id: orgId };
  if (event === "workflow_job") {
    // DP-223: the demand, where the runner jobs can run; else Coolify's answers for an App without configurations.
    if (!ctx.runnerDemand) return { answer: workflowJob(app, payload), after };
    const handled = await handleWorkflowJob(ctx.runnerDemand(app), app, payload);
    return { answer: text(handled.answer), after: [...after, ...handled.after] };
  }
  let id: number | null = null;
  let branch: string | null = null;
  let commit: string | null = null;
  let changedFiles: string[] | null = null;
  let skip = false;
  let pr: PullRequestPayload | null = null;
  let fullName: string | null = null;
  if (event === "push") {
    id = webhookPayloadDatabaseId(payload, "repository.id");
    branch = webhookPushBranch(dataGet(payload, "ref"));
    commit = webhookCommitSha(payload, "after");
    changedFiles = webhookPushChangedFiles(payload);
    skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
  }
  if (event === "pull_request") {
    id = webhookPayloadDatabaseId(payload, "repository.id");
    pr = readGithubPullRequestPayload(payload);
    branch = pr.branch;
    fullName = manualWebhookRepositoryFullName(dataGet(payload, "repository.full_name"));
    if (fullName === null) return { answer: text("Nothing to do. Invalid repository."), after };
  }
  if (event !== "push" && event !== "pull_request") return { answer: text(`Nothing to do. Event '${event}' is not supported.`), after };
  if (!id || !branch || (event === "pull_request" && pr!.action !== "closed" && !pr!.baseBranch)) return { answer: text("Nothing to do. No id or branch found."), after };
  if (event === "push" && isWebhookBranchDeletionPush(payload)) return { answer: text("Nothing to do. Branch deleted."), after };
  let applications: DeployWebhookApplicationRow[];
  if (event === "push") {
    applications = await ctx.githubAppApplications(app.id, id, branch);
    if (applications.length === 0) return { answer: text(`Nothing to do. No applications found with branch '${branch}'.`), after };
    if (applications.some((a) => a.watch_paths !== null && a.watch_paths.trim() !== "")) {
      // githubPushComparedFiles(): the net change of the push, from the compare API.
      const before = webhookCommitSha(payload, "before");
      const afterSha = webhookCommitSha(payload, "after");
      const name = manualWebhookRepositoryFullName(dataGet(payload, "repository.full_name"));
      if (before !== null && afterSha !== null && name !== null && !/^0+$/.test(before)) {
        const [owner, repo] = [name.slice(0, name.indexOf("/")), name.slice(name.indexOf("/") + 1)];
        changedFiles = (await githubCommitRangeFiles(deps.http, deps.tokens, await ctx.credentials(app), owner, repo, before, afterSha)) ?? changedFiles;
      }
    }
  } else {
    applications = await ctx.githubAppApplications(app.id, id, pr!.action !== "closed" ? pr!.baseBranch : null);
    if (applications.length === 0) return { answer: text(`Nothing to do. No applications found with branch '${pr!.baseBranch ?? ""}'.`), after };
  }
  const payloads: Array<Record<string, unknown>> = [];
  for (const application of byServer(applications)) {
    if (!serverIsFunctional(application)) {
      payloads.push({ status: "failed", message: "Server is not functional.", application_uuid: application.uuid, application_name: application.name });
      continue;
    }
    if (event === "push") {
      if (!application.is_auto_deploy_enabled) {
        payloads.push({ status: "failed", message: "Deployments disabled.", application_uuid: application.uuid, application_name: application.name });
      } else if (!webhookPushMatchesWatchPaths(application.watch_paths, changedFiles)) {
        payloads.push({
          status: "failed",
          message: "Changed files do not match watch paths. Ignoring deployment.",
          application_uuid: application.uuid,
          application_name: application.name,
          details: { changed_files: changedFiles, watch_paths: (application.watch_paths ?? "").split("\n") },
        });
      } else if (skip) {
        payloads.push({ application: application.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]. Skipping deployment.", application_uuid: application.uuid, application_name: application.name });
      } else if (deps.startDeployment && ctx.queueDeployment) {
        // DP-144: queue_application_deployment(commit, is_webhook), where it can run.
        const queued = await queuePush(ctx, application, commit);
        if (queued.kind === "full") return { answer: queueFull(queued.message), after };
        if (queued.kind === "refused") payloads.push({ status: "failed", message: queued.message, application_uuid: application.uuid, application_name: application.name, deployment_uuid: null });
        else {
          if (queued.dispatch) {
            const started = queued.dispatch;
            after.push(() => deps.startDeployment!(target.org_id, started));
          }
          payloads.push({ status: queued.status, message: queued.message, application_uuid: application.uuid, application_name: application.name, deployment_uuid: queued.deploymentUuid });
        }
      } else {
        void commit;
        payloads.push(pushUnavailable(application, false));
      }
    }
    if (event === "pull_request") {
      if (!application.is_preview_deployments_enabled && pr!.action !== "closed") {
        payloads.push({ application: application.name, status: "failed", message: "Preview deployments disabled." });
        continue;
      }
      const job: PullRequestJob = { application, githubApp: app, pr: pr!, fullName: fullName! };
      after.push(async () => {
        const started = await deps.inOrg(target.org_id, (c) => processGithubPullRequest(c, deps, job));
        if (started) await deps.startDeployment?.(target.org_id, started);
      });
      payloads.push({ application: application.name, status: "queued", message: "PR webhook received, processing queued." });
    }
  }
  return { answer: json(payloads), after };
}
