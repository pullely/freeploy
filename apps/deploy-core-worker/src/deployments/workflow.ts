// The Cloudflare Workflow that runs one deployment (design.md: a Coolify job is a Workflow instance), bound as
// DEPLOYMENT_WORKFLOW (wrangler.template.jsonc, stage) with SSH_SESSION and exported from src/index.ts (DP-131).
// handlers/deployments.ts and the API's deploy start an instance for every deployment that starts (their `dispatch`).
//
// One instance runs one deployment: runDeploymentJob() (job.ts), one `step.do` for each of the engine's steps and a
// `step.sleep` for each of its waits. DP-134: an instance whose parameters name a `job` runs an application's stop or
// the server side of its delete instead (runApplicationJob(), application-jobs.ts); DP-140: one whose parameters name a
// `resource` runs a database's or a service's start, restart, stop or delete (runResourceJob(), resource-jobs.ts); DP-143:
// one whose `job` is "cleanup-preview" removes a preview from its server (runPreviewJob(), preview-jobs.ts); DP-145: one
// whose parameters name a `backup` runs a database backup (DatabaseBackupJob; runBackupJob(), databases/backup-job.ts);
// DP-148: one whose parameters name a `databaseImport` restores a backup into a database (runImportJob(), databases/imports.ts);
// DP-191: one whose parameters name a `scheduledTask` runs a scheduled task (ScheduledTaskJob; runScheduledTaskJob(),
// applications/scheduled-task-job.ts), its run step bounded by the task's timeout; DP-220: one whose parameters name a
// `volumeBackup` backs up a volume or directory (VolumeBackupJob; runVolumeBackupJob(), volume-backups/job.ts), and one
// that names a `volumeBackupRecovery` recovers an interrupted one (VolumeBackupRecoveryJob).
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { bindPlatformGithub } from "../sources/platform-github.js";
import { sessionFetcher } from "../ssh-session.js";
import { runDeploymentJob, type DeploymentWorkflowParams } from "./job.js";
import { isApplicationJob, runApplicationJob, type ApplicationJobParams, type ApplicationJobResult } from "./application-jobs.js";
import { isResourceJob, runResourceJob, type ResourceJobParams, type ResourceJobResult } from "./resource-jobs.js";
import { isPreviewJob, runPreviewJob, type PreviewJobParams } from "./preview-jobs.js";
import { isBackupJob, runBackupJob, type BackupJobParams, type BackupJobResult } from "../databases/backup-job.js";
import { isImportJob, runImportJob, type ImportJobParams, type ImportJobResult } from "../databases/imports.js";
import { isScheduledTaskJob, runScheduledTaskJob, type ScheduledTaskJobParams, type ScheduledTaskJobResult } from "../applications/scheduled-task-job.js";
import { isVolumeBackupJob, isVolumeBackupRecoveryJob, runVolumeBackupJob, runVolumeBackupRecoveryJob, dispatchVolumeBackupRecovery, type VolumeBackupJobParams, type VolumeBackupJobResult, type VolumeBackupRecoveryJobParams } from "../volume-backups/job.js";
import { isVolumeCloneJob, runVolumeCloneJob, type VolumeCloneJobParams, type VolumeCloneJobResult } from "./volume-clone-job.js";
import { freeployContext, loadOrgChannelSettings, notifyOrg, runNotificationsInOrg } from "../handlers/notifications.js";
import { enabledChannels } from "../notifications/delivery.js";
import { dispatchDockerCleanup } from "../servers/docker-cleanup.js";
import { dispatchScanAfterStart } from "../image-scan/scan-jobs.js";
import { buildNotification } from "../notifications/payloads.js";
import { fetchTeamBuildServerFallback } from "../membership-client.js";

export type { DeploymentWorkflowParams } from "./job.js";

/** What an instance runs: a deployment, an application job (DP-134), or a database's or service's job (DP-140). */
export type DeploymentWorkflowInstanceParams = DeploymentWorkflowParams | ApplicationJobParams | ResourceJobParams | PreviewJobParams | BackupJobParams | ImportJobParams | VolumeCloneJobParams | ScheduledTaskJobParams | VolumeBackupJobParams | VolumeBackupRecoveryJobParams;

/** What the Workflow can start: another instance of itself. */
export interface DeploymentWorkflowBinding {
  create(options: { id: string; params: DeploymentWorkflowInstanceParams }): Promise<unknown>;
}

/** A deployment may run for an hour (the server's deployment timeout); a step that hangs is not retried into a second run of its commands. */
const STEP = { retries: { limit: 0, delay: 1000 }, timeout: "60 minutes" } as const;

