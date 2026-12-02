// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledJobManager.php (processDockerCleanups, processDockerCleanup,
// getDockerCleanupSkipReason, isDueCandidateBeforeExpensiveChecks) and app/Jobs/DockerCleanupJob.php
// (failInterruptedExecutions) (Apache-2.0), modified.
//
// DP-146: the scheduled Docker cleanups, on deploy-core-worker's cron tick (the status check's and the backups'). Each
// tick first fails the cleanups that lost their Workflow (running longer than the lock, DockerCleanupFailed to their
// team), then reads every server with an address as the platform operator — only its uuid, org, frequency, timezone,
// whether it is functional and its two prune switches — and starts one DockerCleanupJob ("cleanup" instance of the
// server's Workflow) for each server whose docker_cleanup_frequency is due in its timezone within the catch-up window.
// The instance's id names the server and the occurrence, so a later tick that sees the same occurrence starts none. A
// server that is not functional is skipped (no execution), as Coolify records a skipped occurrence.
import { asPlatformAdmin, failInterruptedDockerCleanups, listServersToClean, type ServerToCleanRow } from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { dockerCleanupInstanceId, DOCKER_CLEANUP_MESSAGES, OVERLAP_LOCK_EXPIRES_AFTER, type DockerCleanupParams } from "./docker-cleanup.js";

/** ServerSetting's default docker_cleanup_frequency (data_get(…, '0 * * * *') when unset). */
const DEFAULT_FREQUENCY = "0 * * * *";
const DISPATCH_CONCURRENCY = 10;

export interface CleanupDispatchDeps {
  servers(): Promise<ServerToCleanRow[]>;
  create(options: { id: string; params: DockerCleanupParams }): Promise<unknown>;
}

export interface CleanupDispatchSummary {
  dispatched: number;
  skipped: number;
  failed: number;
}

async function pooled<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/** processDockerCleanups(): one DockerCleanupJob per server and occurrence. */
export async function dispatchScheduledCleanups(deps: CleanupDispatchDeps, at: Date): Promise<CleanupDispatchSummary> {
  const summary: CleanupDispatchSummary = { dispatched: 0, skipped: 0, failed: 0 };
  const due: Array<{ server: ServerToCleanRow; occurrence: Date }> = [];
  for (const server of await deps.servers()) {
    const occurrence = dueCronOccurrence(server.docker_cleanup_frequency || DEFAULT_FREQUENCY, at, server.server_timezone, CATCH_UP_WINDOW_MINUTES);
    if (!occurrence) continue;
    if (!server.server_functional) {
      summary.skipped++;
      continue;
    }
    due.push({ server, occurrence });
  }
  await pooled(due, DISPATCH_CONCURRENCY, async ({ server, occurrence }) => {
    try {
      await deps.create({
        id: dockerCleanupInstanceId(server.uuid, "scheduled", occurrence),
        params: { kind: "cleanup", orgId: server.org_id, serverId: server.id, trigger: "scheduled", deleteUnusedVolumes: server.delete_unused_volumes, deleteUnusedNetworks: server.delete_unused_networks },
      });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  });
  return summary;
}

/** The scheduled() handler's Docker cleanups: nothing without the executor and the server's Workflow. */
export async function runDockerCleanupCron(env: Env, at: Date, notifyFailed: (orgId: string, server: { id: string; uuid: string; name: string }, error: string) => Promise<void>): Promise<CleanupDispatchSummary | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    // DockerCleanupJob::failInterruptedExecutions()
    const interrupted = await asPlatformAdmin(db, (tx) => failInterruptedDockerCleanups(tx, OVERLAP_LOCK_EXPIRES_AFTER, DOCKER_CLEANUP_MESSAGES.interrupted));
    for (const x of interrupted) await notifyFailed(x.org_id, { id: x.server_id, uuid: x.server_uuid, name: x.server_name }, DOCKER_CLEANUP_MESSAGES.interrupted);
    return await dispatchScheduledCleanups({ servers: () => asPlatformAdmin(db, (tx) => listServersToClean(tx)), create: (options) => workflow.create(options) }, at);
  } finally {
    await db.dispose();
  }
}
