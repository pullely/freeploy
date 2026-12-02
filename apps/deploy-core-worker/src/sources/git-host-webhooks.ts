// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Webhook/{Gitlab,Gitea,Bitbucket}.php (normal, manual,
// normalizeSystemHookPayload, readMergeRequestPayload, readPullRequestPayload, bitbucketPushedBranches),
// app/Http/Controllers/Webhook/Concerns/{MatchesManualWebhookApplications,ValidatesPreviewDeploymentRepository}.php and
// app/Models/{GitlabApp,GiteaApp}.php (findByWebhookToken, findBySignature) (Apache-2.0), modified.
//
// DP-153: the GitLab, Gitea and Bitbucket webhooks, beside GitHub's (github-webhook.ts):
//
//   /webhooks/source/gitlab/events          Gitlab::normal()     a GitLab App's projects (X-Gitlab-Token: the App's webhook token)
//   /webhooks/source/gitlab/events/manual   Gitlab::manual()     a project's own webhook (the application's GitLab secret as the token)
//   /webhooks/source/gitea/events           Gitea::normal()      a Gitea / Forgejo App's repositories (HMAC-SHA256 with the App's secret)
//   /webhooks/source/gitea/events/manual    Gitea::manual()      a repository's own webhook (X-Hub-Signature-256 with the application's Gitea secret)
//   /webhooks/source/bitbucket/events/manual Bitbucket::manual() a repository's own webhook (X-Hub-Signature "sha256=…" with the application's Bitbucket secret)
//
// The token or signature is checked as Coolify checks it (hash_equals(), HMAC-SHA256 over the raw body) before anything
// of the delivery is acted on, and every answer is Coolify's, word for word: a push queues the application's deployment
// with queue_application_deployment(is_webhook, the pushed commit); an opened or updated merge / pull request creates the
// preview (generate_preview_fqdn(), recordSameRepository()) and queues its deployment (its git_type); a closed, merged,
// rejected or fulfilled one runs CleanupPreviewDeployment — a Workflow instance (deployments/preview-jobs.ts), started
// after the answer. Unlike GitHub's, these controllers do all of it before they answer. Where SSH_SESSION and
// DEPLOYMENT_WORKFLOW are not bound a deployment is answered with Freeploy's "not available yet", and a closed preview
// goes when nothing of it can be on the server.
//
// Not ported: the failed-authentication throttle of manual webhooks (ThrottlesManualWebhookFailures — GitHub's port does
// not have it either), the audit log lines, and TransferFinishChecklist::recordWebhook() (no server transfer checklist).
import type { DeployApplicationPreviewRow, DeployWebhookApplicationRow, OauthSourceKind } from "@saas/db/deploy";
import {
  ensurePreview,
  queueFull,
  queuePush,
  requestPayload,
  serverIsFunctional,
  WEBHOOK_MESSAGES,
  type AfterAnswer,
  type Handled,
  type PushQueued,
  type WebhookAnswer,
  type WebhookDelivery,
  type WebhookDeps,
  type WebhookOrgContext,
} from "./github-webhook.js";
import {
  dataGet,
  InvalidWebhookPayload,
  isWebhookBranchDeletionPush,
  manualWebhookRepositoryFullName,
  manualWebhookRepositoryMatches,
  manualWebhookRepositoryPattern,
  shouldSkipDeploy,
  shouldSkipDeployAny,
  UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE,
  webhookCommitSha,
  webhookPayloadDatabaseId,
  webhookPayloadString,
  webhookPayloadUrl,
  webhookPullRequestId,
  webhookPushBranch,
  webhookPushChangedFiles,
  webhookPushCommitMessages,
  webhookPushMatchesWatchPaths,
  webhookString,
  type Payload,
} from "./webhook-payload.js";
import { hashEquals, hmacSha256Hex } from "./signatures.js";

type Body = Record<string, unknown>;

const text = (body: string, status = 200): WebhookAnswer => ({ status, body });
const json = (body: unknown[] | Body, status = 200): WebhookAnswer => ({ status, body });
const failure = (): Body => ({ ...UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE });
const isFailure = (p: Body): boolean => Object.keys(p).length === 2 && p.status === UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE.status && p.message === UNAUTHENTICATED_MANUAL_WEBHOOK_FAILURE.message;

/** Str::after($value, 'sha256=') */
const afterSha256 = (value: string | null): string => {
  const v = value ?? "";
  const at = v.indexOf("sha256=");
  return at === -1 ? v : v.slice(at + "sha256=".length);
};

/** PHP's trim() */
const phpTrim = (value: string): string => value.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
const isScalar = (value: unknown): value is string | number | boolean => typeof value === "string" || typeof value === "number" || typeof value === "boolean";
/** (string) of a scalar */
const phpString = (value: string | number | boolean): string => (typeof value === "boolean" ? (value ? "1" : "") : String(value));

/** isPreviewDeploymentRepositoryTrusted(): the webhook's own repository is the target, and the source is it too or public previews are on. */
export function isPreviewDeploymentRepositoryTrusted(sourceRepository: unknown, targetRepository: unknown, webhookRepository: unknown, publicPreviewsEnabled: boolean): boolean {
  const identities = [sourceRepository, targetRepository, webhookRepository];
  if (identities.some((identity) => !isScalar(identity) || phpTrim(phpString(identity)) === "")) return false;
  const [source, target, webhook] = identities.map((identity) => phpTrim(phpString(identity as string | number | boolean)));
  if (!hashEquals(target!, webhook!)) return false;
  return hashEquals(source!, target!) || publicPreviewsEnabled;
}

