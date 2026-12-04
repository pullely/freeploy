// Derived from coollabsio/coolify@91b7e3e:routes/webhooks.php and app/Http/Controllers/Webhook/{Github,Gitlab,
// Bitbucket,Gitea}.php (Apache-2.0), modified.
//
// The Git webhooks (freeploy-coolify-parity DP-72), handed over by api-edge from its public origin — Coolify's
// paths below /webhooks — with the raw body and the provider's headers:
//
//   POST /v1/internal/webhooks/source/github/events          Github::normal  (a GitHub App's deliveries)
//   POST /v1/internal/webhooks/source/github/events/manual   Github::manual  (a repository's own webhook)
//   POST /v1/internal/webhooks/source/gitlab/events[/manual]  Gitlab::normal, Gitlab::manual   (DP-153)
//   POST /v1/internal/webhooks/source/gitea/events[/manual]   Gitea::normal, Gitea::manual     (DP-153)
//   POST /v1/internal/webhooks/source/bitbucket/events/manual Bitbucket::manual                (DP-153; /events is 404)
//
// DP-144: where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound, a GitHub delivery queues deployments (a push, a pull
// request's preview) and a closed pull request's cleanup; see sources/github-webhook.ts. DP-153: GitLab, Gitea and
// Bitbucket deliveries do the same; see sources/git-host-webhooks.ts.
//
// No actor: the signature is the authentication. A delivery names no org, so the App or the applications it is
// for are found across orgs with asPlatformAdmin() — which answers only org ids and row ids — and everything
// after that, the secret included, is read inside that org's withOrg().
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  withOrg,
  asPlatformAdmin,
  findGithubAppWebhookTarget,
  findManualWebhookTargets,
  findGithubAppById,
  listWebhookApplications,
  listGithubAppWebhookApplications,
  findApplicationPreview,
  insertApplicationPreview,
  updateApplicationPreview,
  previewHasDeployments,
  deleteApplicationPreview,
  insertSkippedDeployment,
  findGithubAppPrivateKey,
  findPlatformGithubSource,
  claimPlatformGithubDelivery,
  recordPlatformGithubDeliveryAnswer,
  findOauthSourceById,
  findOauthSourceWebhookTargets,
  listOauthSourceWebhookApplications,
} from "@saas/db/deploy";
import { errorResponse } from "../http.js";
import { columnCipher } from "./cloud-tokens.js";
import { githubAppWebhook, githubManualWebhook, type Handled, type WebhookAnswer, type WebhookDelivery, type WebhookDeps, type WebhookOrgContext, type WebhookQueueOptions } from "../sources/github-webhook.js";
import { bitbucketManualWebhook, giteaAppWebhook, giteaManualWebhook, gitlabAppWebhook, gitlabManualWebhook } from "../sources/git-host-webhooks.js";
import { queueDeployment } from "../deployments/service.js";
import { deploymentServiceContext, sqlDeploymentDeps, startDeployment } from "./deployments.js";
import { dispatchPreviewJob, type PreviewJobParams } from "../deployments/preview-jobs.js";
import type { DeployApplicationPreviewRow, DeployDeploymentRow } from "@saas/db/deploy";
import { generateComposePreviewDomains } from "../applications/compose-previews.js";
import { githubInstallationToken, InstallationTokens } from "../sources/github.js";
import type { DeployGithubAppRow } from "@saas/db/deploy";
import type { WorkflowJobDeps } from "../sources/github-workflow-job.js";
import { sqlWorkflowJobStore } from "../servers/github-runner-webhook-sql.js";
import { dispatchRunnerJob } from "../servers/github-runner-jobs.js";
import { GithubRunnerApi } from "../servers/github-runners.js";
import { checkGithubAppPermissions, credentialsOf, type SourceContext } from "../sources/service.js";
import { sourceFetch, sqlSourceStore } from "./sources.js";
import { dohResolver } from "../s3-storages/safe-url.js";

export const GIT_WEBHOOK_INTERNAL_RE = /^\/v1\/internal\/webhooks\/source\/(github|gitlab|gitea|bitbucket)\/events(\/manual)?$/;

/** GitHub's largest delivery is 25 MB; a bigger body is refused before it is read. */
export const WEBHOOK_MAX_BODY_BYTES = 25 * 1024 * 1024;

export const GIT_WEBHOOK_MESSAGES = {
  /** A path routes/webhooks.php has no route for (Bitbucket's App webhook). */
  notFound: "Not found",
  tooLarge: "The webhook payload is too large.",
} as const;

