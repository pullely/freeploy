// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (handle, failed) and
// bootstrap/helpers/applications.php (fail_unattended_deployment) (Apache-2.0), modified.
//
// One deployment as its Workflow runs it (DP-131), apart from the Workflow's runtime so a test can run it: the
// engine's steps (engine.ts), one Workflow step each, with the rows read again for every step, so nothing decrypted —
// a variable's value, the Basic Authentication password, the server's key — is ever part of what the Workflow
// stores. The state between two steps is the engine's plain EngineState. The waits of a deployment (the
// healthcheck's start period and interval, the proxy drain) are the Workflow's sleeps, so a deployment that waits
// costs nothing. deployments/workflow.ts is the Workflow (DEPLOYMENT_WORKFLOW) around it. DP-142: a deployment that
// finishes or fails tells the org's channels (DeploymentSuccess, DeploymentFailed) through `notify`.
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { appendDeploymentLog, failUnattendedDeployment, findDeploymentForJob, githubDeploymentSyncState, startNextQueuedDeployments, withOrg } from "@saas/db/deploy";
import type { ExecutorFetch } from "../executor.js";
import { InstallationTokens, type SourceHttp } from "../sources/github.js";
import { buildSecretsHashKey } from "./build.js";
import { applicationContainersScript, applicationStatusChanges, previewStatusFrom } from "./containers-status.js";
import { DEFAULT_ENGINE_CONFIG, initialState, runStep, type DeploymentContext, type DeploymentEffect, type DeploymentExecutor, type EngineDeps, type EngineState } from "./engine.js";
import { buildLogEntry } from "./logs.js";
import { bufferedDeploymentStore, type LogBufferOptions } from "./log-buffer.js";
import { sessionExecutor } from "./session-executor.js";
import { isNonRootUser } from "../helpers/sudo.js";
import { escapeshellarg } from "./php.js";
import { loadDeploymentContext, loadServerConnection, oauthCloneToken, sqlDeploymentStore } from "./sql.js";
import type { NotificationInput } from "../notifications/payloads.js";
import { sendPullRequestComment } from "../sources/pr-comments.js";
import { githubSyncDue, githubSyncDueFor, runGithubDeploymentSync, type GithubSyncDeps } from "./github-sync.js";
import { runComplexStatusCheck } from "./application-jobs.js";
import { sqlImageScanGateDeps } from "./image-scan-gate-sql.js";
import type { ImageScanWorkflow } from "../image-scan/scan-jobs.js";
import { syncMaintenancePageIfEnabled } from "../servers/maintenance-sync.js";

export interface DeploymentWorkflowParams {
  /** The org's uuid. */
  orgId: string;
  deploymentUuid: string;
}

