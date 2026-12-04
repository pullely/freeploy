// Derived from coollabsio/coolify@91b7e3e:app/Jobs/VolumeBackupJob.php (handle, removeExpiredBackups,
// uploadToDestinations), app/Jobs/VolumeBackupRecoveryJob.php, app/Jobs/CheckMissingVolumeBackupsJob.php,
// app/Jobs/ScheduledJobManager.php (processScheduledVolumeBackups, recoverStoppedVolumeBackupContainers),
// app/Models/ScheduledVolumeBackup.php (server, targetResource, resourceUrl, sourcePath, targetType, targetName),
// app/Traits/HasS3Destinations.php (selectedS3Storages), app/Traits/HasS3Replicas.php (refreshS3Summary,
// withoutLiveS3Copies, s3Download) and app/Actions/Shared/DeleteScheduledVolumeBackup.php (Apache-2.0), modified.
//
// DP-220: what a volume backup run reads and writes — the schedule with its target (a persistent volume or a directory
// mount), the target's resource (an application, a service's part, a standalone database) and server, the executions
// and their S3 replicas, the retention, the recovery of an interrupted run, the cron's lists (read as the platform
// operator) and the missed-backup check. Every function takes the transaction of withOrg() unless it says otherwise.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DATABASE_TABLES } from "./databases.js";
import type { BackupStorageRow } from "./database-backup-runs.js";

type Id = string | number;
const NOW = "date_trunc('second', timezone('UTC', now()))";
const PLACEHOLDER_IP = "1.2.3.4";
const PERSISTENT = "App\\\\Models\\\\LocalPersistentVolume";
const FILE = "App\\\\Models\\\\LocalFileVolume";
const STANDALONE = "App\\\\Models\\\\StandaloneDocker";
const SWARM = "App\\\\Models\\\\SwarmDocker";
const esc = (morph: string): string => morph.replace(/\\/g, "\\\\");

/** The server of a row with destination_id/destination_type (destination->server). */
const destinationServer = (t: string): string =>
  `CASE WHEN ${t}.destination_type = E'${SWARM}' THEN (SELECT w.server_id FROM deploy.swarm_dockers w WHERE w.id = ${t}.destination_id)
        ELSE (SELECT sd.server_id FROM deploy.standalone_dockers sd WHERE sd.id = ${t}.destination_id AND ${t}.destination_type = E'${STANDALONE}') END`;

/**
 * Every resource a volume or directory can belong to, as targetResource() and server() read it: its morph class and id,
 * name, workdir() (the base of a relative directory), its server, and what its link() names — the kind, the uuid of
 * the resource it links to (a service's part links to its service), its environment.
 */
const RESOURCES = `
  SELECT E'App\\\\Models\\\\Application' AS type, a.id, a.name, '/data/coolify/applications/' || a.uuid AS workdir, ${destinationServer("a")} AS server_id,
         'application'::text AS link_kind, a.uuid AS link_uuid, a.environment_id
    FROM deploy.applications a WHERE a.deleted_at IS NULL
  UNION ALL
  SELECT E'App\\\\Models\\\\ServiceApplication', sa.id, sa.name, '/data/coolify/services/' || s.uuid, s.server_id, 'service', s.uuid, s.environment_id
    FROM deploy.service_applications sa JOIN deploy.services s ON s.id = sa.service_id AND s.deleted_at IS NULL WHERE sa.deleted_at IS NULL
  UNION ALL
  SELECT E'App\\\\Models\\\\ServiceDatabase', sd.id, sd.name, '/data/coolify/services/' || s.uuid, s.server_id, 'service', s.uuid, s.environment_id
    FROM deploy.service_databases sd JOIN deploy.services s ON s.id = sd.service_id AND s.deleted_at IS NULL WHERE sd.deleted_at IS NULL
  ${Object.values(DATABASE_TABLES)
    .map(
      (t) => `UNION ALL
  SELECT E'${esc(t.morphClass)}', d.id, d.name, '/data/coolify/databases/' || d.uuid, ${destinationServer("d")}, 'database', d.uuid, d.environment_id
    FROM deploy.${t.table} d WHERE d.deleted_at IS NULL`,
    )
    .join("\n  ")}`;

