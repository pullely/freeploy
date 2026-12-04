// deploy-core-worker: the deploy bounded context (freeploy-coolify-parity DP2).
// Never public: api-edge forwards /v1/organizations/{org}/deploy/* here after
// resolving the actor. Every database access goes through withOrg()
// (@saas/db/deploy), which confines the transaction to one org with
// Postgres row-level security.
import type { Env } from "./env.js";
import { appendTimingsToResponse, createTimings } from "@saas/contracts/timing";
import { prefixedSink, runWithTimingSink } from "@saas/db/hyperdrive";
import { route } from "./router.js";
import { runMonitoringCron } from "./servers/monitoring.js";
import { runBackupCron } from "./databases/backup-schedule.js";
import { runDockerCleanupCron } from "./servers/docker-cleanup-cron.js";
import { notifyDockerCleanupFailed } from "./servers/docker-cleanup.js";
import { dockerCleanupDeps } from "./servers/install-workflow.js";
import { runRegenerateSslCertCron } from "./ssl/regenerate-job.js";
import { runScheduledTaskCron } from "./applications/scheduled-task-schedule.js";
import { runMissingBackupsCron } from "./databases/missing-backups.js";
import { runImportUploadCleanupCron } from "./databases/operation-reservation.js";
import { runTraefikCheckCron } from "./servers/traefik-check-job.js";
import { runImageRescanCron } from "./image-scan/rescan-job.js";
import { runImageScanDigestCron } from "./image-scan/digest-job.js";
import { runMissingVolumeBackupsCron, runVolumeBackupCron } from "./volume-backups/schedule.js";
import { runGithubRunnersReconcileCron } from "./servers/github-runner-reconcile.js";
import { bindPlatformGithub } from "./sources/platform-github.js";
import { runPlatformRelayRetryCron } from "./sources/platform-relays.js";
import { handlePlatformGithubWebhook, prunePlatformDeliveriesCron } from "./handlers/platform-webhooks.js";
import { runPatchCheckCron } from "./servers/patch-settings.js";