/** isPreviewFromSameRepository(): only a branch in the repository itself deploys the Compose file of its pull request. */
export function isPreviewFromSameRepository(sourceRepository: unknown, targetRepository: unknown): boolean {
  if (!isScalar(sourceRepository) || !isScalar(targetRepository) || phpTrim(phpString(targetRepository)) === "") return false;
  return hashEquals(phpTrim(phpString(targetRepository)), phpTrim(phpString(sourceRepository)));
}

/** manualWebhookResponse(): only the authorized payloads; none authorized answers as unauthenticated. */
function manualWebhookResponse(payloads: Body[], after: AfterAnswer[]): Handled {
  const authorized = payloads.filter((p) => !isFailure(p));
  if (authorized.length === 0 && payloads.length > 0) return { answer: json([failure()]), after: [] };
  return { answer: json(authorized), after };
}

/** One application a manual webhook may be for, with its provider's secret (decrypted in its org). */
interface ManualApplication {
  orgId: string;
  app: DeployWebhookApplicationRow;
  secret: string | null;
}

/**
 * manualWebhookApplications(): the applications whose repository is the payload's (on the branches, when given), by id,
 * each with the decrypted manual secret of the provider.
 */
async function manualWebhookApplications(deps: WebhookDeps, provider: "gitlab" | "gitea" | "bitbucket", fullName: string, branches: string[] | null): Promise<ManualApplication[]> {
  const targets = await deps.manualTargets(manualWebhookRepositoryPattern(fullName), branches);
  const byOrg = new Map<string, Array<string | number>>();
  for (const t of targets) byOrg.set(t.org_id, [...(byOrg.get(t.org_id) ?? []), t.id]);
  const column = `manual_webhook_secret_${provider}` as const;
  const loaded: ManualApplication[] = [];
  for (const [orgId, ids] of byOrg) {
    const rows = await deps.inOrg(orgId, async (ctx) =>
      Promise.all(
        (await ctx.applications(ids))
          .filter((a) => manualWebhookRepositoryMatches(a.git_repository, fullName))
          .map(async (app) => ({ orgId, app, secret: app[column] ? await ctx.decrypt(`applications.${column}`, app[column]!) : null })),
      ),
    );
    loaded.push(...rows);
  }
  return loaded.sort((a, b) => Number(a.app.id) - Number(b.app.id));
}

/** What a queued deployment leaves to do after the answer: its Workflow instance. */
function dispatchAfter(deps: WebhookDeps, orgId: string, queued: PushQueued, after: AfterAnswer[]): void {
  if (queued.kind === "queued" && queued.dispatch && deps.startDeployment) {
    const started = queued.dispatch;
    after.push(() => deps.startDeployment!(orgId, started));
  }
}

/** queue_application_deployment() of a push, where deployments can run. */
const queueApplication = (deps: WebhookDeps, ctx: WebhookOrgContext, application: DeployWebhookApplicationRow, commit: string | null): Promise<PushQueued> =>
  deps.startDeployment ? queuePush(ctx, application, commit) : Promise.resolve({ kind: "refused", message: WEBHOOK_MESSAGES.deployUnavailable });

/** The preview of a merge / pull request (created once, its repository recorded), then its deployment queued. */
async function queuePreview(
  deps: WebhookDeps,
  ctx: WebhookOrgContext,
  application: DeployWebhookApplicationRow,
  pr: { pullRequestId: number; pullRequestHtmlUrl: string | null; gitType: string; commit: string | null; sameRepository: boolean },
): Promise<PushQueued> {
  await ensurePreview(ctx, application, { pullRequestId: pr.pullRequestId, pullRequestHtmlUrl: pr.pullRequestHtmlUrl ?? "", gitType: pr.gitType }, pr.sameRepository);
  if (!deps.startDeployment) return { kind: "refused", message: WEBHOOK_MESSAGES.deployUnavailable };
  return queuePush(ctx, application, pr.commit, { pullRequestId: pr.pullRequestId, gitType: pr.gitType });
}

/**
 * CleanupPreviewDeployment::run() of a closed merge / pull request's preview (on a functional server): a Workflow
 * instance after the answer, or, without the executor, the preview row when nothing of it can be on the server.
 */
async function cleanupPreview(deps: WebhookDeps, ctx: WebhookOrgContext, application: DeployWebhookApplicationRow, pullRequestId: number, found: DeployApplicationPreviewRow, after: AfterAnswer[]): Promise<void> {
  if (deps.cleanupPreview) {
    const params = { orgId: ctx.orgId, job: "cleanup-preview" as const, applicationId: String(application.id), pullRequestId, previewId: String(found.id), closed: true };
    after.push(() => deps.cleanupPreview!(ctx.orgId, application.uuid, params));
    return;
  }
  if (!(await ctx.previewHasDeployments(application.id, pullRequestId))) await ctx.deletePreview(found.id);
}

/** The applications' watch paths as Coolify answers them: str($watch_paths)->explode("\n"). */
const watchPathsOf = (application: DeployWebhookApplicationRow): string[] => (application.watch_paths ?? "").split("\n");

// ── GitLab ──────────────────────────────────────────────────────────────────────────────────────────────

interface MergeRequest {
  action: string | null;
  pullRequestId: number;
  pullRequestHtmlUrl: string | null;
  commit: string | null;
  skipDeploy: boolean;
}