/** A schedule with its target: the volume's or the directory's columns, null where the target is gone. */
const SCHEDULE_TARGET = `
  FROM deploy.scheduled_volume_backups b
  LEFT JOIN deploy.local_persistent_volumes v ON b.backupable_type = E'${PERSISTENT}' AND v.id = b.backupable_id
  LEFT JOIN deploy.local_file_volumes f ON b.backupable_type = E'${FILE}' AND f.id = b.backupable_id
  LEFT JOIN (${RESOURCES}) r ON r.type = COALESCE(v.resource_type, f.resource_type) AND r.id = COALESCE(v.resource_id, f.resource_id)`;

export interface VolumeBackupForRunRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  frequency: string;
  s3_storage_id: string | null;
  save_s3: boolean;
  disable_local_backup: boolean;
  stop_during_backup: boolean;
  retention_amount_locally: number;
  retention_days_locally: number;
  retention_max_storage_locally: number;
  retention_amount_s3: number;
  retention_days_s3: number;
  retention_max_storage_s3: number;
  timeout: number | null;
  missing_backup_notification_days: number;
  /** "volume" or "directory"; null when the target is gone. */
  target_kind: "volume" | "directory" | null;
  target_uuid: string | null;
  /** The volume's name, or the directory's fs_path. */
  target_name: string | null;
  host_path: string | null;
  is_directory: boolean | null;
  resource_type: string | null;
  resource_name: string | null;
  workdir: string | null;
  server_id: string | null;
  link_kind: string | null;
  link_uuid: string | null;
  environment_uuid: string | null;
  project_uuid: string | null;
}

/** ScheduledVolumeBackup with backupable.resource, its server and the resource's link (VolumeBackupJob::handle()). */
export async function findVolumeBackupForRun(tx: SqlExecutor, uuid: string): Promise<VolumeBackupForRunRow | null> {
  const r = await tx.execute<VolumeBackupForRunRow>(
    `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.frequency, b.s3_storage_id::text AS s3_storage_id, b.save_s3, b.disable_local_backup, b.stop_during_backup,
            b.retention_amount_locally, b.retention_days_locally, b.retention_max_storage_locally::float8 AS retention_max_storage_locally,
            b.retention_amount_s3, b.retention_days_s3, b.retention_max_storage_s3::float8 AS retention_max_storage_s3, b.timeout, b.missing_backup_notification_days,
            CASE WHEN v.id IS NOT NULL THEN 'volume' WHEN f.id IS NOT NULL THEN 'directory' END AS target_kind,
            COALESCE(v.uuid, f.uuid) AS target_uuid, COALESCE(v.name, f.fs_path) AS target_name, v.host_path, f.is_directory,
            r.type AS resource_type, r.name AS resource_name, r.workdir, r.server_id::text AS server_id, r.link_kind, r.link_uuid,
            e.uuid AS environment_uuid, p.uuid AS project_uuid
       ${SCHEDULE_TARGET}
       LEFT JOIN deploy.environments e ON e.id = r.environment_id
       LEFT JOIN deploy.projects p ON p.id = e.project_id
      WHERE b.uuid = $1
      LIMIT 1`,
    [uuid],
  );
  return r.rows[0] ?? null;
}

const STORAGE_COLUMNS = "s.id::text AS id, s.uuid, s.name, s.type, s.region, s.bucket, s.endpoint, s.use_path_style_endpoint, s.skip_tls_verification, s.sftp_host_key, s.private_key_id::text AS private_key_id, s.key, s.secret";

