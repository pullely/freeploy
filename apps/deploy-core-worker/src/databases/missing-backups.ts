// Derived from coollabsio/coolify@91b7e3e:app/Jobs/CheckMissingDatabaseBackupsJob.php (handle, notifyIfMissing),
// app/Console/Kernel.php (->hourly()) and app/Models/NotificationThrottle.php (sendOnce) (Apache-2.0), modified.
//
// DP-194: the missed-backup check. Once an hour (the first tick of deploy-core-worker's cron in each hour), every
// enabled database backup schedule with "notify when no backup for N days" set whose last activity — its last execution,
// else its creation — is N or more days old sends BackupMissing to the org's backup_failure channels, once for each
// period without backup activity: the throttle row (NotificationThrottle::sendOnce($backup, BackupMissing::class,
// $lastActivityAt, …)) is claimed first and given back when sending fails. A failure for one schedule never stops the others.
import { asPlatformAdmin, claimNotificationThrottleSentBefore, listMissingDatabaseBackups, releaseNotificationThrottle, withOrg, type MissingBackupRow } from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor, type TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { enabledChannels } from "../notifications/delivery.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";
import { buildNotification } from "../notifications/payloads.js";
import { freeployContext, loadOrgChannelSettings, notifyOrg, runNotificationsInOrg } from "../handlers/notifications.js";

/** ScheduledDatabaseBackup's morph class: the throttle's notifiable_type. */
const BACKUP_MORPH_CLASS = "App\\Models\\ScheduledDatabaseBackup";
/** BackupMissing::class: the throttle's notification. */
export const BACKUP_MISSING_NOTIFICATION = "App\\Notifications\\Database\\BackupMissing";

export interface MissingBackupDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  ctx: PayloadContext;
  notify(orgId: string, notification: Notification): Promise<void>;
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  now?: () => Date;
}

/** Carbon's toDateTimeString() in UTC. */
const utc = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");

export interface MissingBackupSummary {
  missing: number;
  notified: number;
  /** Throttled (already sent for this period), no channel for backup_failure, or sending failed. */
  skipped: number;
}

async function run<T>(deps: MissingBackupDeps, fn: (db: TransactionalSqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await fn(db);
  } finally {
    await db.dispose();
  }
}

const inOrg = <T>(deps: MissingBackupDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => run(deps, (db) => withOrg(db, orgId, fn));

/** notifyIfMissing() for one schedule the list found (its date check is in the list's query). */
async function notifyIfMissing(deps: MissingBackupDeps, b: MissingBackupRow, now: string): Promise<boolean> {
  if ((await deps.enabledChannels(b.org_id, "backup_failure")).length === 0) return false;
  const subject = { type: BACKUP_MORPH_CLASS, id: b.id };
  if (!(await inOrg(deps, b.org_id, (tx) => claimNotificationThrottleSentBefore(tx, b.org_id, subject, BACKUP_MISSING_NOTIFICATION, b.last_activity_at, now)))) return false;
  try {
    const notification = buildNotification(deps.ctx, {
      class: "BackupMissing",
      input: {
        backup: { uuid: b.uuid, description: b.description, missing_backup_notification_days: Number(b.missing_backup_notification_days), database: b.database_name === null ? null : { name: b.database_name } },
        last_execution_at: b.last_execution_at,
      },
    });
    await deps.notify(b.org_id, notification);
    return true;
  } catch (e) {
    await inOrg(deps, b.org_id, (tx) => releaseNotificationThrottle(tx, subject, BACKUP_MISSING_NOTIFICATION));
    throw e;
  }
}

/** CheckMissingDatabaseBackupsJob::handle() */
export async function checkMissingDatabaseBackups(deps: MissingBackupDeps): Promise<MissingBackupSummary> {
  const now = utc(deps.now?.() ?? new Date());
  const rows = await run(deps, (db) => asPlatformAdmin(db, (tx) => listMissingDatabaseBackups(tx, now)));
  const summary: MissingBackupSummary = { missing: rows.length, notified: 0, skipped: 0 };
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

/** ->hourly(): the cron's tick at minute 0 or 1 of an hour (it ticks every 2 minutes). */
export const isHourlyTick = (at: Date): boolean => at.getUTCMinutes() < 2;

/** The scheduled() handler's missed-backup check: hourly, and only where the database is bound. */
export async function runMissingBackupsCron(env: Env, at: Date): Promise<MissingBackupSummary | null> {
  if (!env.PLATFORM_DB || !isHourlyTick(at)) return null;
  const platformDb = env.PLATFORM_DB;
  return checkMissingDatabaseBackups({
    db: () => createSqlExecutor(platformDb),
    ctx: freeployContext(env),
    notify: async (orgId, notification) => void (await notifyOrg(env, orgId, notification)),
    enabledChannels: async (orgId, event) => enabledChannels(await runNotificationsInOrg(env, orgId, ({ store }) => loadOrgChannelSettings(store)), event),
  });
}