/** Gitlab::readMergeRequestPayload(), in its order of reads. */
function readMergeRequestPayload(payload: Payload): MergeRequest {
  const title = webhookPayloadString(payload, "object_attributes.title");
  return {
    action: webhookPayloadString(payload, "object_attributes.action"),
    pullRequestId: webhookPullRequestId(payload, "object_attributes.iid"),
    pullRequestHtmlUrl: webhookPayloadUrl(payload, "object_attributes.url"),
    commit: webhookCommitSha(payload, "object_attributes.last_commit.id"),
    skipDeploy: shouldSkipDeployAny([title, dataGet(payload, "object_attributes.last_commit.message")]),
  };
}

/** Gitlab::normalizeSystemHookPayload(): a system hook's push has `event_name` and a top-level `project_id`. */
function normalizeSystemHookPayload(payload: Payload): Payload {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const p = { ...(payload as Body) };
  if (!("object_kind" in p) && "event_name" in p) p.object_kind = p.event_name;
  const project = p.project;
  if (project !== null && typeof project === "object" && !Array.isArray(project) && !("id" in project) && "project_id" in p) p.project = { id: p.project_id, ...(project as Body) };
  return p;
}

const GITLAB_OPEN_ACTIONS = ["open", "opened", "synchronize", "reopened", "reopen", "update"];
const GITLAB_CLOSE_ACTIONS = ["closed", "close", "merge"];

/** The org's GitLab or Gitea App that a delivery authenticates, by the lowest id across orgs, or null. */
async function findOauthSource(deps: WebhookDeps, kind: OauthSourceKind, matches: (secret: string) => Promise<boolean>): Promise<{ orgId: string; id: string | number } | null> {
  const targets = (await deps.oauthSourceTargets?.(kind)) ?? [];
  const byOrg = new Map<string, Array<string | number>>();
  for (const t of targets) byOrg.set(t.org_id, [...(byOrg.get(t.org_id) ?? []), t.id]);
  let found: { orgId: string; id: string | number } | null = null;
  for (const [orgId, ids] of byOrg) {
    const hit = await deps.inOrg(orgId, async (ctx) => {
      for (const id of ids) {
        if (found !== null && Number(id) > Number(found.id)) break;
        const source = await ctx.oauthSource?.(kind, id);
        const stored = kind === "gitlab" ? source?.webhook_token : source?.webhook_secret;
        if (!stored) continue;
        let secret: string;
        try {
          secret = await ctx.decrypt(kind === "gitlab" ? "gitlab_apps.webhook_token" : "gitea_apps.webhook_secret", stored);
        } catch {
          // GitlabApp's accessor: a value that does not decrypt is a legacy plaintext token.
          secret = stored;
        }
        if (secret !== "" && (await matches(secret))) return id;
      }
      return null;
    });
    if (hit !== null && (found === null || Number(hit) < Number(found.id))) found = { orgId, id: hit };
  }
  return found;
}

/** Gitlab::normal(): a GitLab App's projects, authenticated by the App's webhook token. */
export async function gitlabAppWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    let payload = requestPayload(delivery);
    if (delivery.headers.get("X-Gitlab-Event") === "System Hook") payload = normalizeSystemHookPayload(payload);
    const token = delivery.headers.get("X-Gitlab-Token");
    const objectKind = webhookString(dataGet(payload, "object_kind"));
    if (objectKind !== "push" && objectKind !== "merge_request") return { answer: json({ status: "failed", message: "Event not allowed. Only push and merge_request events are allowed." }), after };
    if (token === null || token === "" || token === "0") return { answer: json({ status: "failed", message: "Missing X-Gitlab-Token header." }, 401), after };
    const source = await findOauthSource(deps, "gitlab", async (secret) => hashEquals(secret, token));
    if (!source) return { answer: json({ status: "failed", message: "Invalid webhook token." }, 401), after };
    const projectId = webhookPayloadDatabaseId(payload, "project.id", true)!;
    return await deps.inOrg(source.orgId, async (ctx): Promise<Handled> => {
      const payloads: Body[] = [];
      const applications = (branch: string | null) => ctx.oauthSourceApplications!("gitlab", source.id, projectId, branch);
      if (objectKind === "push") {
        const branch = webhookPushBranch(dataGet(payload, "ref"));
        if (!branch) return { answer: json({ status: "failed", message: "No branch found in the request." }), after };
        if (isWebhookBranchDeletionPush(payload)) return { answer: json({ status: "skipped", message: "Nothing to do. Branch deleted." }), after };
        const commit = webhookCommitSha(payload, "after");
        const changedFiles = webhookPushChangedFiles(payload);
        const skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
        for (const application of await applications(branch)) {
          const pushed = await appPush(deps, ctx, application, { commit, changedFiles, skip }, after);
          if ("full" in pushed) return { answer: queueFull(pushed.full), after };
          payloads.push(pushed.payload);
        }
      }
      if (objectKind === "merge_request") {
        const branch = webhookString(dataGet(payload, "object_attributes.source_branch"));
        const baseBranch = webhookString(dataGet(payload, "object_attributes.target_branch"));
        if (!branch || !baseBranch) return { answer: json({ status: "failed", message: "No branch found in the request." }), after };
        const mr = readMergeRequestPayload(payload);
        for (const application of await applications(GITLAB_CLOSE_ACTIONS.includes(mr.action ?? "") ? null : baseBranch)) {
          if (!serverIsFunctional(application)) {
            payloads.push({ application: application.name, status: "failed", message: "Server is not functional" });
            continue;
          }
          if (GITLAB_OPEN_ACTIONS.includes(mr.action ?? "")) {
            if (!application.is_preview_deployments_enabled) {
              payloads.push({ application: application.name, status: "failed", message: "Preview deployments disabled" });
              continue;
            }
            const [sourceProject, targetProject] = [dataGet(payload, "object_attributes.source_project_id"), dataGet(payload, "object_attributes.target_project_id")];
            if (!isPreviewDeploymentRepositoryTrusted(sourceProject, targetProject, dataGet(payload, "project.id"), application.is_pr_deployments_public_enabled)) continue;
            if (mr.skipDeploy) {
              payloads.push({ application: application.name, status: "skipped", message: "PR title or latest commit contains [skip cd] or [skip ci]." });
              continue;
            }
            const queued = await queuePreview(deps, ctx, application, { pullRequestId: mr.pullRequestId, pullRequestHtmlUrl: mr.pullRequestHtmlUrl, gitType: "gitlab", commit: mr.commit, sameRepository: isPreviewFromSameRepository(sourceProject, targetProject) });
            if (queued.kind === "full") return { answer: queueFull(queued.message), after };
            dispatchAfter(deps, ctx.orgId, queued, after);
            payloads.push(appQueuedPayload(application, queued));
          } else if (GITLAB_CLOSE_ACTIONS.includes(mr.action ?? "")) {
            const found = await ctx.findPreview(application.id, mr.pullRequestId);
            if (found) {
              await cleanupPreview(deps, ctx, application, mr.pullRequestId, found, after);
              payloads.push({ application: application.name, status: "success", message: "Preview deployment closed." });
            }
          }
        }
      }
      return { answer: json(payloads), after };
    });
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: json({ status: "failed", message: e.message }), after: [] };
    throw e;
  }
}