/** selectedS3Storages() of a volume schedule: the pivot's storages by name with the primary first, else the legacy s3_storage_id. */
export async function selectedVolumeBackupStorages(tx: SqlExecutor, backupId: Id): Promise<BackupStorageRow[]> {
  const pivot = await tx.execute<BackupStorageRow & { is_primary: boolean }>(
    `SELECT ${STORAGE_COLUMNS}, (s.id IS NOT DISTINCT FROM b.s3_storage_id) AS is_primary
       FROM deploy.scheduled_volume_backup_s3_storage p
       JOIN deploy.s3_storages s ON s.id = p.s3_storage_id
       JOIN deploy.scheduled_volume_backups b ON b.id = p.scheduled_volume_backup_id
      WHERE p.scheduled_volume_backup_id = $1
      ORDER BY s.name, s.id`,
    [backupId],
  );
  if (pivot.rows.length > 0) return [...pivot.rows.filter((s) => s.is_primary), ...pivot.rows.filter((s) => !s.is_primary)].map(({ is_primary: _primary, ...s }) => s as BackupStorageRow);
  const legacy = await tx.execute<BackupStorageRow>(`SELECT ${STORAGE_COLUMNS} FROM deploy.scheduled_volume_backups b JOIN deploy.s3_storages s ON s.id = b.s3_storage_id WHERE b.id = $1`, [backupId]);
  return legacy.rows;
}

/** $this->backup->executions()->create(['s3_storage_id' => …]) and a replica per destination (s3_uploaded null). */
export async function insertVolumeBackupExecution(tx: SqlExecutor, x: { orgId: string; backupId: Id; uuid: string; s3StorageId: Id | null; storageIds: readonly Id[]; createdAt: string }): Promise<string> {
  const r = await tx.execute<{ id: string }>(
    `INSERT INTO deploy.scheduled_volume_backup_executions (uuid, scheduled_volume_backup_id, s3_storage_id, status, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'running', $4, $5, $5) RETURNING id::text AS id`,
    [x.uuid, x.backupId, x.s3StorageId, x.orgId, x.createdAt],
  );
  const id = r.rows[0]!.id;
  for (const storageId of x.storageIds) {
    await tx.execute(`INSERT INTO deploy.volume_backup_s3_replicas (execution_id, s3_storage_id, s3_storage_deleted, org_id, created_at, updated_at) VALUES ($1, $2, false, $3, ${NOW}, ${NOW})`, [id, storageId, x.orgId]);
  }
  return id;
}

export const VOLUME_EXECUTION_COLUMNS = [
  "status", "message", "size", "filename", "stop_container_ids", "stop_recovery_pending", "s3_cleanup_pending", "local_storage_deleted",
  "s3_storage_deleted", "s3_uploaded", "recovery_error", "recovery_needs_attention",
] as const;
export type VolumeExecutionChanges = Partial<Record<(typeof VOLUME_EXECUTION_COLUMNS)[number], string | number | boolean | null | string[]>> & {
  /** finished_at = now (the Worker's clock, as created_at). */
  finishedAt?: string;
  /** recovery_last_attempt_at: the time, or null. */
  recoveryLastAttemptAt?: string | null;
};

/** $execution->update([...]) */
export async function updateVolumeBackupExecution(tx: SqlExecutor, id: Id, changes: VolumeExecutionChanges): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const column of VOLUME_EXECUTION_COLUMNS) {
    if (!(column in changes)) continue;
    const value = changes[column];
    params.push(column === "stop_container_ids" ? (value === null ? null : JSON.stringify(value)) : value);
    sets.push(`"${column}" = $${params.length}${column === "stop_container_ids" ? "::json" : ""}`);
  }
  if (changes.finishedAt !== undefined) {
    params.push(changes.finishedAt);
    sets.push(`finished_at = $${params.length}`);
  }
  if (changes.recoveryLastAttemptAt !== undefined) {
    params.push(changes.recoveryLastAttemptAt);
    sets.push(`recovery_last_attempt_at = $${params.length}`);
  }
  if (sets.length === 0) return;
  await tx.execute(`UPDATE deploy.scheduled_volume_backup_executions SET ${sets.join(", ")}, updated_at = ${NOW} WHERE id = $1`, params);
}

