// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledJobManager.php (processScheduledVolumeBackups,
// processScheduledVolumeBackup, recoverStoppedVolumeBackupContainers, VOLUME_BACKUP_RECOVERY_INTERVAL_MINUTES,
// VOLUME_BACKUP_RECOVERY_MAX_DISPATCHES), app/Jobs/CheckMissingVolumeBackupsJob.php (handle, notifyIfMissing),
// app/Console/Kernel.php (->hourly()) and app/Models/NotificationThrottle.php (sendOnce) (Apache-2.0), modified.
//
// DP-220: the cron's volume backups, on deploy-core-worker's tick (every 2 minutes) where the SSH executor and the
// deployment Workflow are bound:
//   - the recoveries first: each execution with a pending recovery that needs no attention (a stopped-container
//     recovery waits for its server to be functional) starts VolumeBackupRecoveryJob, at most once per execution and
//     5 minutes (the Workflow instance's id names the interval, as Cache::add() of dispatchCacheKey() does), at most 100
//     per tick;
//   - the schedules: each enabled schedule whose target and server exist and whose frequency is due on the server's
//     wall clock starts one run per occurrence (DP-145's dueCronOccurrence() and instance ids); a schedule with a
//     stopped-container recovery pending, or on a server that is not functional, is skipped;
//   - DP-234: a schedule whose volume or directory is gone is deleted (DeleteScheduledVolumeBackup::run() with its
//     archives: the S3 copies; local ones cannot be reached without the resource's server, so a schedule that still has
//     some fails there and is tried again at the next tick, as Coolify's logs the error and tries again).
// And CheckMissingVolumeBackupsJob on the first tick of each hour (DP-194's isHourlyTick()), where PLATFORM_DB is bound:
// each enabled schedule with "notify when no backup for N days" whose last activity is N or more days old sends
// BackupMissing once for each period without activity (NotificationThrottle::sendOnce()).
import { asPlatformAdmin, claimNotificationThrottleSentBefore, listMissingVolumeBackups, listOrphanedVolumeBackupSchedules, listPendingVolumeBackupRecoveries, listScheduledVolumeBackupsToRun, releaseNotificationThrottle, withOrg, type MissingVolumeBackupRow, type OrphanedVolumeBackupScheduleRow, type PendingVolumeBackupRecoveryRow, type ScheduledVolumeBackupToRunRow } from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor, type TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { CATCH_UP_WINDOW_MINUTES, canRunBackups } from "../databases/backup-schedule.js";
import { isHourlyTick } from "../databases/missing-backups.js";
import { enabledChannels } from "../notifications/delivery.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";
import { buildNotification } from "../notifications/payloads.js";
import { freeployContext, loadOrgChannelSettings, notifyOrg, runNotificationsInOrg } from "../handlers/notifications.js";
import { deleteVolumeBackupScheduleWithArchives, volumeBackupFileDeps } from "./files.js";
import { resourceUrl, targetName, targetType, volumeBackupJobInstanceId, volumeBackupRecoveryInstanceId, type VolumeBackupJobParams, type VolumeBackupRecoveryJobParams } from "./job.js";

/** ScheduledJobManager::VOLUME_BACKUP_RECOVERY_MAX_DISPATCHES */
export const VOLUME_BACKUP_RECOVERY_MAX_DISPATCHES = 100;
const BACKUP_MORPH_CLASS = "App\\Models\\ScheduledVolumeBackup";
/** BackupMissing::class of a volume backup: the throttle's notification. */
export const VOLUME_BACKUP_MISSING_NOTIFICATION = "App\\Notifications\\VolumeBackup\\BackupMissing";

export interface VolumeBackupDispatchDeps {
  backups(): Promise<ScheduledVolumeBackupToRunRow[]>;
  recoveries(): Promise<PendingVolumeBackupRecoveryRow[]>;
  create(options: { id: string; params: VolumeBackupJobParams | VolumeBackupRecoveryJobParams }): Promise<unknown>;
  /** DP-234: the enabled schedules whose volume or directory is gone. Absent: none is deleted. */
  orphans?(): Promise<OrphanedVolumeBackupScheduleRow[]>;
  /** DP-234: DeleteScheduledVolumeBackup::run($backup, $server) of one of them; throws what it refuses. */
  deleteOrphan?(schedule: OrphanedVolumeBackupScheduleRow): Promise<void>;
}

export interface VolumeBackupDispatchSummary {
  due: number;
  dispatched: number;
  /** Not started: an instance with the occurrence's id exists, or create failed. */
  failed: number;
  /** server_not_functional or stopped_container_recovery_pending. */
  skipped: number;
  recoveries: number;
  /** DP-234: schedules deleted because their volume or directory is gone. */
  deleted: number;
}