/** A push to an App's application, as Gitlab::normal() and Gitea::normal() answer it. */
async function appPush(
  deps: WebhookDeps,
  ctx: WebhookOrgContext,
  application: DeployWebhookApplicationRow,
  push: { commit: string | null; changedFiles: string[] | null; skip: boolean },
  after: AfterAnswer[],
): Promise<{ payload: Body } | { full: string }> {
  if (!serverIsFunctional(application)) return { payload: { application: application.name, status: "failed", message: "Server is not functional" } };
  if (!application.is_auto_deploy_enabled) return { payload: { application: application.name, status: "failed", message: "Deployments disabled" } };
  if (!webhookPushMatchesWatchPaths(application.watch_paths, push.changedFiles)) return { payload: { application: application.name, status: "failed", message: "Changed files do not match watch paths." } };
  if (push.skip) return { payload: { application: application.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]." } };
  const queued = await queueApplication(deps, ctx, application, push.commit);
  if (queued.kind === "full") return { full: queued.message };
  dispatchAfter(deps, ctx.orgId, queued, after);
  return { payload: appQueuedPayload(application, queued) };
}

/** ['application' => …, 'status' => $result['status'], 'message' => $result['message']] (or Freeploy's refusal). */
const appQueuedPayload = (application: DeployWebhookApplicationRow, queued: Exclude<PushQueued, { kind: "full" }>): Body =>
  queued.kind === "refused" ? { application: application.name, status: "failed", message: queued.message } : { application: application.name, status: queued.status, message: queued.message };

/** Gitlab::manual(): a project's own webhook, its token the application's GitLab secret. */
export async function gitlabManualWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const payload = requestPayload(delivery);
    const token = delivery.headers.get("X-Gitlab-Token");
    const event = webhookString(dataGet(payload, "object_kind"));
    if (event !== "push" && event !== "merge_request") return { answer: json([{ status: "failed", message: "Event not allowed. Only push and merge_request events are allowed." }]), after };
    // A delivery without a token does not try a secret.
    if (token === null || token === "" || token === "0") return { answer: json([failure()]), after };
    let branch: string | null = null;
    let baseBranch: string | null = null;
    let commit: string | null = null;
    let changedFiles: string[] | null = null;
    let skip = false;
    let mr: MergeRequest | null = null;
    const fullNameRaw = dataGet(payload, "project.path_with_namespace");
    if (event === "push") {
      branch = webhookPushBranch(dataGet(payload, "ref"));
      if (!branch) return { answer: json([{ status: "failed", message: "Nothing to do. No branch found in the request." }]), after };
      if (isWebhookBranchDeletionPush(payload)) return { answer: json([{ status: "skipped", message: "Nothing to do. Branch deleted." }]), after };
      commit = webhookCommitSha(payload, "after");
      changedFiles = webhookPushChangedFiles(payload);
      skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
    } else {
      branch = webhookString(dataGet(payload, "object_attributes.source_branch"));
      baseBranch = webhookString(dataGet(payload, "object_attributes.target_branch"));
      if (!branch || !baseBranch) return { answer: json([{ status: "failed", message: "Nothing to do. No branch found in the request." }]), after };
      mr = readMergeRequestPayload(payload);
    }
    const fullName = manualWebhookRepositoryFullName(fullNameRaw);
    if (fullName === null) return { answer: json([{ status: "failed", message: "Nothing to do. Invalid repository." }]), after };
    const branches = event === "push" ? [branch] : GITLAB_CLOSE_ACTIONS.includes(mr!.action ?? "") ? null : [baseBranch!];
    const loaded = await manualWebhookApplications(deps, "gitlab", fullName, branches);
    if (loaded.length === 0) return { answer: json([failure()]), after };
    const payloads: Body[] = [];
    for (const { orgId, app, secret } of loaded) {
      if (secret === null || secret === "" || secret === "0" || !hashEquals(secret, token)) {
        payloads.push(failure());
        continue;
      }
      if (!serverIsFunctional(app)) {
        payloads.push({ application: app.name, status: "failed", message: "Server is not functional" });
        continue;
      }
      const ids = { application_uuid: app.uuid, application_name: app.name };
      if (event === "push") {
        if (!app.is_auto_deploy_enabled) {
          payloads.push({ status: "failed", message: "Deployments disabled", ...ids });
        } else if (!webhookPushMatchesWatchPaths(app.watch_paths, changedFiles)) {
          payloads.push({ status: "failed", message: "Changed files do not match watch paths. Ignoring deployment.", ...ids, details: { changed_files: changedFiles, watch_paths: watchPathsOf(app) } });
        } else if (skip) {
          payloads.push({ application: app.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]. Skipping deployment.", ...ids });
        } else {
          const queued = await deps.inOrg(orgId, (ctx) => queueApplication(deps, ctx, app, commit));
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          dispatchAfter(deps, orgId, queued, after);
          if (queued.kind === "skipped") payloads.push({ status: queued.status, message: queued.message, ...ids });
          else if (queued.kind === "refused") payloads.push({ status: "failed", message: queued.message, ...ids });
          else payloads.push({ status: "success", message: "Deployment queued.", ...ids });
        }
      } else {
        const m = mr!;
        if (GITLAB_OPEN_ACTIONS.includes(m.action ?? "")) {
          if (!app.is_preview_deployments_enabled) {
            payloads.push({ application: app.name, status: "failed", message: "Preview deployments disabled" });
            continue;
          }
          const [sourceProject, targetProject] = [dataGet(payload, "object_attributes.source_project_id"), dataGet(payload, "object_attributes.target_project_id")];
          if (!isPreviewDeploymentRepositoryTrusted(sourceProject, targetProject, dataGet(payload, "project.id"), app.is_pr_deployments_public_enabled)) continue;
          if (m.skipDeploy) {
            payloads.push({ application: app.name, status: "skipped", message: "PR title or latest commit contains [skip cd] or [skip ci]. Skipping preview deployment." });
            continue;
          }
          const queued = await deps.inOrg(orgId, (ctx) =>
            queuePreview(deps, ctx, app, { pullRequestId: m.pullRequestId, pullRequestHtmlUrl: m.pullRequestHtmlUrl, gitType: "gitlab", commit: m.commit, sameRepository: isPreviewFromSameRepository(sourceProject, targetProject) }),
          );
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          dispatchAfter(deps, orgId, queued, after);
          payloads.push(manualPreviewQueuedPayload(app, queued, "Preview Deployment queued"));
        } else if (GITLAB_CLOSE_ACTIONS.includes(m.action ?? "")) {
          payloads.push(await manualClose(deps, orgId, app, m.pullRequestId, after));
        } else {
          payloads.push({ application: app.name, status: "failed", message: "No action found. Contact us for debugging." });
        }
      }
    }
    return manualWebhookResponse(payloads, after);
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: json([{ status: "failed", message: e.message }]), after: [] };
    throw e;
  }
}

