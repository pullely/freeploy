// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ValidateAndInstallServerJob.php ($timeout, $maxTries, the
// re-dispatch after an installation), app/Jobs/RestartProxyJob.php and app/Actions/Proxy/{StartProxy,StopProxy}.php
// (their dispatch) (Apache-2.0), modified.
//
// The server's Cloudflare Workflow (DP-128; design §4.2: ValidateAndInstallServerJob becomes a Workflow). An instance
// is one installation loop, started by the validation that found something missing (servers/connection-sql.ts,
// ServerSsh.installer): runInstallJob() (servers/install.ts) is the loop, each installation and each validation one
// step, and the proxy's start after a validation that passed its last steps. A "proxy" instance (DP-129) is one of the
// proxy's queued actions — StartProxy::dispatch(), the remote_process of a start, RestartProxyJob, StopProxy::dispatch()
// — with ProxyStatusChanged after it (runProxyJob(), servers/proxy.ts). DP-142: a "check" instance is the scheduled
// status check the cron starts (ServerConnectionCheckJob, ServerCheckJob, NotifyResourceStoppedJob; runServerCheckJob(),
// servers/status-check.ts). DP-146: a "cleanup" instance is a Docker cleanup (DockerCleanupJob, or CleanupDocker after a
// stop; runDockerCleanupJob(), servers/docker-cleanup.ts). DP-160: a "cloud" instance is ValidateNewCloudServerJob, an
// attempt a step and the 30 seconds between them a sleep (runCloudValidateJob(), servers/cloud-validate.ts). DP-168: an
// "ssl-regenerate" instance is RegenerateSslCertJob (ssl/regenerate-job.ts); DP-169: a "delete-server" instance is
// DeleteServer (servers/delete-server-job.ts); DP-170: a "rotate-key" instance is RotatePrivateKeyJob and
// RemoveRotatedAuthorizedKeyJob (private-keys/rotate.ts); DP-181: an "image-scan" instance is ScanResourceImagesJob and
// an "image-scan-prepare" one PrepareImageScannerJob (image-scan/scan-jobs.ts); DP-216: an "image-rescan" one ImageRescanJob
// (image-scan/rescan-job.ts), a "host-scan" one ScanHostPackagesJob (image-scan/host-scan.ts), an "image-scan-digest" one
// ImageScanDigestJob (image-scan/digest-job.ts); DP-178: a "sentinel" instance is
// StartSentinel (start, restart) or StopSentinel (servers/sentinel-job.ts); DP-179: a "log-drain" instance is
// StartLogDrain or StopLogDrain (servers/log-drain-job.ts). DP-209: a proxy that runs gets ProxyStatusChanged's files and
// CheckTraefikVersionForServerJob in its proxy steps, and a "traefik-check" instance is CheckTraefikVersionJob
// (servers/traefik-check-job.ts). DP-222: a "sysbox-install" instance is InstallSysbox's remote_process()
// (servers/sysbox-install-job.ts). DP-223: a "github-runner" instance is ProvisionGithubRunnerJob or
// CleanupGithubRunnerJob (servers/github-runner-jobs.ts); DP-224: a "github-runners-reconcile" instance is
// ReconcileGithubRunnersJob and a "github-runner-deregister" one DeregisterGithubRunnerJob
// (servers/github-runner-reconcile.ts). DP-237: a "patch-check" instance is ServerPatchCheckJob and a "packages-update"
// one the remote_process() of UpdatePackage or RemoveUnusedPackages with FinishServerPackagesUpdate
// (servers/package-update-jobs.ts). DP-318: a "cloudflared" instance is the rest of ConfigureCloudflared's
// remote_process() and CloudflareTunnelChanged's listener (servers/cloudflared.ts). Bound as SERVER_INSTALL_WORKFLOW (wrangler.template.jsonc, stage and prod) with
// SSH_SESSION.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { bindPlatformGithub } from "../sources/platform-github.js";
import { INSTALL_TIMEOUT_SECONDS, runInstallJob } from "./install.js";
import { runProxyJob } from "./proxy.js";
import { perStatement, sqlInstallJobOps, sqlProxyJobOps, type ServerInstallParams, type ServerWorkflowParams } from "./install-sql.js";
import { runCloudValidateJob, sqlCloudValidateStore, validateNewCloudServerAttempt } from "./cloud-validate.js";
import { runServerCheckJob, type ServerCheckDeps } from "./status-check.js";
import { dispatchDatabaseProxyJob } from "./database-proxy-check.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { freeployContext, loadOrgChannelSettings, notifyOrg, runNotificationsInOrg } from "../handlers/notifications.js";
import { enabledChannels } from "../notifications/delivery.js";
import { runDockerCleanupJob, type DockerCleanupDeps } from "./docker-cleanup.js";
import { regenerateSslCertDeps, runRegenerateSslCertJob } from "../ssl/regenerate-job.js";
import { cloudDeletionDeps, deleteServerDeps, runDeleteServerJob } from "./delete-server-job.js";
import { rotateKeyDeps, runRotateKeyJob } from "../private-keys/rotate.js";
import { checkAndStartSentinel, runSentinelJob, type SentinelDeps } from "./sentinel-job.js";
import { checkLogDrainContainer, runLogDrainJob } from "./log-drain-job.js";
import { IMAGE_SCAN_STEP_MINUTES, runPrepareScannerJob, runResourceScanJob, type ImageScanDeps, type ImageScanWorkflow } from "../image-scan/scan-jobs.js";
import { CANDIDATE_STEP_MINUTES, runAlertCheckJob, runCandidateCheckJob } from "../image-scan/candidate-jobs.js";
import { runImageRescanJob } from "../image-scan/rescan-job.js";
import { afterRescanHostScan, runHostScanJob } from "../image-scan/host-scan.js";
import { runImageScanDigestJob } from "../image-scan/digest-job.js";
import { buildNotification, type NotificationInput } from "../notifications/payloads.js";
import { runTraefikCheckJob, traefikCheckDeps } from "./traefik-check-job.js";
import type { TraefikNotifier } from "./install-sql.js";
import { runSysboxInstallJob } from "./sysbox-install-job.js";
import { PROVISION_TIMEOUT_SECONDS, runGithubRunnerJob, type GithubRunnerJobDeps } from "./github-runner-jobs.js";
import { deregisterRunner, runReconcileJob } from "./github-runner-reconcile.js";
import { CLOUDFLARED_STEP_MINUTES, runCloudflaredJob } from "./cloudflared.js";
import { PACKAGES_UPDATE_TIMEOUT_SECONDS, runPackagesUpdateJob, runPatchCheckJob, type PackageJobDeps } from "./package-update-jobs.js";