export interface VolumeBackupExecutionRunRow extends SqlRow {
  id: string;
  uuid: string;
  scheduled_volume_backup_id: string;
  backup_uuid: string;
  status: string;
  message: string | null;
  filename: string | null;
  local_storage_deleted: boolean;
  stop_recovery_pending: boolean;
  s3_cleanup_pending: boolean;
  recovery_needs_attention: boolean;
  s3_storage_id: string | null;
}

const RUN_COLUMNS = `x.id::text AS id, x.uuid, x.scheduled_volume_backup_id::text AS scheduled_volume_backup_id, b.uuid AS backup_uuid, x.status, x.message, x.filename,
  x.local_storage_deleted, x.stop_recovery_pending, x.s3_cleanup_pending, x.recovery_needs_attention, x.s3_storage_id::text AS s3_storage_id`;

/** An execution by its uuid, with its schedule's uuid. */
export async function findVolumeBackupExecutionForRun(tx: SqlExecutor, uuid: string): Promise<VolumeBackupExecutionRunRow | null> {
  const r = await tx.execute<VolumeBackupExecutionRunRow>(`SELECT ${RUN_COLUMNS} FROM deploy.scheduled_volume_backup_executions x JOIN deploy.scheduled_volume_backups b ON b.id = x.scheduled_volume_backup_id WHERE x.uuid = $1`, [uuid]);
  return r.rows[0] ?? null;
}

/** failed() without the job's execution: the schedule's latest running one. */
export async function latestRunningVolumeBackupExecution(tx: SqlExecutor, backupId: Id): Promise<VolumeBackupExecutionRunRow | null> {
  const r = await tx.execute<VolumeBackupExecutionRunRow>(
    `SELECT ${RUN_COLUMNS} FROM deploy.scheduled_volume_backup_executions x JOIN deploy.scheduled_volume_backups b ON b.id = x.scheduled_volume_backup_id
      WHERE x.scheduled_volume_backup_id = $1 AND x.status = 'running' ORDER BY x.id DESC LIMIT 1`,
    [backupId],
  );
  return r.rows[0] ?? null;
}

export interface VolumeBackupReplicaRow extends SqlRow {
  id: string;
  s3_storage_id: string | null;
  /** The storage still exists. */
  storage_exists: boolean;
  storage_name: string | null;
  s3_uploaded: boolean | null;
}

/** $this->execution->s3Replicas()->with('s3')->get() */
export async function volumeBackupReplicas(tx: SqlExecutor, executionId: Id): Promise<VolumeBackupReplicaRow[]> {
  const r = await tx.execute<VolumeBackupReplicaRow>(
    `SELECT r.id::text AS id, r.s3_storage_id::text AS s3_storage_id, (s.id IS NOT NULL) AS storage_exists, s.name AS storage_name, r.s3_uploaded
       FROM deploy.volume_backup_s3_replicas r LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id WHERE r.execution_id = $1 ORDER BY r.id`,
    [executionId],
  );
  return r.rows;
}

/** The replicas cleanupS3Upload() deletes: not deleted, and not (yet) uploaded. */
export async function unfinishedVolumeBackupReplicas(tx: SqlExecutor, executionId: Id): Promise<VolumeBackupReplicaRow[]> {
  const r = await tx.execute<VolumeBackupReplicaRow>(
    `SELECT r.id::text AS id, r.s3_storage_id::text AS s3_storage_id, (s.id IS NOT NULL) AS storage_exists, s.name AS storage_name, r.s3_uploaded
       FROM deploy.volume_backup_s3_replicas r LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id
      WHERE r.execution_id = $1 AND NOT r.s3_storage_deleted AND (r.s3_uploaded IS NULL OR NOT r.s3_uploaded) ORDER BY r.id`,
    [executionId],
  );
  return r.rows;
}