function orgContext(tx: SqlExecutor, orgId: string, env: Env, deps: Pick<WebhookDeps, "http">): WebhookOrgContext {
  const ciphers = new Map<string, ReturnType<typeof columnCipher>>();
  const cipher = (column: string) => {
    let found = ciphers.get(column);
    if (!found) ciphers.set(column, (found = columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, column)));
    return found;
  };
  const sourceCtx = (): SourceContext => ({ store: sqlSourceStore(tx, orgId), cipher, http: deps.http, org: "", stateSecret: env.DEPLOY_ENCRYPTION_KEY ?? "", resolve: dohResolver });
  return {
    orgId,
    githubApp: (id) => findGithubAppById(tx, id),
    decrypt: (column, stored) => cipher(column).decrypt(stored),
    applications: (ids) => listWebhookApplications(tx, ids),
    githubAppApplications: (appId, repositoryProjectId, branch) => listGithubAppWebhookApplications(tx, appId, repositoryProjectId, branch),
    credentials: async (app) => credentialsOf({ store: { privateKey: (id: string | number | null) => findGithubAppPrivateKey(tx, id), platformSource: (appId: string | number) => findPlatformGithubSource(tx, appId) } as SourceContext["store"], cipher }, app),
    findPreview: (applicationId, pullRequestId) => findApplicationPreview(tx, applicationId, pullRequestId),
    insertPreview: (preview) => insertApplicationPreview(tx, { ...preview, orgId }),
    updatePreview: (id, changes) => updateApplicationPreview(tx, id, changes),
    previewHasDeployments: (applicationId, pullRequestId) => previewHasDeployments(tx, applicationId, pullRequestId),
    deletePreview: (id) => deleteApplicationPreview(tx, id),
    // DP-271: a relayed Freeploy GitHub App delivery is claimed by its id in this transaction.
    claimDelivery: (deliveryId, event) => claimPlatformGithubDelivery(tx, orgId, deliveryId, event),
    recordDeliveryAnswer: (deliveryId, status) => recordPlatformGithubDeliveryAnswer(tx, orgId, deliveryId, status),
    insertSkippedDeployment: async (deployment) => {
      await insertSkippedDeployment(tx, { ...deployment, orgId });
    },
    syncPermissions: async (app) => {
      await checkGithubAppPermissions(sourceCtx(), app.uuid);
    },
    // DP-153: Gitlab::normal() and Gitea::normal().
    oauthSource: (kind, id) => findOauthSourceById(tx, kind, id),
    oauthSourceApplications: (kind, sourceId, repositoryProjectId, branch) => listOauthSourceWebhookApplications(tx, kind, sourceId, repositoryProjectId, branch),
    // DP-223: the workflow_job demand, where the runner jobs can run (SSH_SESSION and the server's Workflow).
    ...(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW
      ? {
          runnerDemand: (app: DeployGithubAppRow): WorkflowJobDeps => {
            const workflow = env.SERVER_INSTALL_WORKFLOW!;
            return {
              store: sqlWorkflowJobStore(tx, orgId),
              workflowRunEvent: async (repository, runId) => {
                const credentials = await credentialsOf({ store: { privateKey: (id: string | number | null) => findGithubAppPrivateKey(tx, id), platformSource: (appId: string | number) => findPlatformGithubSource(tx, appId) } as SourceContext["store"], cipher }, app);
                const api = new GithubRunnerApi({ ...credentials, id: app.id, uuid: app.uuid, runner_group_id: app.runner_group_id }, { http: deps.http, token: (a) => githubInstallationToken(deps.http, a), saveRunnerGroup: async () => undefined });
                return api.workflowRunEvent(repository, runId);
              },
              dispatch: async (job, execution) => void (await dispatchRunnerJob(workflow, { kind: "github-runner", orgId, job, executionId: String(execution.id) }, execution.uuid)),
            };
          },
        }
      : {}),
    // DP-144: queue_application_deployment(is_webhook: true), where deployments can run.
    ...(canRunWebhookDeployments(env)
      ? {
          queueDeployment: (uuid: string, options: WebhookQueueOptions) =>
            queueDeployment(deploymentServiceContext(tx, orgId, env), uuid, { commit: options.commit, pullRequestId: options.pullRequestId ?? 0, gitType: options.gitType ?? null, isWebhook: true }),
          // DP-149: a Docker Compose application's preview gets its per-service domains.
          generateComposePreviewDomains: async (applicationId: string | number, preview: DeployApplicationPreviewRow) => {
            await generateComposePreviewDomains(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, applicationId, preview);
          },
        }
      : {}),
  };
}