/** What the Workflow's runtime gives a deployment: its steps and its sleeps (WorkflowStep). */
export interface DeploymentSteps {
  /** One step: run once, its JSON answer kept. */
  do(name: string, fn: () => Promise<string>): Promise<string>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** What a deployment reaches: the database, the server's SSH session, GitHub, and the next deployments' Workflow. */
export interface DeploymentJobDeps {
  /** A database executor for one step; disposed after it. */
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  /** The SSH executor of the server with this uuid (its SshSession). */
  executorFetch(serverUuid: string): ExecutorFetch;
  /** DEPLOY_ENCRYPTION_KEY */
  secret: string | undefined;
  /** Starts the Workflow of another deployment (ApplicationDeploymentJob::dispatch()). */
  dispatch(params: DeploymentWorkflowParams): Promise<void>;
  github?: { http: SourceHttp; tokens: InstallationTokens };
  now?: () => Date;
  /** DP-137: how the log's entries are batched (log-buffer.ts's defaults otherwise). */
  logBatch?: LogBufferOptions;
  /** DP-142: Team::notify() for the org (notifyOrg); without it a deployment notifies no one. */
  notify?: (orgId: string, notification: NotificationInput) => Promise<void>;
  /** DP-144: base_url() — the console, which a pull request comment links to. */
  consoleUrl?: string;
  /** DP-146: CleanupDocker::dispatchAfterStop($server) after a stop with its Docker cleanup; without it, none. */
  cleanupAfterStop?: (orgId: string, serverId: string) => Promise<void>;
  /** DP-156: the team's is_build_server_fallback_enabled (membership-worker's); without it, Coolify's default (true). */
  buildServerFallback?: (orgId: string) => Promise<boolean>;
  /**
   * DP-219: the server's Workflow (SERVER_INSTALL_WORKFLOW), which scans the images a deployment started and checks a
   * scan's newer versions; without it, the gate still runs but no scan is queued after the start.
   */
  imageScanWorkflow?: ImageScanWorkflow;
}

const GITHUB_FETCH: SourceHttp = { fetch: (url, init) => fetch(url, init) };

/** DP-201: what a GitHub Deployment sync of this deployment reaches. */
export function githubSyncDeps(deps: DeploymentJobDeps): GithubSyncDeps {
  return { db: deps.db, secret: deps.secret, github: deps.github ?? { http: GITHUB_FETCH, tokens: new InstallationTokens(GITHUB_FETCH) }, consoleUrl: deps.consoleUrl ?? "" };
}

/** A step's answer: the engine's state, and the status it left when that is due on GitHub (DP-201). */
type StepAnswer = EngineState & { githubSync?: string };

/** fail_unattended_deployment()'s lines. */
export const UNATTENDED_FAILURE_LINES = ["========================================", "Deployment failed: the worker that ran it stopped. Deploy again.", "========================================"] as const;

/** Runs one deployment, step by step, to its end. Answers what the job threw, if anything. */
export async function runDeploymentJob(steps: DeploymentSteps, deps: DeploymentJobDeps, params: DeploymentWorkflowParams): Promise<{ thrown: string | null }> {
  const { orgId, deploymentUuid } = params;
  let state: EngineState | null = null;
  // DP-201: the status last handed to a GitHub Deployment sync — one sync per status change, as Coolify's `updated` hook.
  let githubSynced: string | null = null;
  try {
    // A deployment has at most a few dozen steps: its retries decide how many healthcheck attempts there are.
    for (let n = 0; state === null || state.next !== "done"; n++) {
      const before: EngineState | null = state;
      const after = await steps.do(`${before?.next ?? "start"} ${n}`, async () => JSON.stringify(await deploymentStep(deps, orgId, deploymentUuid, before)));
      const answer = JSON.parse(after) as StepAnswer | null;
      // The deployment row is gone: nothing to run.
      if (answer === null) return { thrown: null };
      const { githubSync, ...next } = answer;
      state = next;
      // DP-201: SyncGithubDeploymentJob::dispatchFor() on the status change — its own step, which never fails.
      if (githubSync !== undefined && githubSync !== githubSynced) {
        githubSynced = githubSync;
        await steps.do(`github deployment ${n}`, async () => JSON.stringify(await runGithubDeploymentSync(githubSyncDeps(deps), orgId, deploymentUuid)));
      }
      if (state.wait) await steps.sleep(`wait ${n}`, state.wait.seconds);
    }
  } catch (e) {
    // A step that could not run at all (the database, the executor's container): left in progress, the
    // deployment would block every later one of its application, so it fails as Coolify fails the
    // deployment of a worker that stopped (fail_unattended_deployment).
    const failed = JSON.parse(await steps.do("fail unattended", async () => JSON.stringify(await failUnattended(deps, orgId, deploymentUuid)))) as { githubSync?: true } | null;
    // ApplicationDeploymentJob::failed(): the failed status stored by a query update still reaches GitHub (DP-201).
    if (failed?.githubSync) await steps.do("github deployment failed", async () => JSON.stringify(await runGithubDeploymentSync(githubSyncDeps(deps), orgId, deploymentUuid)));
    throw e;
  }
  return { thrown: state.thrown ? `${state.thrown.phpClass}: ${state.thrown.message}` : null };
}

async function failUnattended(deps: DeploymentJobDeps, orgId: string, deploymentUuid: string): Promise<{ githubSync: true } | null> {
  const db = deps.db();
  let githubSync = false;
  try {
    const started = await withOrg(db, orgId, async (tx) => {
      const deployment = await findDeploymentForJob(tx, deploymentUuid);
      if (!deployment || !(await failUnattendedDeployment(tx, deployment.id))) return [];
      for (const message of UNATTENDED_FAILURE_LINES) {
        await appendDeploymentLog(tx, deployment.id, buildLogEntry({ message, type: "stderr" }, { known: [], locked: [] }, new Date(), true).entry);
      }
      githubSync = await githubSyncDueFor(tx, deploymentUuid);
      return /^[0-9]+$/.test(String(deployment.application_id)) ? startNextQueuedDeployments(tx, deployment.application_id, deployment.server_id) : [];
    });
    for (const next of started) await effect(deps, orgId, { type: "dispatch", deploymentUuid: next.deployment_uuid });
  } finally {
    await db.dispose();
  }
  return githubSync ? { githubSync: true } : null;
}

/** One engine step, with the rows read now. Null when the deployment or its application is gone. */
export async function deploymentStep(deps: DeploymentJobDeps, orgId: string, deploymentUuid: string, state: EngineState | null): Promise<StepAnswer | null> {
  const db = deps.db();
  try {
    const loaded = await withOrg(db, orgId, async (tx) => {
      const ctx = await loadDeploymentContext(tx, orgId, deps.secret, deploymentUuid);
      const connection = ctx && ctx.application.server_id !== null ? await loadServerConnection(tx, orgId, deps.secret, ctx.application.server_id) : null;
      return { ctx, connection };
    });
    if (!loaded.ctx) return null;
    const connection = loaded.connection;
    const now = deps.now ?? (() => new Date());
    const ctx = loaded.ctx;
    // A server without a key cannot be reached: every command fails as a closed connection does.
    const executor: DeploymentExecutor = connection
      ? sessionExecutor(deps.executorFetch(connection.serverUuid), connection.conn)
      : { run: async () => ({ exitCode: 255, stdout: "", stderr: "The server has no private key.\n" }) };
    // DP-137: the log's entries are written in batches, all of them before the step ends.
    // DP-156: with the team's build server fallback, membership-worker's.
    const sql = { ...sqlDeploymentStore(db, orgId, deps.secret), ...(deps.buildServerFallback ? { buildServerFallback: () => deps.buildServerFallback!(orgId) } : {}) };
    const store = bufferedDeploymentStore(sql, sql, deps.logBatch);
    const engine: EngineDeps = {
      executor,
      // DP-156: the build server's own SshSession, its key read and decrypted in the step that runs a command there.
      // DP-207: the application's own server, which a deployment on an additional server reads its Compose file on.
      primaryExecutor: async () => {
        const id = ctx.primary?.application.server_id ?? null;
        const loaded = id === null ? null : await withOrg(db, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, id));
        return loaded ? sessionExecutor(deps.executorFetch(loaded.serverUuid), loaded.conn) : { run: async () => ({ exitCode: 255, stdout: "", stderr: "The application's server has no private key.\n" }) };
      },
      buildExecutor: async (server) => {
        const loaded = await withOrg(db, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, server.id));
        return loaded ? sessionExecutor(deps.executorFetch(loaded.serverUuid), loaded.conn) : { run: async () => ({ exitCode: 255, stdout: "", stderr: "The build server has no private key.\n" }) };
      },
      store,
      now,
      // The waits between steps are the Workflow's sleeps, not the engine's.
      sleep: async () => {},
      effect: async (e) => {
        // GetContainersStatus, for the deployed application (containers-status.ts).
        if (e.type === "job" && e.job === "GetContainersStatus") {
          // DP-137: every container of the application, a Compose application's services aggregated as Coolify does.
          // DP-155: a non-root SSH user reads the containers as root (one `sh -c` script, as the sudo parser leaves it).
          // DP-183: a Swarm server's services (Server::getContainers()'s Swarm branch).
          // DP-207: an application on several servers: ComplexStatusCheck, on each of them.
          if (Number(ctx.deployment.pull_request_id) === 0 && (ctx.additionalDestinations ?? []).length > 0) {
            await runComplexStatusCheck(deps, orgId, ctx.application.id);
            return;
          }
          const swarm = ctx.application.server_is_swarm_manager === true || ctx.application.server_is_swarm_worker === true;
          const script = applicationContainersScript(ctx.application.uuid, swarm);
          const result = await executor.run({ script: isNonRootUser(ctx.application.server_user) ? `sudo sh -c ${escapeshellarg(script)}` : script });
          // DP-143: a preview deployment sets its preview's status.
          const pr = Number(ctx.deployment.pull_request_id) || 0;
          if (pr !== 0) {
            const status = result.exitCode === 0 ? previewStatusFrom(result.stdout, ctx.application.uuid, pr, swarm) : null;
            if (status !== null && ctx.preview) await store.updatePreview?.(ctx.preview.id, { status });
            return;
          }
          const changes = result.exitCode === 0 ? applicationStatusChanges(result.stdout, ctx.application, now(), swarm) : null;
          if (changes) await store.updateApplication(ctx.application.id, changes);
          return;
        }
        // DP-144: ApplicationPullRequestUpdateJob — the pull request comment of a GitHub App's preview.
        if (e.type === "job" && e.job === "ApplicationPullRequestUpdateJob") {
          const preview = ctx.preview;
          if (!preview) return;
          await sendPullRequestComment(
            {
              github: engine.github!,
              baseUrl: (deps.consoleUrl ?? "").replace(/\/+$/, ""),
              now,
              saveCommentId: async (id) => {
                await store.updatePreview?.(preview.id, { pull_request_issue_comment_id: id });
              },
            },
            { name: ctx.application.name, uuid: ctx.application.uuid, project_uuid: ctx.application.project_uuid, environment_uuid: ctx.application.environment_uuid, build_pack: ctx.application.build_pack, git_repository: ctx.build.git_repository },
            { pull_request_id: preview.pull_request_id, fqdn: preview.fqdn, docker_compose_domains: null, pull_request_issue_comment_id: preview.pull_request_issue_comment_id ?? null },
            ctx.githubApp?.credentials ?? null,
            e.status,
            e.deploymentUuid,
          );
          return;
        }
        // DP-226: post_deployment()'s syncMaintenancePage(), on every functional server of the application; Coolify only
        // logs a failure.
        if (e.type === "job" && e.job === "SyncMaintenancePage") {
          await withOrg(db, orgId, (tx) => syncMaintenancePageIfEnabled(tx, orgId, deps.secret, deps.executorFetch, "application", ctx.application.id));
          return;
        }
        // DP-142: $this->application->environment->project->team?->notify(new DeploymentSuccess | DeploymentFailed(...))
        if (e.type === "notify") {
          await deps.notify?.(orgId, deploymentNotification(ctx, e.notification, e.deploymentUuid, e.deployment));
          return;
        }
        await effect(deps, orgId, e);
      },
      config: { ...DEFAULT_ENGINE_CONFIG, secretsHashKey: await buildSecretsHashKey(deps.secret, orgId) },
      // DP-207: base_url(), which the log's link to a deployment on an additional server starts with.
      consoleUrl: deps.consoleUrl ?? "",
      // DP-72: a GitHub App application asks GitHub for an installation token (and its repository id) at deploy time.
      github: deps.github ?? { http: GITHUB_FETCH, tokens: new InstallationTokens(GITHUB_FETCH) },
      // DP-176: a connected GitLab or Gitea App's clone token, refreshed and stored under the row's lock.
      oauthCloneToken: (app) => oauthCloneToken(db, orgId, deps.secret, deps.github?.http ?? GITHUB_FETCH, app),
      // DP-219: the image scan steps (the gate, the start pins, the scan after the start), each statement its own transaction.
      imageScan: sqlImageScanGateDeps(
        {
          db: deps.db,
          executorFetch: deps.executorFetch,
          secret: deps.secret,
          now,
          ...(deps.imageScanWorkflow && deps.notify ? { followUp: { workflow: deps.imageScanWorkflow, notify: deps.notify, baseUrl: (deps.consoleUrl ?? "").replace(/\/+$/, "") } } : {}),
        },
        orgId,
        { id: ctx.deployment.id, applicationId: ctx.application.id, applicationUuid: ctx.application.uuid },
        deps.imageScanWorkflow ?? null,
      ),
    };
    let next: EngineState;
    try {
      next = await runStep(engine, ctx, state ?? initialState(ctx, now()));
    } finally {
      await store.flush();
    }
    // DP-201: the status this step left, when it is not what GitHub was last told (a GitHub App that can write deployments).
    if (ctx.githubApp?.canSyncDeployments && !ctx.deployment.parent_deployment_uuid) {
      const row = await withOrg(db, orgId, (tx) => githubDeploymentSyncState(tx, deploymentUuid));
      if (row && githubSyncDue(row)) return { ...next, githubSync: row.status };
    }
    return next;
  } finally {
    await db.dispose();
  }
}