export class ApplicationDeploymentWorkflow extends WorkflowEntrypoint<Env, DeploymentWorkflowInstanceParams> {
  async run(event: WorkflowEvent<DeploymentWorkflowInstanceParams>, step: WorkflowStep): Promise<{ thrown: string | null } | ApplicationJobResult | ResourceJobResult | BackupJobResult | ImportJobResult | VolumeCloneJobResult | ScheduledTaskJobResult | VolumeBackupJobResult | { recovered: boolean; category: string | null }> {
    const env = this.env;
    // DP-246: a Freeploy GitHub App source's installation token is minted by integrations-worker, in the step that uses it.
    bindPlatformGithub(env);
    if (!env.PLATFORM_DB || !env.SSH_SESSION) throw new Error("The deployment Workflow needs PLATFORM_DB and SSH_SESSION.");
    const db = env.PLATFORM_DB;
    const sessions = env.SSH_SESSION;
    const steps = {
      do: (name: string, fn: () => Promise<string>) => step.do(name, STEP, fn),
      sleep: (name: string, seconds: number) => step.sleep(name, seconds * 1000),
    };
    const deps = {
      db: () => createSqlExecutor(db),
      executorFetch: (serverUuid: string) => sessionFetcher(sessions, serverUuid),
      secret: env.DEPLOY_ENCRYPTION_KEY,
      dispatch: async (params: DeploymentWorkflowParams) => {
        await env.DEPLOYMENT_WORKFLOW?.create({ id: params.deploymentUuid, params });
      },
      // DP-142: DeploymentSuccess and DeploymentFailed to the org's channels.
      notify: async (orgId: string, input: Parameters<typeof buildNotification>[1]) => void (await notifyOrg(env, orgId, buildNotification(freeployContext(env), input))),
      // DP-144: what a pull request comment links to.
      consoleUrl: freeployContext(env).baseUrl,
      // DP-146: CleanupDocker::dispatchAfterStop($server): a "cleanup" instance of the server's Workflow.
      cleanupAfterStop: async (orgId: string, serverId: string) =>
        void (await dispatchDockerCleanup(env.SERVER_INSTALL_WORKFLOW, `id${serverId}`, { kind: "cleanup", orgId, serverId, trigger: "after-stop", deleteUnusedVolumes: false, deleteUnusedNetworks: false })),
      // DP-156: whether a deployment may build on its own server when no build server is usable.
      buildServerFallback: (orgId: string) => fetchTeamBuildServerFallback(env.MEMBERSHIP_WORKER, orgId),
      // DP-181: ScanResourceImagesJob::dispatchAfterStart(): an "image-scan" instance of the server's Workflow.
      // DP-219: the same Workflow scans the images an application deployment started (DeploymentImageScan).
      ...(env.SERVER_INSTALL_WORKFLOW
        ? {
            imageScanWorkflow: env.SERVER_INSTALL_WORKFLOW,
            scanAfterStart: async (orgId: string, resource: "database" | "service", uuid: string) =>
              void (await dispatchScanAfterStart({ db: () => createSqlExecutor(db), executorFetch: (serverUuid) => sessionFetcher(sessions, serverUuid), secret: env.DEPLOY_ENCRYPTION_KEY }, env.SERVER_INSTALL_WORKFLOW!, orgId, resource, uuid)),
          }
        : {}),
    };
    const params = event.payload;
    // DP-173: a clone's volume data (CloneVolumeDataWithSourceStopped).
    if (isVolumeCloneJob(params)) return runVolumeCloneJob(steps, deps, params);
    if (isBackupJob(params)) {
      return runBackupJob(steps, {
        db: deps.db,
        executorFetch: deps.executorFetch,
        secret: deps.secret,
        ctx: freeployContext(env),
        notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
        enabledChannels: async (orgId, e) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), e),
      }, params);
    }
    if (isVolumeBackupJob(params) || isVolumeBackupRecoveryJob(params)) {
      const volumeSteps = { do: (name: string, fn: () => Promise<string>, timeoutSeconds?: number) => step.do(name, timeoutSeconds ? { retries: STEP.retries, timeout: `${timeoutSeconds} seconds` } : STEP, fn) };
      const volumeDeps = {
        db: deps.db,
        executorFetch: deps.executorFetch,
        secret: deps.secret,
        ctx: freeployContext(env),
        notify: async (orgId: string, notification: Parameters<typeof notifyOrg>[2]) => void (await notifyOrg(env, orgId, notification)),
        enabledChannels: async (orgId: string, e: string) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), e),
        dispatchRecovery: (orgId: string, executionUuid: string) => dispatchVolumeBackupRecovery(env, orgId, executionUuid, false),
      };
      return isVolumeBackupJob(params) ? runVolumeBackupJob(volumeSteps, volumeDeps, params) : runVolumeBackupRecoveryJob(volumeSteps, volumeDeps, params);
    }
    if (isScheduledTaskJob(params)) {
      return runScheduledTaskJob(
        { do: (name, fn, timeoutSeconds) => step.do(name, timeoutSeconds ? { retries: STEP.retries, timeout: `${timeoutSeconds} seconds` } : STEP, fn) },
        {
          db: deps.db,
          executorFetch: deps.executorFetch,
          secret: deps.secret,
          ctx: freeployContext(env),
          notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
          enabledChannels: async (orgId, e) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), e),
        },
        params,
      );
    }
    if (isImportJob(params)) return runImportJob(steps, { db: deps.db, executorFetch: deps.executorFetch, secret: deps.secret }, params);
    if (isResourceJob(params)) return runResourceJob(steps, deps, params);
    if (isPreviewJob(params)) return runPreviewJob(steps, deps, params);
    const other = params as Readonly<DeploymentWorkflowParams | ApplicationJobParams>;
    return isApplicationJob(other) ? runApplicationJob(steps, deps, other) : runDeploymentJob(steps, deps, other as DeploymentWorkflowParams);
  }
}