/** DP-144: a webhook queues deployments where SSH_SESSION and DEPLOYMENT_WORKFLOW are bound. */
const canRunWebhookDeployments = (env: Env): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** The webhook dependencies over the platform database. */
export function sqlWebhookDeps(env: Env): WebhookDeps {
  const http = sourceFetch;
  const deps: WebhookDeps = {
    http,
    tokens: new InstallationTokens(http),
    now: () => new Date(),
    async githubAppTarget(appId, installationId) {
      const db = createSqlExecutor(env.PLATFORM_DB!);
      try {
        return await asPlatformAdmin(db, (tx) => findGithubAppWebhookTarget(tx, appId, installationId));
      } finally {
        await db.dispose();
      }
    },
    async manualTargets(pattern, branches) {
      const db = createSqlExecutor(env.PLATFORM_DB!);
      try {
        return await asPlatformAdmin(db, (tx) => findManualWebhookTargets(tx, pattern, branches));
      } finally {
        await db.dispose();
      }
    },
    async oauthSourceTargets(kind) {
      const db = createSqlExecutor(env.PLATFORM_DB!);
      try {
        return await asPlatformAdmin(db, (tx) => findOauthSourceWebhookTargets(tx, kind));
      } finally {
        await db.dispose();
      }
    },
    async inOrg(orgId, fn) {
      const db = createSqlExecutor(env.PLATFORM_DB!);
      try {
        return await withOrg(db, orgId, (tx) => fn(orgContext(tx, orgId, env, deps)));
      } finally {
        await db.dispose();
      }
    },
    // DP-144: the deployments a delivery started, and a closed pull request's cleanup, as Workflow instances.
    ...(canRunWebhookDeployments(env)
      ? {
          startDeployment: async (orgId: string, deployment: DeployDeploymentRow) => void (await startDeployment(env, orgId, deployment, sqlDeploymentDeps)),
          cleanupPreview: (_orgId: string, uuid: string, params: PreviewJobParams) => dispatchPreviewJob(env, uuid, params),
        }
      : {}),
  };
  return deps;
}

/** Laravel's response(): a string is text/html, anything else JSON. */
export function webhookResponse(answer: WebhookAnswer): Response {
  if (typeof answer.body === "string") return new Response(answer.body, { status: answer.status, headers: { "content-type": "text/html; charset=utf-8", ...answer.headers } });
  return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json", ...answer.headers } });
}

/** The raw body, at most WEBHOOK_MAX_BODY_BYTES; null when it is bigger. */
async function readRaw(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > WEBHOOK_MAX_BODY_BYTES) return null;
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > WEBHOOK_MAX_BODY_BYTES) return null;
  return new TextDecoder().decode(bytes);
}

/** routes/webhooks.php: the receiver of each provider's path (Bitbucket has only the manual one). */
const RECEIVERS: Record<string, { normal?: (deps: WebhookDeps, delivery: WebhookDelivery) => Promise<Handled>; manual: (deps: WebhookDeps, delivery: WebhookDelivery) => Promise<Handled> }> = {
  github: { normal: githubAppWebhook, manual: githubManualWebhook },
  gitlab: { normal: gitlabAppWebhook, manual: gitlabManualWebhook },
  gitea: { normal: giteaAppWebhook, manual: giteaManualWebhook },
  bitbucket: { manual: bitbucketManualWebhook },
};

export async function handleGitWebhook(request: Request, env: Env, requestId: string, provider: string, manual: boolean, deps?: WebhookDeps): Promise<Response> {
  if (request.method !== "POST") return errorResponse("unsupported", "Method not allowed", 405, requestId);
  const receiver = manual ? RECEIVERS[provider]?.manual : RECEIVERS[provider]?.normal;
  if (!receiver) return errorResponse("not_found", GIT_WEBHOOK_MESSAGES.notFound, 404, requestId);
  if (!deps && !env.PLATFORM_DB) return errorResponse("internal_error", "Service unavailable", 503, requestId);
  const raw = await readRaw(request);
  if (raw === null) return errorResponse("payload_too_large", GIT_WEBHOOK_MESSAGES.tooLarge, 413, requestId);
  const d = deps ?? sqlWebhookDeps(env);
  try {
    const handled = await receiver(d, { headers: request.headers, raw });
    // What Coolify queues runs after the answer is made; its failure does not change the answer.
    for (const job of handled.after) {
      try {
        await job();
      } catch {
        // ProcessGithubPullRequestWebhook / GithubAppPermissionJob failing is the queue's, not the delivery's.
      }
    }
    return webhookResponse(handled.answer);
  } catch {
    // handleError(): an exception the controller did not expect is a server error.
    return errorResponse("internal_error", "Internal error", 500, requestId);
  }
}