/** ServerPatchCheckJob's $timeout (600 seconds), and a little more. */
const PATCH_CHECK_STEP_MINUTES = 15;

/** DP-237: what the package jobs reach — the database, the server's SshSession, this Workflow, the org's channels. */
export function packageJobDeps(env: Env): PackageJobDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("The package jobs need SSH_SESSION.");
  const ctx = freeployContext(env);
  return {
    db: () => createSqlExecutor(hyperdrive),
    executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
    secret: env.DEPLOY_ENCRYPTION_KEY,
    ...(env.SERVER_INSTALL_WORKFLOW ? { workflow: env.SERVER_INSTALL_WORKFLOW } : {}),
    notify: async (orgId, input) => void (await notifyOrg(env, orgId, buildNotification(ctx, input))),
  };
}

/** DP-223: what the GitHub runner jobs reach — the database, the servers' SshSessions, GitHub, this Workflow. */
export function githubRunnerJobDeps(env: Env): GithubRunnerJobDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("The GitHub runner jobs need SSH_SESSION.");
  return {
    db: () => createSqlExecutor(hyperdrive),
    executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
    secret: env.DEPLOY_ENCRYPTION_KEY,
    http: { fetch: (url, init) => fetch(url, init) },
    ...(env.SERVER_INSTALL_WORKFLOW ? { workflow: env.SERVER_INSTALL_WORKFLOW } : {}),
  };
}

/** DP-233: ContainerRestarted to the org's channels (`status_change`): the proxy or a database's TCP proxy a push restarted. */
export function containerRestartedNotifier(env: Env): (orgId: string, name: string, server: { uuid: string; name: string }) => Promise<void> {
  return async (orgId, name, server) => void (await notifyOrg(env, orgId, buildNotification(freeployContext(env), { class: "ContainerRestarted", input: { name, server, url: null } })));
}

/** DP-209: TraefikVersionOutdated to the org's channels (`traefik_outdated`). */
export function traefikNotifier(env: Env): TraefikNotifier {
  return async (orgId, server) => void (await notifyOrg(env, orgId, buildNotification(freeployContext(env), { class: "TraefikVersionOutdated", input: { servers: [server] } })));
}

/**
 * DP-181: what an image scan reaches — the database and the server's SshSession. DP-215: with this Workflow bound, a
 * completed scan is followed by its notifications (the org's channels) and its version check.
 */
