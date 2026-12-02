// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledJobManager.php (processScheduledBackupsAndTasks,
// dueScheduledBackups, processScheduledBackup, getBackupSkipReason, isDueCandidateBeforeExpensiveChecks, serverTimezone)
// and app/Services/ScheduledJobDeliveryService.php (CATCH_UP_WINDOW_MINUTES, recordAndPublish's one run per occurrence)
// (Apache-2.0), modified.
//
// DP-145: the scheduled database backups, from deploy-core-worker's cron (every MONITORING_INTERVAL_MINUTES, the same
// tick as the status check). Each tick lists the enabled schedules of standalone databases on a functional server — as
// the platform operator, and only their uuid, org, frequency and the server's timezone — and finds for each the last
// occurrence of its frequency in that timezone at or before the tick. When that occurrence is no older than the
// catch-up window, a backup run is started: an instance of the deployment Workflow whose id names the schedule and the
// occurrence, so the ticks that see the same occurrence start it once (a second create with that id fails).
import { asPlatformAdmin, listScheduledBackupsToRun, listScheduledServiceDatabaseBackupsToRun, type ScheduledBackupToRunRow } from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { backupJobInstanceId, type BackupJobParams } from "./backup-job.js";

/** ScheduledJobDeliveryService::CATCH_UP_WINDOW_MINUTES */
export const CATCH_UP_WINDOW_MINUTES = 10;
/** How many Workflow instances the cron creates at once. */
const DISPATCH_CONCURRENCY = 10;

export interface BackupDispatchDeps {
  /** The schedules to consider, read as the platform operator. */
  backups(): Promise<ScheduledBackupToRunRow[]>;
  create(options: { id: string; params: BackupJobParams }): Promise<unknown>;
}

export interface BackupDispatchSummary {
  due: number;
  dispatched: number;
  /** Not started: an instance with the occurrence's id exists (an earlier tick started it), or create failed. */
  failed: number;
  /** A schedule whose server is not functional: getBackupSkipReason()'s server_not_functional. */
  skipped: number;
}

/** Runs fn over the items, `limit` at a time. */
async function pooled<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/** ScheduledJobManager's backups: one run per schedule and occurrence. */
export async function dispatchScheduledBackups(deps: BackupDispatchDeps, at: Date): Promise<BackupDispatchSummary> {
  const summary: BackupDispatchSummary = { due: 0, dispatched: 0, failed: 0, skipped: 0 };
  const due: Array<{ backup: ScheduledBackupToRunRow; occurrence: Date }> = [];
  for (const backup of await deps.backups()) {
    const occurrence = dueCronOccurrence(backup.frequency, at, backup.server_timezone, CATCH_UP_WINDOW_MINUTES);
    if (!occurrence) continue;
    summary.due++;
    if (!backup.server_functional) {
      summary.skipped++;
      continue;
    }
    due.push({ backup, occurrence });
  }
  await pooled(due, DISPATCH_CONCURRENCY, async ({ backup, occurrence }) => {
    try {
      await deps.create({ id: backupJobInstanceId(backup.uuid, occurrence, "scheduled"), params: { orgId: backup.org_id, backup: backup.uuid, trigger: "scheduled" } });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  });
  return summary;
}

/** Freeploy's: the SSH executor, the deployment Workflow and the database are bound (stage, prod). */
export const canRunBackups = (env: Pick<Env, "SSH_SESSION" | "DEPLOYMENT_WORKFLOW" | "PLATFORM_DB">): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW && env.PLATFORM_DB);

/** The scheduled() handler's backups: nothing without the executor and the Workflow. */
export async function runBackupCron(env: Env, at: Date): Promise<BackupDispatchSummary | null> {
  if (!canRunBackups(env)) return null;
  const workflow = env.DEPLOYMENT_WORKFLOW!;
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    // DP-197: and the schedules of services' databases.
    const backups = () => asPlatformAdmin(db, async (tx) => [...(await listScheduledBackupsToRun(tx)), ...(await listScheduledServiceDatabaseBackupsToRun(tx))].sort((a, b) => Number(a.id) - Number(b.id)));
    return await dispatchScheduledBackups({ backups, create: (options) => workflow.create(options) }, at);
  } finally {
    await db.dispose();
  }
}