/** A manual webhook's preview deployment, as answered: skipped with the queue's message, or queued with the provider's words. */
const manualPreviewQueuedPayload = (application: DeployWebhookApplicationRow, queued: Exclude<PushQueued, { kind: "full" }>, queuedMessage: string): Body =>
  queued.kind === "skipped"
    ? { application: application.name, status: "skipped", message: queued.message }
    : queued.kind === "refused"
      ? { application: application.name, status: "failed", message: queued.message }
      : { application: application.name, status: "success", message: queuedMessage };

/** A manual webhook's closed merge / pull request: its preview cleaned up, or none found. */
async function manualClose(deps: WebhookDeps, orgId: string, application: DeployWebhookApplicationRow, pullRequestId: number, after: AfterAnswer[]): Promise<Body> {
  return deps.inOrg(orgId, async (ctx) => {
    const found = await ctx.findPreview(application.id, pullRequestId);
    if (!found) return { application: application.name, status: "failed", message: "No preview deployment found." };
    await cleanupPreview(deps, ctx, application, pullRequestId, found, after);
    return { application: application.name, status: "success", message: "Preview deployment closed." };
  });
}

// ── Gitea ───────────────────────────────────────────────────────────────────────────────────────────────

interface GiteaPullRequest {
  action: string | null;
  pullRequestId: number;
  pullRequestHtmlUrl: string | null;
  commit: string | null;
  skipDeploy: boolean;
}

/** Gitea::readPullRequestPayload(), in its order of reads. */
function readGiteaPullRequestPayload(payload: Payload): GiteaPullRequest {
  return {
    action: webhookPayloadString(payload, "action"),
    pullRequestId: webhookPullRequestId(payload, "number"),
    pullRequestHtmlUrl: webhookPayloadUrl(payload, "pull_request.html_url"),
    // Gitea sends the head commit in pull_request.head.sha; newer versions also send it as after.
    commit: webhookCommitSha(payload, "pull_request.head.sha") ?? webhookCommitSha(payload, "after"),
    skipDeploy: shouldSkipDeployAny([webhookPayloadString(payload, "pull_request.title")]),
  };
}

/** X-Gitea-Event, else X-Forgejo-Event, lowercased. */
const giteaEvent = (headers: Headers): string => (headers.get("X-Gitea-Event") ?? headers.get("X-Forgejo-Event") ?? "").toLowerCase();

/** $request->isJson() */
const isJson = (delivery: WebhookDelivery): boolean => {
  const type = delivery.headers.get("content-type") ?? "";
  return type.includes("/json") || type.includes("+json");
};