export function imageScanDeps(env: Env): ImageScanDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("The image scan needs SSH_SESSION.");
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const ctx = freeployContext(env);
  return {
    db: () => createSqlExecutor(hyperdrive),
    executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
    secret: env.DEPLOY_ENCRYPTION_KEY,
    ...(workflow
      ? {
          followUp: {
            workflow: workflow satisfies ImageScanWorkflow,
            notify: async (orgId: string, input: NotificationInput) => void (await notifyOrg(env, orgId, buildNotification(ctx, input))),
            baseUrl: ctx.baseUrl,
          },
        }
      : {}),
  };
}

/** DP-146: what a Docker cleanup reaches — the database, the server's SshSession, the org's notification channels. */
export function dockerCleanupDeps(env: Env): DockerCleanupDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("The Docker cleanup needs SSH_SESSION.");
  return {
    db: () => createSqlExecutor(hyperdrive),
    executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
    secret: env.DEPLOY_ENCRYPTION_KEY,
    ctx: freeployContext(env),
    notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
    enabledChannels: async (orgId, event) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), event),
  };
}

/** A step is not retried into a second run of its commands; an installation may run for INSTALL_TIMEOUT_SECONDS. */
const STEP = { retries: { limit: 0, delay: 1000 }, timeout: `${Math.ceil(INSTALL_TIMEOUT_SECONDS / 60) + 5} minutes` } as const;

export class ServerInstallWorkflow extends WorkflowEntrypoint<Env, ServerWorkflowParams> {
  async run(event: WorkflowEvent<ServerWorkflowParams>, step: WorkflowStep): Promise<unknown> {
    // DP-246: runner jobs of a Freeploy GitHub App source mint its installation token through integrations-worker.
    bindPlatformGithub(this.env);
    if (!this.env.PLATFORM_DB) throw new Error("The installation Workflow needs PLATFORM_DB.");
    const db = createSqlExecutor(this.env.PLATFORM_DB);
    const steps = {
      do: <T>(name: string, fn: () => Promise<T>) => step.do(name, STEP, fn as () => Promise<never>) as Promise<T>,
      sleep: (name: string, seconds: number) => step.sleep(name, seconds * 1000),
    };
    try {
      const params = event.payload;
      if (params.kind === "check") await runServerCheckJob(steps, this.checkDeps(), params);
      else if (params.kind === "cleanup") await runDockerCleanupJob(steps, dockerCleanupDeps(this.env), params);
      else if (params.kind === "proxy") await runProxyJob(steps, sqlProxyJobOps(db, this.env, params, traefikNotifier(this.env), containerRestartedNotifier(this.env)), params.action);
      else if (params.kind === "traefik-check") await runTraefikCheckJob(steps, traefikCheckDeps(this.env, traefikNotifier(this.env)));
      else if (params.kind === "cloud") {
        const { orgId, serverId } = params;
        await runCloudValidateJob(steps, (n) => validateNewCloudServerAttempt(sqlCloudValidateStore(perStatement(db, orgId), orgId, this.env, serverId), n));
      } else if (params.kind === "ssl-regenerate") await runRegenerateSslCertJob(steps, regenerateSslCertDeps(this.env), params);
      else if (params.kind === "delete-server")
        await runDeleteServerJob(
          steps,
          deleteServerDeps(this.env),
          params,
          // DP-210: HetznerDeletionFailed to the org's channels.
          cloudDeletionDeps(this.env, async (orgId, hetznerServerId, errorMessage) => void (await notifyOrg(this.env, orgId, buildNotification(freeployContext(this.env), { class: "HetznerDeletionFailed", input: { hetznerServerId, teamId: 0, errorMessage } })))),
        );
      else if (params.kind === "rotate-key") await runRotateKeyJob(steps, rotateKeyDeps(this.env), params);
      else if (params.kind === "image-scan") await runResourceScanJob(this.scanSteps(step), imageScanDeps(this.env), params);
      else if (params.kind === "image-scan-prepare") await runPrepareScannerJob(this.scanSteps(step), imageScanDeps(this.env), params);
      else if (params.kind === "image-scan-candidates") await runCandidateCheckJob(this.scanSteps(step, CANDIDATE_STEP_MINUTES), imageScanDeps(this.env), params);
      else if (params.kind === "image-scan-alert-check") await runAlertCheckJob(this.scanSteps(step), imageScanDeps(this.env), params);
      // DP-216: ImageRescanJob; a step may run a scan or a version check.
      else if (params.kind === "image-rescan") await runImageRescanJob(this.scanSteps(step, Math.max(IMAGE_SCAN_STEP_MINUTES, CANDIDATE_STEP_MINUTES)), imageScanDeps(this.env), params, { afterRescan: afterRescanHostScan });
      // DP-217: ScanHostPackagesJob.
      else if (params.kind === "host-scan") await runHostScanJob(this.scanSteps(step), imageScanDeps(this.env), params);
      // DP-218: ImageScanDigestJob.
      else if (params.kind === "image-scan-digest") await runImageScanDigestJob(this.scanSteps(step), imageScanDeps(this.env), params);
      else if (params.kind === "sentinel") await runSentinelJob(steps, sentinelDeps(this.env), params);
      else if (params.kind === "log-drain") await runLogDrainJob(steps, sentinelDeps(this.env), params);
      // DP-322: the instance's output is the installation's activity (its log), which the page's monitor reads.
      else if (params.kind === "sysbox-install") return await runSysboxInstallJob(this.scanSteps(step, 65), sentinelDeps(this.env), params);
      else if (params.kind === "github-runners-reconcile") await runReconcileJob(this.scanSteps(step, 10), githubRunnerJobDeps(this.env));
      else if (params.kind === "github-runner-deregister") await this.scanSteps(step, 5).do("deregister", () => deregisterRunner(githubRunnerJobDeps(this.env), params));
      else if (params.kind === "github-runner") await runGithubRunnerJob(this.scanSteps(step, Math.ceil(PROVISION_TIMEOUT_SECONDS / 60) + 5), githubRunnerJobDeps(this.env), params);
      else if (params.kind === "patch-check") await runPatchCheckJob(this.scanSteps(step, PATCH_CHECK_STEP_MINUTES), packageJobDeps(this.env), params);
      else if (params.kind === "packages-update") await runPackagesUpdateJob(this.scanSteps(step, Math.ceil(PACKAGES_UPDATE_TIMEOUT_SECONDS / 60) + 5), packageJobDeps(this.env), params);
      else if (params.kind === "cloudflared") {
        // The instance's output is the activity the page's monitor reads.
        return await runCloudflaredJob(this.scanSteps(step, CLOUDFLARED_STEP_MINUTES), sentinelDeps(this.env), params);
      }
      else await runInstallJob(steps, sqlInstallJobOps(db, this.env, params as ServerInstallParams, traefikNotifier(this.env)), params as ServerInstallParams);
    } finally {
      await db.dispose();
    }
    return undefined;
  }