/** $replica->update([...]) */
export async function updateVolumeBackupReplica(tx: SqlExecutor, id: Id, changes: { s3_uploaded?: boolean; s3_storage_deleted?: boolean; message?: string | null }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  for (const [column, value] of Object.entries(changes)) {
    params.push(value);
    sets.push(`"${column}" = $${params.length}`);
  }
  if (sets.length) await tx.execute(`UPDATE deploy.volume_backup_s3_replicas SET ${sets.join(", ")}, updated_at = ${NOW} WHERE id = $1`, params);
}

/** $this->execution->s3Replicas()->update([...]) / ->whereNull('s3_uploaded')->update(['s3_uploaded' => false]) */
export async function updateVolumeBackupReplicasOf(tx: SqlExecutor, executionId: Id, changes: { s3_uploaded: boolean }, onlyNullUploaded = false): Promise<void> {
  await tx.execute(`UPDATE deploy.volume_backup_s3_replicas SET s3_uploaded = $2, updated_at = ${NOW} WHERE execution_id = $1${onlyNullUploaded ? " AND s3_uploaded IS NULL" : ""}`, [executionId, changes.s3_uploaded]);
}

/** refreshS3Summary() of a volume execution: uploaded when every replica is; deleted when every uploaded one is. */
export async function refreshVolumeBackupS3Summary(tx: SqlExecutor, executionId: Id): Promise<void> {
  await tx.execute(
    `UPDATE deploy.scheduled_volume_backup_executions x SET
       s3_uploaded = (SELECT bool_and(COALESCE(r.s3_uploaded, false)) FROM deploy.volume_backup_s3_replicas r WHERE r.execution_id = x.id),
       s3_storage_deleted = COALESCE((SELECT bool_and(r.s3_storage_deleted) FROM deploy.volume_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded), false),
       updated_at = ${NOW}
     WHERE x.id = $1 AND EXISTS (SELECT 1 FROM deploy.volume_backup_s3_replicas r WHERE r.execution_id = x.id)`,
    [executionId],
  );
}

/** The S3 cleanup state: ->fresh()->s3_cleanup_pending */
export async function volumeBackupExecutionCleanupPending(tx: SqlExecutor, executionId: Id): Promise<boolean> {
  const r = await tx.execute<{ p: boolean }>("SELECT s3_cleanup_pending AS p FROM deploy.scheduled_volume_backup_executions WHERE id = $1", [executionId]);
  return r.rows[0]?.p ?? false;
}

/** An execution as the retention reads it. */
export interface VolumeRetentionExecutionRow extends SqlRow {
  id: string;
  filename: string | null;
  size: string | null;
  created_at: string;
}

const RETENTION_COLUMNS = `x.id::text AS id, x.filename, x.size::text AS size, to_char(x.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`;

/** removeExpiredBackups()'s local executions: successful, with a local archive, newest first (executions()->latest()). */
export async function localVolumeBackupExecutions(tx: SqlExecutor, backupId: Id): Promise<VolumeRetentionExecutionRow[]> {
  const r = await tx.execute<VolumeRetentionExecutionRow>(
    `SELECT ${RETENTION_COLUMNS} FROM deploy.scheduled_volume_backup_executions x
      WHERE x.scheduled_volume_backup_id = $1 AND x.status = 'success' AND NOT x.local_storage_deleted ORDER BY x.created_at DESC, x.id DESC`,
    [backupId],
  );
  return r.rows;
}