/** recoverStoppedVolumeBackupContainers() then processScheduledVolumeBackups(). */
export async function dispatchScheduledVolumeBackups(deps: VolumeBackupDispatchDeps, at: Date): Promise<VolumeBackupDispatchSummary> {
  const summary: VolumeBackupDispatchSummary = { due: 0, dispatched: 0, failed: 0, skipped: 0, recoveries: 0, deleted: 0 };
  for (const x of await deps.recoveries()) {
    if (summary.recoveries >= VOLUME_BACKUP_RECOVERY_MAX_DISPATCHES) break;
    if (x.stop_recovery_pending && x.server_functional === false) continue;
    try {
      await deps.create({ id: volumeBackupRecoveryInstanceId(x.uuid, at, false), params: { orgId: x.org_id, volumeBackupRecovery: x.uuid } });
      summary.recoveries++;
    } catch {
      // Cache::add() failed: dispatched within the interval already.
    }
  }
  // DP-234: `! $backup->backupable` — DeleteScheduledVolumeBackup::run(), the schedule skipped ('resource_deleted').
  if (deps.orphans && deps.deleteOrphan) {
    for (const o of await deps.orphans()) {
      summary.skipped++;
      try {
        await deps.deleteOrphan(o);
        summary.deleted++;
      } catch {
        // The lock, a running backup or local archives without a server: tried again at the next tick.
      }
    }
  }
  for (const b of await deps.backups()) {
    if (b.recovery_pending) {
      summary.skipped++;
      continue;
    }
    const occurrence = dueCronOccurrence(b.frequency, at, b.server_timezone, CATCH_UP_WINDOW_MINUTES);
    if (!occurrence) continue;
    summary.due++;
    if (!b.server_functional) {
      summary.skipped++;
      continue;
    }
    try {
      await deps.create({ id: volumeBackupJobInstanceId(b.uuid, occurrence, "scheduled"), params: { orgId: b.org_id, volumeBackup: b.uuid, trigger: "scheduled" } });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  }
  return summary;
}

/** The scheduled() handler's volume backups: nothing without the executor and the Workflow. */
export async function runVolumeBackupCron(env: Env, at: Date): Promise<VolumeBackupDispatchSummary | null> {
  if (!canRunBackups(env)) return null;
  const workflow = env.DEPLOYMENT_WORKFLOW!;
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await dispatchScheduledVolumeBackups(
      {
        backups: () => asPlatformAdmin(db, (tx) => listScheduledVolumeBackupsToRun(tx)),
        recoveries: () => asPlatformAdmin(db, (tx) => listPendingVolumeBackupRecoveries(tx)),
        create: (options) => workflow.create(options),
        orphans: () => asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx)),
        deleteOrphan: (o) =>
          deleteVolumeBackupScheduleWithArchives(
            volumeBackupFileDeps(env, o.org_id, o.uuid, (fn) => withOrg(db, o.org_id, fn)),
            { id: o.id, timeout: o.timeout },
            { local: true, s3: true },
          ),
      },
      at,
    );
  } finally {
    await db.dispose();
  }
}

// ── CheckMissingVolumeBackupsJob ────────────────────────────────────────────

export interface MissingVolumeBackupDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  ctx: PayloadContext;
  notify(orgId: string, notification: Notification): Promise<void>;
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  now?: () => Date;
}

export interface MissingVolumeBackupSummary {
  missing: number;
  notified: number;
  skipped: number;
}

const utc = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");

async function run<T>(deps: MissingVolumeBackupDeps, fn: (db: TransactionalSqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await fn(db);
  } finally {
    await db.dispose();
  }
}

const inOrg = <T>(deps: MissingVolumeBackupDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => run(deps, (db) => withOrg(db, orgId, fn));

/** notifyIfMissing() for one schedule the list found (its date check is in the list's query). */
async function notifyIfMissing(deps: MissingVolumeBackupDeps, b: MissingVolumeBackupRow, now: string): Promise<boolean> {
  if ((await deps.enabledChannels(b.org_id, "backup_failure")).length === 0) return false;
  const subject = { type: BACKUP_MORPH_CLASS, id: b.id };
  if (!(await inOrg(deps, b.org_id, (tx) => claimNotificationThrottleSentBefore(tx, b.org_id, subject, VOLUME_BACKUP_MISSING_NOTIFICATION, b.last_activity_at, now)))) return false;
  try {
    const notification = buildNotification(deps.ctx, {
      class: "VolumeBackupMissing",
      input: {
        backup: { uuid: b.uuid, frequency: b.frequency, missing_backup_notification_days: Number(b.missing_backup_notification_days), resourceName: b.resource_name, targetType: targetType(b), targetName: targetName(b), resourceUrl: resourceUrl(deps.ctx, b) },
        last_execution_at: b.last_execution_at,
      },
    });
    await deps.notify(b.org_id, notification);
    return true;
  } catch (e) {
    await inOrg(deps, b.org_id, (tx) => releaseNotificationThrottle(tx, subject, VOLUME_BACKUP_MISSING_NOTIFICATION));
    throw e;
  }
}

/** CheckMissingVolumeBackupsJob::handle() */
export async function checkMissingVolumeBackups(deps: MissingVolumeBackupDeps): Promise<MissingVolumeBackupSummary> {
  const now = utc(deps.now?.() ?? new Date());
  const rows = await run(deps, (db) => asPlatformAdmin(db, (tx) => listMissingVolumeBackups(tx, now)));
  const summary: MissingVolumeBackupSummary = { missing: rows.length, notified: 0, skipped: 0 };
  for (const b of rows) {
    try {
      if (await notifyIfMissing(deps, b, now)) summary.notified++;
      else summary.skipped++;
    } catch {
      summary.skipped++;
    }
  }
  return summary;
}

/** The scheduled() handler's missed volume backup check: hourly, and only where the database is bound. */
export async function runMissingVolumeBackupsCron(env: Env, at: Date): Promise<MissingVolumeBackupSummary | null> {
  if (!env.PLATFORM_DB || !isHourlyTick(at)) return null;
  const platformDb = env.PLATFORM_DB;
  return checkMissingVolumeBackups({
    db: () => createSqlExecutor(platformDb),
    ctx: freeployContext(env),
    notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
    enabledChannels: async (orgId, event) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), event),
  });
}