/** A form delivery's `payload` field, decoded; null when it is not a string or not JSON. */
function formPayload(payload: Payload): Payload {
  const form = dataGet(payload, "payload");
  if (typeof form !== "string") return null;
  try {
    return JSON.parse(form) as Payload;
  } catch {
    return null;
  }
}

const GITEA_OPEN_ACTIONS = ["opened", "synchronized", "reopened"];

/** Gitea::normal(): a Gitea / Forgejo App's repositories, signed with the App's webhook secret. */
export async function giteaAppWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const event = giteaEvent(delivery.headers);
    if (event === "ping") return { answer: text("pong"), after };
    if (event !== "push" && event !== "pull_request") return { answer: json({ status: "failed", message: "Event not allowed. Only push and pull_request events are allowed." }), after };
    let signature = delivery.headers.get("X-Gitea-Signature") ?? delivery.headers.get("X-Forgejo-Signature") ?? "";
    if (signature === "") signature = afterSha256(delivery.headers.get("X-Hub-Signature-256"));
    if (signature === "") return { answer: json({ status: "failed", message: "Missing webhook signature." }, 401), after };
    const source = await findOauthSource(deps, "gitea", async (secret) => hashEquals(await hmacSha256Hex(secret, delivery.raw), signature));
    if (!source) return { answer: json({ status: "failed", message: "Invalid webhook signature." }, 401), after };
    let payload = requestPayload(delivery);
    if (!isJson(delivery)) payload = formPayload(payload);
    const repositoryId = webhookPayloadDatabaseId(payload, "repository.id", true)!;
    return await deps.inOrg(source.orgId, async (ctx): Promise<Handled> => {
      const payloads: Body[] = [];
      const applications = (branch: string) => ctx.oauthSourceApplications!("gitea", source.id, repositoryId, branch);
      if (event === "push") {
        const branch = webhookPushBranch(dataGet(payload, "ref"));
        if (!branch) return { answer: json({ status: "failed", message: "No branch found in the request." }), after };
        if (isWebhookBranchDeletionPush(payload)) return { answer: json({ status: "skipped", message: "Nothing to do. Branch deleted." }), after };
        const commit = webhookCommitSha(payload, "after");
        const changedFiles = webhookPushChangedFiles(payload);
        const skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
        for (const application of await applications(branch)) {
          const pushed = await appPush(deps, ctx, application, { commit, changedFiles, skip }, after);
          if ("full" in pushed) return { answer: queueFull(pushed.full), after };
          payloads.push(pushed.payload);
        }
      }
      if (event === "pull_request") {
        const branch = webhookString(dataGet(payload, "pull_request.head.ref"));
        const baseBranch = webhookString(dataGet(payload, "pull_request.base.ref"));
        if (!branch || !baseBranch) return { answer: json({ status: "failed", message: "No branch found in the request." }), after };
        const pr = readGiteaPullRequestPayload(payload);
        for (const application of await applications(baseBranch)) {
          if (!serverIsFunctional(application)) {
            payloads.push({ application: application.name, status: "failed", message: "Server is not functional" });
            continue;
          }
          if (GITEA_OPEN_ACTIONS.includes(pr.action ?? "")) {
            if (!application.is_preview_deployments_enabled) {
              payloads.push({ application: application.name, status: "failed", message: "Preview deployments disabled" });
              continue;
            }
            const [head, base] = [dataGet(payload, "pull_request.head.repo.id"), dataGet(payload, "pull_request.base.repo.id")];
            if (!isPreviewDeploymentRepositoryTrusted(head, base, dataGet(payload, "repository.id"), application.is_pr_deployments_public_enabled)) continue;
            if (pr.skipDeploy) {
              payloads.push({ application: application.name, status: "skipped", message: "PR title contains [skip cd] or [skip ci]." });
              continue;
            }
            const queued = await queuePreview(deps, ctx, application, { pullRequestId: pr.pullRequestId, pullRequestHtmlUrl: pr.pullRequestHtmlUrl, gitType: "gitea", commit: pr.commit, sameRepository: isPreviewFromSameRepository(head, base) });
            if (queued.kind === "full") return { answer: queueFull(queued.message), after };
            dispatchAfter(deps, ctx.orgId, queued, after);
            payloads.push(appQueuedPayload(application, queued));
          } else if (pr.action === "closed") {
            const found = await ctx.findPreview(application.id, pr.pullRequestId);
            if (found) {
              await cleanupPreview(deps, ctx, application, pr.pullRequestId, found, after);
              payloads.push({ application: application.name, status: "success", message: "Preview deployment closed." });
            }
          }
        }
      }
      return { answer: json(payloads), after };
    });
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: json({ status: "failed", message: e.message }), after: [] };
    throw e;
  }
}