  /** DP-181: a scan's step may run as long as the server lock lasts (MAX_LOCK_TTL), never twice. */
  private scanSteps(step: WorkflowStep, minutes: number = IMAGE_SCAN_STEP_MINUTES) {
    const config = { retries: { limit: 0, delay: 1000 }, timeout: `${minutes} minutes` } as const;
    return {
      do: <T>(name: string, fn: () => Promise<T>) => step.do(name, config, fn as () => Promise<never>) as Promise<T>,
      sleep: (name: string, seconds: number) => step.sleep(name, seconds * 1000),
    };
  }

  /** DP-142: what a status check reaches — the database, the server's SshSession, the org's notification channels. */
  private checkDeps(): ServerCheckDeps {
    const env = this.env;
    const hyperdrive = env.PLATFORM_DB!;
    const sessions = env.SSH_SESSION;
    if (!sessions) throw new Error("The status check needs SSH_SESSION.");
    return {
      db: () => createSqlExecutor(hyperdrive),
      executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
      secret: env.DEPLOY_ENCRYPTION_KEY,
      ctx: freeployContext(env),
      notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
      enabledChannels: async (orgId, event) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), event),
      // DP-178: CheckAndStartSentinelJob after a check that read the containers.
      checkSentinel: (orgId, serverId, state) => checkAndStartSentinel(sentinelDeps(env), orgId, serverId, state).then(() => undefined),
      // DP-179: checkLogDrainContainer after a check that read the containers.
      checkLogDrain: (orgId, serverId, container) => checkLogDrainContainer(sentinelDeps(env), orgId, serverId, container).then(() => undefined),
      // DP-208: the TCP proxy of a public database, as the proxy-start and proxy-stop jobs of the deployment Workflow.
      databaseProxy: async (orgId, action) => void (await dispatchDatabaseProxyJob(env.DEPLOYMENT_WORKFLOW, orgId, action)),
    };
  }
}

/** DP-178: what Sentinel's start and stop reach — the database, the server's SshSession, the push endpoint's base. */
export function sentinelDeps(env: Env): SentinelDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("Sentinel needs SSH_SESSION.");
  return { db: () => createSqlExecutor(hyperdrive), executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid), secret: env.DEPLOY_ENCRYPTION_KEY, consoleUrl: env.DEPLOY_CONSOLE_URL };
}