export { SshSession } from "./ssh-session.js";
// DP-128: bound as SERVER_INSTALL_WORKFLOW where SSH_SESSION is (stage).
export { ServerInstallWorkflow } from "./servers/install-workflow.js";
// DP-131: bound as DEPLOYMENT_WORKFLOW where SSH_SESSION is (stage).
export { ApplicationDeploymentWorkflow } from "./deployments/workflow.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // DP-246: the Freeploy GitHub App's installation tokens come from integrations-worker over INTEGRATIONS_WORKER.
    bindPlatformGithub(env);
    // DP-274: the request's own Server-Timing entries, `dc_`-prefixed: membership's and policy's calls with their own
    // entries, the database's connect, transactions and queries (@saas/db/hyperdrive's timing sink), and the total.
    const timings = createTimings();
    const started = Date.now();
    const response = await runWithTimingSink(prefixedSink(timings, "dc_"), () => route(request, env));
    timings.add("dc_total", Date.now() - started);
    return appendTimingsToResponse(response, timings, (r) => new Response(r.body, r));
  },
  // DP-142: ServerManagerJob — one status check per server, as instances of the server's Workflow
  // (servers/monitoring.ts). The cron is set on stage and prod; without SSH_SESSION and the Workflow it does nothing.
  // DP-145: on the same tick, ScheduledJobManager's database backups — one run per schedule and occurrence, as
  // instances of the deployment Workflow (databases/backup-schedule.ts).
  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    bindPlatformGithub(env);
    const at = new Date(controller.scheduledTime);
    // DP-146: and the servers' scheduled Docker cleanups (servers/docker-cleanup-cron.ts).
    const notifyCleanupFailed = (orgId: string, server: { id: string; uuid: string; name: string }, error: string) => notifyDockerCleanupFailed(dockerCleanupDeps(env), orgId, server, error);
    // DP-168: and RegenerateSslCertJob twice a day (ssl/regenerate-job.ts).
    // DP-191: and the scheduled tasks, one ScheduledTaskJob per task and occurrence (applications/scheduled-task-schedule.ts).
    // DP-194: and CheckMissingDatabaseBackupsJob hourly (databases/missing-backups.ts); DP-196: and
    // CleanupDatabaseImportUploads hourly (databases/operation-reservation.ts).
    // DP-209: and CheckTraefikVersionJob every hour (servers/traefik-check-job.ts).
    // DP-216: and each server's daily ImageRescanJob at its slot (image-scan/rescan-job.ts); DP-218: and each org's
    // daily ImageScanDigestJob (image-scan/digest-job.ts).
    // DP-220: and the volume backups with their recoveries (volume-backups/schedule.ts), and
    // CheckMissingVolumeBackupsJob hourly.
    // DP-224: and ReconcileGithubRunnersJob, two passes a minute apart per tick (servers/github-runner-reconcile.ts).
    // DP-251: and each server's scheduled ServerPatchCheckJob at its patchCheckCron() (servers/patch-settings.ts).
    // DP-271: and the Freeploy GitHub App's failed relays, pulled from integrations-worker and run again
    // (sources/platform-relays.ts); hourly, the delivery claims older than a day are forgotten.
    const [checks, backups, cleanups, certificates, tasks, missing, uploads, traefik, rescans, digests, volumes, missingVolumes, runners, patchChecks, relays, deliveries] = await Promise.allSettled([
      runMonitoringCron(env, at),
      runBackupCron(env, at),
      runDockerCleanupCron(env, at, notifyCleanupFailed),
      runRegenerateSslCertCron(env, at),
      runScheduledTaskCron(env, at),
      runMissingBackupsCron(env, at),
      runImportUploadCleanupCron(env, at),
      runTraefikCheckCron(env, at),
      runImageRescanCron(env, at),
      runImageScanDigestCron(env, at),
      runVolumeBackupCron(env, at),
      runMissingVolumeBackupsCron(env, at),
      runGithubRunnersReconcileCron(env, at),
      runPatchCheckCron(env, at),
      runPlatformRelayRetryCron(env, (request, requestId) => handlePlatformGithubWebhook(request, env, requestId)),
      prunePlatformDeliveriesCron(env, at),
    ]);
    const rl = relays.status === "fulfilled" ? relays.value : null;
    if (rl && rl.claimed > 0) console.warn(`[scheduled] GitHub App relays: ${rl.relayed} relayed, ${rl.failed} failed of ${rl.claimed} retried`);
    const pc = patchChecks.status === "fulfilled" ? patchChecks.value : null;
    if (pc && pc.dispatched > 0) console.warn(`[scheduled] patch checks: ${pc.dispatched} started`);
    const dg = digests.status === "fulfilled" ? digests.value : null;
    if (dg && dg.dispatched > 0) console.warn(`[scheduled] image security digests: ${dg.dispatched} started`);
    const rs = rescans.status === "fulfilled" ? rescans.value : null;
    if (rs && rs.dispatched > 0) console.warn(`[scheduled] image rescans: ${rs.dispatched} started`);
    const v = volumes.status === "fulfilled" ? volumes.value : null;
    if (v && (v.dispatched > 0 || v.recoveries > 0)) console.warn(`[scheduled] volume backups: ${v.dispatched} started, ${v.skipped} skipped, ${v.recoveries} recoveries started`);
    const mv = missingVolumes.status === "fulfilled" ? missingVolumes.value : null;
    if (mv && mv.notified > 0) console.warn(`[scheduled] missing volume backups: ${mv.notified} notified of ${mv.missing}`);
    const u = uploads.status === "fulfilled" ? uploads.value : null;
    if (u && u.deleted > 0) console.warn(`[scheduled] import uploads: ${u.deleted} deleted, ${u.kept} kept`);
    const m = missing.status === "fulfilled" ? missing.value : null;
    if (m && m.notified > 0) console.warn(`[scheduled] missing backups: ${m.notified} notified of ${m.missing}`);
    if (certificates.status === "fulfilled" && certificates.value?.dispatched) console.warn("[scheduled] SSL certificates: regeneration started");
    const summary = checks.status === "fulfilled" ? checks.value : null;
    if (summary && (summary.dispatched > 0 || summary.failed > 0)) console.warn(`[scheduled] server checks: ${summary.dispatched} started, ${summary.skipped} skipped (backoff), ${summary.failed} not started`);
    const b = backups.status === "fulfilled" ? backups.value : null;
    if (b && b.dispatched > 0) console.warn(`[scheduled] database backups: ${b.dispatched} started, ${b.skipped} skipped (server not functional)`);
    const c = cleanups.status === "fulfilled" ? cleanups.value : null;
    if (c && c.dispatched > 0) console.warn(`[scheduled] docker cleanups: ${c.dispatched} started, ${c.skipped} skipped (server not functional)`);
    const t = tasks.status === "fulfilled" ? tasks.value : null;
    if (t && (t.dispatched > 0 || t.deleted > 0)) console.warn(`[scheduled] scheduled tasks: ${t.dispatched} started, ${t.skipped} skipped (server not functional or resource not running), ${t.deleted} deleted (server or resource gone)`);
    if (traefik.status === "fulfilled" && traefik.value?.dispatched) console.warn("[scheduled] Traefik version check started");
    for (const r of [checks, backups, cleanups, certificates, tasks, missing, uploads, traefik, rescans, digests, volumes, missingVolumes, runners, patchChecks, relays, deliveries]) if (r.status === "rejected") throw r.reason;
  },
} satisfies ExportedHandler<Env>;