/** Gitea::manual(): a repository's own webhook, signed with the application's Gitea secret. */
export async function giteaManualWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const event = giteaEvent(delivery.headers);
    const signature = afterSha256(delivery.headers.get("X-Hub-Signature-256"));
    let payload = requestPayload(delivery);
    if (event === "ping") return { answer: text("pong"), after };
    if (event !== "push" && event !== "pull_request") return { answer: text(`Nothing to do. Event '${event}' is not supported.`), after };
    if (delivery.headers.get("Content-Type") !== "application/json") payload = formPayload(payload);
    let branch: string | null = null;
    let baseBranch: string | null = null;
    let fullNameRaw: unknown = null;
    let commit: string | null = null;
    let changedFiles: string[] | null = null;
    let skip = false;
    let pr: GiteaPullRequest | null = null;
    if (event === "push") {
      branch = webhookPushBranch(dataGet(payload, "ref"));
      fullNameRaw = dataGet(payload, "repository.full_name");
      commit = webhookCommitSha(payload, "after");
      changedFiles = webhookPushChangedFiles(payload);
      skip = shouldSkipDeploy(webhookPushCommitMessages(payload));
    } else {
      fullNameRaw = dataGet(payload, "repository.full_name");
      branch = webhookString(dataGet(payload, "pull_request.head.ref"));
      baseBranch = webhookString(dataGet(payload, "pull_request.base.ref"));
      pr = readGiteaPullRequestPayload(payload);
    }
    if (!branch || (event === "pull_request" && !baseBranch)) return { answer: text("Nothing to do. No branch found in the request."), after };
    if (event === "push" && isWebhookBranchDeletionPush(payload)) return { answer: text("Nothing to do. Branch deleted."), after };
    const fullName = manualWebhookRepositoryFullName(fullNameRaw);
    if (fullName === null) return { answer: text("Nothing to do. Invalid repository."), after };
    const branches = event === "push" ? [branch] : pr!.action !== "closed" ? [baseBranch!] : null;
    const loaded = await manualWebhookApplications(deps, "gitea", fullName, branches);
    if (loaded.length === 0) return { answer: json([failure()]), after };
    const payloads: Body[] = [];
    for (const { orgId, app, secret } of loaded) {
      if (secret === null || secret === "" || secret === "0" || !hashEquals(signature, await hmacSha256Hex(secret, delivery.raw))) {
        payloads.push(failure());
        continue;
      }
      if (!serverIsFunctional(app)) {
        payloads.push({ application: app.name, status: "failed", message: "Server is not functional." });
        continue;
      }
      const ids = { application_uuid: app.uuid, application_name: app.name };
      if (event === "push") {
        if (!app.is_auto_deploy_enabled) {
          payloads.push({ status: "failed", message: "Deployments disabled.", ...ids });
        } else if (!webhookPushMatchesWatchPaths(app.watch_paths, changedFiles)) {
          payloads.push({ status: "failed", message: "Changed files do not match watch paths. Ignoring deployment.", ...ids, details: { changed_files: changedFiles, watch_paths: watchPathsOf(app) } });
        } else if (skip) {
          payloads.push({ application: app.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]. Skipping deployment.", ...ids });
        } else {
          const queued = await deps.inOrg(orgId, (ctx) => queueApplication(deps, ctx, app, commit));
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          dispatchAfter(deps, orgId, queued, after);
          if (queued.kind === "skipped") payloads.push({ application: app.name, status: "skipped", message: queued.message });
          else if (queued.kind === "refused") payloads.push({ status: "failed", message: queued.message, ...ids });
          else payloads.push({ status: "success", message: "Deployment queued.", ...ids });
        }
      } else {
        const p = pr!;
        if (GITEA_OPEN_ACTIONS.includes(p.action ?? "")) {
          if (!app.is_preview_deployments_enabled) {
            payloads.push({ application: app.name, status: "failed", message: "Preview deployments disabled." });
          } else {
            const [head, base] = [dataGet(payload, "pull_request.head.repo.id"), dataGet(payload, "pull_request.base.repo.id")];
            if (!isPreviewDeploymentRepositoryTrusted(head, base, dataGet(payload, "repository.id"), app.is_pr_deployments_public_enabled)) continue;
            if (p.skipDeploy) {
              payloads.push({ application: app.name, status: "skipped", message: "PR title contains [skip cd] or [skip ci]. Skipping preview deployment." });
              continue;
            }
            const queued = await deps.inOrg(orgId, (ctx) =>
              queuePreview(deps, ctx, app, { pullRequestId: p.pullRequestId, pullRequestHtmlUrl: p.pullRequestHtmlUrl, gitType: "gitea", commit: p.commit, sameRepository: isPreviewFromSameRepository(head, base) }),
            );
            if (queued.kind === "full") return { answer: queueFull(queued.message), after };
            dispatchAfter(deps, orgId, queued, after);
            payloads.push(manualPreviewQueuedPayload(app, queued, "Preview deployment queued."));
          }
        }
        if (p.action === "closed") payloads.push(await manualClose(deps, orgId, app, p.pullRequestId, after));
      }
    }
    return manualWebhookResponse(payloads, after);
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: text(e.message), after: [] };
    throw e;
  }
}

// ── Bitbucket ───────────────────────────────────────────────────────────────────────────────────────────

const BITBUCKET_EVENTS = ["repo:push", "pullrequest:updated", "pullrequest:created", "pullrequest:rejected", "pullrequest:fulfilled"];

interface PushedBranch {
  branch: string;
  commit: string | null;
  skipDeploy: boolean;
}

/**
 * Bitbucket::bitbucketPushedBranches(): the branches a repo:push updates, keyed by name (the first change of each); a
 * deleted branch has no "new" state and is ignored.
 */
export function bitbucketPushedBranches(payload: Payload): Map<string, PushedBranch> {
  const changes = dataGet(payload, "push.changes");
  const branches = new Map<string, PushedBranch>();
  if (changes === null || typeof changes !== "object") return branches;
  for (const [index, change] of Object.entries(changes as Record<string, unknown>)) {
    const branch = webhookString(dataGet(change, "new.name"));
    if (branch === null || branches.has(branch)) continue;
    branches.set(branch, { branch, commit: webhookCommitSha(payload, `push.changes.${index}.new.target.hash`), skipDeploy: shouldSkipDeploy(webhookPushCommitMessages(change)) });
  }
  return branches;
}