/** DeploymentSuccess / DeploymentFailed of the deployment, as ApplicationDeploymentJob builds them. */
export function deploymentNotification(
  ctx: DeploymentContext,
  notification: "DeploymentSuccess" | "DeploymentFailed",
  /** DP-207: the deployment a multi-server notification names, and the main deployment's commit. */
  deploymentUuid: string = ctx.deployment.deployment_uuid,
  deployment: { commit: string | null; commit_message: string | null } | null = null,
): NotificationInput {
  const a = ctx.application;
  const pr = Number(ctx.deployment.pull_request_id) || 0;
  return {
    class: notification,
    input: {
      application: {
        uuid: a.uuid,
        name: a.name,
        fqdn: a.fqdn,
        git_branch: a.git_branch,
        // DP-152: the commit link of the email's commit details (gitCommitLink()).
        git_repository: ctx.build?.git_repository ?? null,
        source_html_url: ctx.githubApp?.source.htmlUrl ?? null,
        environment: { uuid: a.environment_uuid, name: a.environment_name, project: { uuid: a.project_uuid, name: a.project_name } },
      },
      deployment_uuid: deploymentUuid,
      preview: pr > 0 ? { pull_request_id: pr, fqdn: ctx.preview?.fqdn ?? null } : null,
      // The commit and its message, as the deployment row holds them when the deployment ends.
      deployment: deployment ?? { commit: ctx.deployment.commit ?? null, commit_message: ctx.deployment.commit_message ?? null },
    },
  };
}

/**
 * What a deployment hands on. A deployment that the queue started gets its own instance. The delayed cleanups and
 * the broadcasts have no receiver yet (DP11); notifications are sent by deploymentStep() (DP-142), and the
 * server-wide container status check runs on its own schedule (servers/monitoring.ts).
 */
async function effect(deps: DeploymentJobDeps, orgId: string, e: DeploymentEffect): Promise<void> {
  if (e.type === "dispatch") await deps.dispatch({ orgId, deploymentUuid: e.deploymentUuid });
}