export async function markVolumeBackupExecutionsLocalDeleted(tx: SqlExecutor, ids: readonly Id[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(`UPDATE deploy.scheduled_volume_backup_executions SET local_storage_deleted = true, updated_at = ${NOW} WHERE id::text = ANY($1::text[])`, [ids.map(String)]);
}

/** A live S3 copy of a successful execution: its replica and storage (removeExpiredBackups()'s S3 executions). */
export interface VolumeLiveReplicaRow extends VolumeRetentionExecutionRow {
  replica_id: string;
  s3_storage_id: string;
  storage_exists: boolean;
}

export async function liveVolumeBackupReplicas(tx: SqlExecutor, backupId: Id): Promise<VolumeLiveReplicaRow[]> {
  const r = await tx.execute<VolumeLiveReplicaRow>(
    `SELECT ${RETENTION_COLUMNS}, r.id::text AS replica_id, r.s3_storage_id::text AS s3_storage_id, (s.id IS NOT NULL) AS storage_exists
       FROM deploy.scheduled_volume_backup_executions x
       JOIN deploy.volume_backup_s3_replicas r ON r.execution_id = x.id AND r.s3_uploaded AND NOT r.s3_storage_deleted
       LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id
      WHERE x.scheduled_volume_backup_id = $1 AND x.status = 'success'
      ORDER BY x.created_at DESC, x.id DESC, r.id`,
    [backupId],
  );
  return r.rows;
}

/** VolumeBackupS3Replica::whereKey($ids)->update(['s3_storage_deleted' => true]) and the executions' summaries. */
export async function markVolumeBackupReplicasDeleted(tx: SqlExecutor, replicaIds: readonly Id[]): Promise<void> {
  if (replicaIds.length === 0) return;
  const r = await tx.execute<{ execution_id: string }>(
    `UPDATE deploy.volume_backup_s3_replicas SET s3_storage_deleted = true, updated_at = ${NOW} WHERE id::text = ANY($1::text[]) RETURNING execution_id::text AS execution_id`,
    [replicaIds.map(String)],
  );
  for (const executionId of new Set(r.rows.map((x) => x.execution_id))) await refreshVolumeBackupS3Summary(tx, executionId);
}

/** removeExpiredBackups()'s last delete: no local archive, no recovery pending, no live S3 copy (withoutLiveS3Copies()). */
export async function deleteVolumeBackupExecutionsWithoutCopies(tx: SqlExecutor, backupId: Id): Promise<number> {
  const where = `x.scheduled_volume_backup_id = $1 AND x.local_storage_deleted AND NOT x.stop_recovery_pending AND NOT x.s3_cleanup_pending
    AND NOT EXISTS (SELECT 1 FROM deploy.volume_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded AND NOT r.s3_storage_deleted)`;
  await tx.execute(`DELETE FROM deploy.volume_backup_s3_replicas WHERE execution_id IN (SELECT x.id FROM deploy.scheduled_volume_backup_executions x WHERE ${where})`, [backupId]);
  const r = await tx.execute(`DELETE FROM deploy.scheduled_volume_backup_executions x WHERE ${where} RETURNING id`, [backupId]);
  return r.rows.length;
}

/** The local archives of a schedule's executions (DeleteScheduledVolumeBackup's deleteLocalArchives). */
export async function localVolumeBackupFilenames(tx: SqlExecutor, backupId: Id): Promise<string[]> {
  const r = await tx.execute<{ filename: string }>(
    "SELECT filename FROM deploy.scheduled_volume_backup_executions WHERE scheduled_volume_backup_id = $1 AND NOT local_storage_deleted AND filename IS NOT NULL AND filename <> '' ORDER BY created_at DESC, id DESC",
    [backupId],
  );
  return r.rows.map((x) => x.filename);
}

/** A live copy of one execution (deleteS3Copies()): its replica, file and storage (null when the storage is gone). */
export interface VolumeExecutionCopyRow extends SqlRow {
  replica_id: string;
  execution_id: string;
  filename: string | null;
  s3_storage_id: string | null;
  storage_exists: boolean;
}

/** deleteS3Copies() of the executions given (all of the schedule's when none): their uploaded, undeleted replicas. */
export async function liveVolumeBackupCopies(tx: SqlExecutor, backupId: Id, executionId: Id | null = null): Promise<VolumeExecutionCopyRow[]> {
  const r = await tx.execute<VolumeExecutionCopyRow>(
    `SELECT r.id::text AS replica_id, x.id::text AS execution_id, x.filename, r.s3_storage_id::text AS s3_storage_id, (s.id IS NOT NULL) AS storage_exists
       FROM deploy.volume_backup_s3_replicas r
       JOIN deploy.scheduled_volume_backup_executions x ON x.id = r.execution_id
       LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id
      WHERE x.scheduled_volume_backup_id = $1 AND ($2::bigint IS NULL OR x.id = $2::bigint) AND r.s3_uploaded AND NOT r.s3_storage_deleted
      ORDER BY x.created_at DESC, x.id DESC, r.id`,
    [backupId, executionId],
  );
  return r.rows;
}

/** s3Download(): the execution's live copies on usable storages of the org, the primary storage first. */
export async function downloadableVolumeBackupReplicas(tx: SqlExecutor, executionId: Id, primaryStorageId: Id | null): Promise<BackupStorageRow[]> {
  const r = await tx.execute<BackupStorageRow>(
    `SELECT ${STORAGE_COLUMNS}
       FROM deploy.volume_backup_s3_replicas r
       JOIN deploy.scheduled_volume_backup_executions x ON x.id = r.execution_id
       JOIN deploy.s3_storages s ON s.id = r.s3_storage_id AND s.org_id = x.org_id AND s.is_usable
      WHERE r.execution_id = $1 AND r.s3_uploaded AND NOT r.s3_storage_deleted
      ORDER BY (s.id IS NOT DISTINCT FROM $2::bigint) DESC, r.id`,
    [executionId, primaryStorageId],
  );
  return r.rows;
}

// ── the cron (as the platform operator) ─────────────────────────────────────

export interface ScheduledVolumeBackupToRunRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  frequency: string;
  server_timezone: string | null;
  server_functional: boolean;
  /** An execution waits for its stopped containers to be started again (stopped_container_recovery_pending). */
  recovery_pending: boolean;
}