/** Bitbucket::manual(): a repository's own webhook, signed (X-Hub-Signature: sha256=…) with the application's Bitbucket secret. */
export async function bitbucketManualWebhook(deps: WebhookDeps, delivery: WebhookDelivery): Promise<Handled> {
  const after: AfterAnswer[] = [];
  try {
    const payload = requestPayload(delivery);
    const signature = delivery.headers.get("X-Hub-Signature") ?? "";
    const event = delivery.headers.get("X-Event-Key") ?? "";
    if (!BITBUCKET_EVENTS.includes(event)) return { answer: json({ status: "failed", message: "Nothing to do. Event not handled." }), after };
    let pushed = new Map<string, PushedBranch>();
    let branch: string | null = null;
    let pullRequest: { pullRequestId: number; pullRequestHtmlUrl: string | null; skipDeploy: boolean; commit: string | null } | null = null;
    if (event === "repo:push") {
      pushed = bitbucketPushedBranches(payload);
      if (pushed.size === 0) return { answer: json({ status: "failed", message: "Nothing to do. No branch found in the request." }), after };
      branch = [...pushed.values()][0]!.branch;
    } else {
      branch = webhookString(dataGet(payload, "pullrequest.destination.branch.name"));
      webhookString(dataGet(payload, "pullrequest.source.branch.name"));
      pullRequest = {
        pullRequestId: webhookPullRequestId(payload, "pullrequest.id"),
        pullRequestHtmlUrl: webhookPayloadUrl(payload, "pullrequest.links.html.href"),
        skipDeploy: shouldSkipDeployAny([webhookPayloadString(payload, "pullrequest.title")]),
        commit: webhookCommitSha(payload, "pullrequest.source.commit.hash"),
      };
      if (!branch) return { answer: json({ status: "failed", message: "Nothing to do. No branch found in the request." }), after };
    }
    const fullName = manualWebhookRepositoryFullName(dataGet(payload, "repository.full_name"));
    if (fullName === null) return { answer: json({ status: "failed", message: "Nothing to do. Invalid repository." }), after };
    const closing = event === "pullrequest:rejected" || event === "pullrequest:fulfilled";
    const branches = event === "repo:push" ? [...pushed.keys()] : closing ? null : [branch];
    const loaded = await manualWebhookApplications(deps, "bitbucket", fullName, branches);
    if (loaded.length === 0) return { answer: json([failure()]), after };
    const payloads: Body[] = [];
    for (const { orgId, app, secret } of loaded) {
      if (secret === null || secret === "" || secret === "0") {
        payloads.push(failure());
        continue;
      }
      // explode('=', $signature, 2): exactly "sha256" and the hash.
      const at = signature.indexOf("=");
      if (at === -1 || signature.slice(0, at) !== "sha256" || !hashEquals(signature.slice(at + 1), await hmacSha256Hex(secret, delivery.raw))) {
        payloads.push(failure());
        continue;
      }
      if (!serverIsFunctional(app)) {
        payloads.push({ application: app.name, status: "failed", message: "Server is not functional." });
        continue;
      }
      if (event === "repo:push") {
        const branchPushed = pushed.get(app.git_branch);
        if (!app.is_auto_deploy_enabled) {
          payloads.push({ application: app.name, status: "failed", message: "Auto deployment disabled." });
        } else if (branchPushed?.skipDeploy) {
          payloads.push({ application: app.name, status: "skipped", message: "All commits contain [skip cd] or [skip ci]. Skipping deployment.", application_uuid: app.uuid, application_name: app.name });
        } else {
          const queued = await deps.inOrg(orgId, (ctx) => queueApplication(deps, ctx, app, branchPushed?.commit ?? null));
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          dispatchAfter(deps, orgId, queued, after);
          payloads.push(manualPreviewQueuedPayload(app, queued, "Deployment queued."));
        }
      }
      if (event === "pullrequest:created" || event === "pullrequest:updated") {
        const p = pullRequest!;
        if (!app.is_preview_deployments_enabled) {
          payloads.push({ application: app.name, status: "failed", message: "Preview deployments disabled." });
        } else {
          const [source, destination] = [dataGet(payload, "pullrequest.source.repository.uuid"), dataGet(payload, "pullrequest.destination.repository.uuid")];
          if (!isPreviewDeploymentRepositoryTrusted(source, destination, dataGet(payload, "repository.uuid"), app.is_pr_deployments_public_enabled)) continue;
          if (p.skipDeploy) {
            payloads.push({ application: app.name, status: "skipped", message: "PR title contains [skip cd] or [skip ci]. Skipping preview deployment." });
            continue;
          }
          const queued = await deps.inOrg(orgId, (ctx) =>
            queuePreview(deps, ctx, app, { pullRequestId: p.pullRequestId, pullRequestHtmlUrl: p.pullRequestHtmlUrl, gitType: "bitbucket", commit: p.commit, sameRepository: isPreviewFromSameRepository(source, destination) }),
          );
          if (queued.kind === "full") return { answer: queueFull(queued.message), after };
          dispatchAfter(deps, orgId, queued, after);
          payloads.push(manualPreviewQueuedPayload(app, queued, "Preview deployment queued."));
        }
      }
      if (closing) payloads.push(await manualClose(deps, orgId, app, pullRequest!.pullRequestId, after));
    }
    return manualWebhookResponse(payloads, after);
  } catch (e) {
    if (e instanceof InvalidWebhookPayload) return { answer: json({ status: "failed", message: e.message }), after: [] };
    throw e;
  }
}
