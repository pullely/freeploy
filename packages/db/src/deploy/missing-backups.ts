// Derived from coollabsio/coolify@91b7e3e:app/Jobs/CheckMissingDatabaseBackupsJob.php (handle, notifyIfMissing),
// app/Models/ScheduledDatabaseBackup.php (latest_log, database) and app/Models/NotificationThrottle.php (claim with
// $sentBefore) (Apache-2.0), modified.
//
// DP-194: what the hourly missed-backup check reads — the enabled schedules with missing_backup_notification_days > 0
// whose last activity (the last execution, else the schedule's creation) is older than that many days — and the
// throttle claim that sends BackupMissing once for each period without backup activity. The list is read as the
// platform operator (asPlatformAdmin); the claim takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DATABASE_TABLES } from "./databases.js";

type Id = string | number;

const SERVICE_DATABASE = "App\\\\Models\\\\ServiceDatabase";

/** A schedule whose backups are missing: what BackupMissing and the throttle need, nothing secret. */
export interface MissingBackupRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  description: string | null;
  missing_backup_notification_days: number;
  /** $backup->last_execution_at ?? $backup->latest_log?->created_at, UTC "Y-m-d H:i:s"; null when it never ran. */
  last_execution_at: string | null;
  /** $lastExecutionAt ?? $backup->created_at, UTC "Y-m-d H:i:s". */
  last_activity_at: string;
  /** $backup->database?->name: null when the database is gone (soft-deleted or deleted). */
  database_name: string | null;
}

/** The morph class's table, for $backup->database (the standalone engines and a service's database). */
function databaseNameSql(): string {
  const arms = Object.values(DATABASE_TABLES).map(
    (t) => `WHEN E'${t.morphClass.replace(/\\/g, "\\\\")}' THEN (SELECT d.name FROM deploy.${t.table} d WHERE d.id = b.database_id AND d.deleted_at IS NULL)`,
  );
  arms.push(`WHEN E'${SERVICE_DATABASE}' THEN (SELECT d.name FROM deploy.service_databases d WHERE d.id = b.database_id AND d.deleted_at IS NULL)`);
  return `CASE b.database_type ${arms.join(" ")} ELSE NULL END`;
}

/**
 * CheckMissingDatabaseBackupsJob::handle() with notifyIfMissing()'s date check: the enabled schedules with
 * missing_backup_notification_days > 0 whose last activity is not after `now` (the application's clock, UTC
 * "Y-m-d H:i:s") minus that many days. Read as the platform operator.
 */
export async function listMissingDatabaseBackups(tx: SqlExecutor, now: string): Promise<MissingBackupRow[]> {
  const r = await tx.execute<MissingBackupRow>(
    `SELECT id, uuid, org_id, description, missing_backup_notification_days, to_char(last_execution_at, 'YYYY-MM-DD HH24:MI:SS') AS last_execution_at,
            to_char(COALESCE(last_execution_at, created_at), 'YYYY-MM-DD HH24:MI:SS') AS last_activity_at, database_name
       FROM (SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.description, b.missing_backup_notification_days, b.created_at,
                    COALESCE(b.last_execution_at, (SELECT x.created_at FROM deploy.scheduled_database_backup_executions x
                                                     WHERE x.scheduled_database_backup_id = b.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1)) AS last_execution_at,
                    ${databaseNameSql()} AS database_name
               FROM deploy.scheduled_database_backups b
              WHERE b.enabled AND b.missing_backup_notification_days > 0) m
      WHERE COALESCE(last_execution_at, created_at) IS NOT NULL
        AND COALESCE(last_execution_at, created_at) <= $1::timestamp - make_interval(days => missing_backup_notification_days)
      ORDER BY id::bigint`,
    [now],
  );
  return r.rows;
}

/**
 * NotificationThrottle::claim($notifiable, $notification, $sentBefore) with an absolute $sentBefore: true when the
 * notification was never sent for the notifiable, or last sent before that moment; the row then holds `now`. Both are
 * the application's clock, UTC "Y-m-d H:i:s".
 */
export async function claimNotificationThrottleSentBefore(tx: SqlExecutor, orgId: string, notifiable: { type: string; id: Id }, notification: string, sentBefore: string, now: string): Promise<boolean> {
  const renewed = await tx.execute(
    `UPDATE deploy.notification_throttles SET sent_at = ($5::timestamp AT TIME ZONE 'UTC') WHERE notifiable_type = $1 AND notifiable_id = $2 AND notification = $3 AND sent_at < ($4::timestamp AT TIME ZONE 'UTC') RETURNING id`,
    [notifiable.type, notifiable.id, notification, sentBefore, now],
  );
  if (renewed.rows.length > 0) return true;
  const r = await tx.execute(
    `INSERT INTO deploy.notification_throttles (notifiable_type, notifiable_id, notification, sent_at, org_id)
     SELECT $1::varchar, $2::bigint, $3::varchar, ($5::timestamp AT TIME ZONE 'UTC'), $4::uuid
      WHERE NOT EXISTS (SELECT 1 FROM deploy.notification_throttles WHERE notifiable_type = $1::varchar AND notifiable_id = $2::bigint AND notification = $3::varchar)
     RETURNING id`,
    [notifiable.type, notifiable.id, notification, orgId, now],
  );
  return r.rows.length > 0;
}