/** processScheduledVolumeBackups(): the enabled schedules whose target and server exist. */
export async function listScheduledVolumeBackupsToRun(tx: SqlExecutor): Promise<ScheduledVolumeBackupToRunRow[]> {
  const r = await tx.execute<ScheduledVolumeBackupToRunRow>(
    `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.frequency, ss.server_timezone,
            (ss.is_reachable AND ss.is_usable AND NOT ss.force_disabled AND sv.ip <> '' AND sv.ip <> '${PLACEHOLDER_IP}') AS server_functional,
            EXISTS (SELECT 1 FROM deploy.scheduled_volume_backup_executions x WHERE x.scheduled_volume_backup_id = b.id AND x.stop_recovery_pending) AS recovery_pending
       ${SCHEDULE_TARGET}
       JOIN deploy.servers sv ON sv.id = r.server_id AND sv.deleted_at IS NULL
       JOIN deploy.server_settings ss ON ss.server_id = sv.id
      WHERE b.enabled
      ORDER BY b.id`,
  );
  return r.rows;
}

export interface OrphanedVolumeBackupScheduleRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  timeout: number | null;
}

/**
 * DP-234: processScheduledVolumeBackup()'s `! $backup->backupable` — the enabled schedules whose volume or directory is
 * gone (none with a stopped-container recovery pending: those are skipped first), oldest first, across orgs (the
 * caller is the platform's cron).
 */
export async function listOrphanedVolumeBackupSchedules(tx: SqlExecutor): Promise<OrphanedVolumeBackupScheduleRow[]> {
  const r = await tx.execute<OrphanedVolumeBackupScheduleRow>(
    `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.timeout
       FROM deploy.scheduled_volume_backups b
       LEFT JOIN deploy.local_persistent_volumes v ON b.backupable_type = E'${PERSISTENT}' AND v.id = b.backupable_id
       LEFT JOIN deploy.local_file_volumes f ON b.backupable_type = E'${FILE}' AND f.id = b.backupable_id
      WHERE b.enabled AND v.id IS NULL AND f.id IS NULL
        AND NOT EXISTS (SELECT 1 FROM deploy.scheduled_volume_backup_executions x WHERE x.scheduled_volume_backup_id = b.id AND x.stop_recovery_pending)
      ORDER BY b.id`,
  );
  return r.rows;
}

export interface PendingVolumeBackupRecoveryRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  stop_recovery_pending: boolean;
  /** server()?->isFunctional(): null without a server. */
  server_functional: boolean | null;
}

/** recoverStoppedVolumeBackupContainers(): the executions with a recovery pending that needs no attention. */
export async function listPendingVolumeBackupRecoveries(tx: SqlExecutor, limit = 500): Promise<PendingVolumeBackupRecoveryRow[]> {
  const r = await tx.execute<PendingVolumeBackupRecoveryRow>(
    `SELECT x.id::text AS id, x.uuid, x.org_id::text AS org_id, x.stop_recovery_pending,
            (SELECT (ss.is_reachable AND ss.is_usable AND NOT ss.force_disabled AND sv.ip <> '' AND sv.ip <> '${PLACEHOLDER_IP}')
               FROM deploy.servers sv JOIN deploy.server_settings ss ON ss.server_id = sv.id WHERE sv.id = r.server_id AND sv.deleted_at IS NULL) AS server_functional
       FROM deploy.scheduled_volume_backup_executions x
       JOIN (SELECT b.id, r.server_id ${SCHEDULE_TARGET}) r ON r.id = x.scheduled_volume_backup_id
      WHERE (x.stop_recovery_pending OR x.s3_cleanup_pending) AND NOT x.recovery_needs_attention
      ORDER BY x.id
      LIMIT $1`,
    [limit],
  );
  return r.rows;
}

export interface MissingVolumeBackupRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  frequency: string;
  missing_backup_notification_days: number;
  /** latestExecution?->created_at, "Y-m-d H:i:s". */
  last_execution_at: string | null;
  /** $lastExecutionAt ?? $backup->created_at */
  last_activity_at: string;
  target_kind: "volume" | "directory" | null;
  target_name: string | null;
  resource_name: string | null;
  link_kind: string | null;
  link_uuid: string | null;
  environment_uuid: string | null;
  project_uuid: string | null;
}

/**
 * CheckMissingVolumeBackupsJob::handle() with notifyIfMissing()'s date check: the enabled schedules with days > 0 whose
 * last activity (the latest execution's created_at, else the schedule's) is not after `now` minus the days. As the
 * platform operator; `now` is "Y-m-d H:i:s" in UTC.
 */
export async function listMissingVolumeBackups(tx: SqlExecutor, now: string): Promise<MissingVolumeBackupRow[]> {
  const r = await tx.execute<MissingVolumeBackupRow>(
    `SELECT * FROM (
       SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.frequency, b.missing_backup_notification_days,
              to_char(le.created_at, 'YYYY-MM-DD HH24:MI:SS') AS last_execution_at,
              to_char(COALESCE(le.created_at, b.created_at), 'YYYY-MM-DD HH24:MI:SS') AS last_activity_at,
              CASE WHEN v.id IS NOT NULL THEN 'volume' WHEN f.id IS NOT NULL THEN 'directory' END AS target_kind,
              COALESCE(v.name, f.fs_path) AS target_name, r.name AS resource_name, r.link_kind, r.link_uuid, e.uuid AS environment_uuid, p.uuid AS project_uuid,
              COALESCE(le.created_at, b.created_at) AS activity
         ${SCHEDULE_TARGET}
         LEFT JOIN deploy.environments e ON e.id = r.environment_id
         LEFT JOIN deploy.projects p ON p.id = e.project_id
         LEFT JOIN LATERAL (SELECT x.created_at FROM deploy.scheduled_volume_backup_executions x WHERE x.scheduled_volume_backup_id = b.id ORDER BY x.created_at DESC NULLS LAST, x.id DESC LIMIT 1) le ON true
        WHERE b.enabled AND b.missing_backup_notification_days > 0
     ) m
     WHERE m.activity IS NOT NULL AND m.activity <= $1::timestamp - make_interval(days => m.missing_backup_notification_days)
     ORDER BY m.id::bigint`,
    [now],
  );
  return r.rows.map(({ activity: _activity, ...row }) => row as MissingVolumeBackupRow);
}
