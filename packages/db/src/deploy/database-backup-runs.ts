// Derived from coollabsio/coolify@91b7e3e:app/Jobs/DatabaseBackupJob.php (the executions it writes, its S3 replicas,
// markStaleExecutionsAsFailed), app/Jobs/ScheduledJobManager.php (scheduledBackupQuery, getBackupSkipReason),
// bootstrap/helpers/databases.php (removeOldBackups, deleteOldBackupsLocally, deleteOldBackupsFromS3),
// app/Models/ScheduledDatabaseBackup.php (activeDatabaseNames' fallback, server()), app/Traits/HasS3Destinations.php
// (selectedS3Storages) and app/Traits/HasS3Replicas.php (refreshS3Summary, scopeWithoutLiveS3Copies) (Apache-2.0),
// modified.
//
// DP-145: what a run of a database backup reads and writes — the executions (scheduled_database_backup_executions)
// and their S3 replicas — and what the cron reads to find the schedules that are due. Every function but
// listScheduledBackupsToRun() takes the transaction of withOrg(); that one is read as the platform operator.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DATABASE_TABLES, type DatabaseEngine } from "./databases.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";
const STANDALONE = "App\\\\Models\\\\StandaloneDocker";
const PLACEHOLDER_IP = "1.2.3.4";

/** The engines whose databases can be backed up (isBackupSolutionAvailable()). */
export const BACKUP_ENGINES: readonly DatabaseEngine[] = ["postgresql", "mysql", "mariadb", "mongodb", "clickhouse", "sqlite"];

type Id = string | number;

/** A schedule the cron may run: what the due check needs, nothing secret. */
export interface ScheduledBackupToRunRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  frequency: string;
  /** server_settings.server_timezone of the database's server. */
  server_timezone: string | null;
  /** Server::isFunctional() of the database's server. */
  server_functional: boolean;
}

/**
 * ScheduledJobManager::scheduledBackupQuery() with getBackupSkipReason(): the enabled schedules of standalone databases
 * that are not deleted, on a server that is not deleted and is functional. Read as the platform operator (asPlatformAdmin).
 */
export async function listScheduledBackupsToRun(tx: SqlExecutor): Promise<ScheduledBackupToRunRow[]> {
  const parts = BACKUP_ENGINES.map(
    (engine) => `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.frequency, ss.server_timezone,
       (ss.is_reachable AND ss.is_usable AND NOT ss.force_disabled AND s.ip <> '' AND s.ip <> '${PLACEHOLDER_IP}') AS server_functional
       FROM deploy.scheduled_database_backups b
       JOIN deploy.${DATABASE_TABLES[engine].table} d ON d.id = b.database_id AND d.deleted_at IS NULL
       JOIN deploy.standalone_dockers sd ON sd.id = d.destination_id AND d.destination_type = E'${STANDALONE}'
       JOIN deploy.servers s ON s.id = sd.server_id AND s.deleted_at IS NULL
       JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE b.enabled AND b.database_type = E'${DATABASE_TABLES[engine].morphClass.replace(/\\/g, "\\\\")}'`,
  );
  const r = await tx.execute<ScheduledBackupToRunRow>(`${parts.join("\n UNION ALL\n")}\n ORDER BY id`);
  return r.rows;
}

/** A schedule as a run reads it, with the database it belongs to. */
export interface BackupForRunRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  enabled: boolean;
  frequency: string;
  save_s3: boolean;
  disable_local_backup: boolean;
  dump_all: boolean;
  databases_to_backup: string | null;
  timeout: number;
  s3_storage_id: string | null;
  database_type: string;
  database_id: string;
  database_backup_retention_amount_locally: number;
  database_backup_retention_days_locally: number;
  database_backup_retention_max_storage_locally: string | number;
  database_backup_retention_amount_s3: number;
  database_backup_retention_days_s3: number;
  database_backup_retention_max_storage_s3: string | number;
  /** The database's engine and uuid; null when it is gone. */
  engine: DatabaseEngine | null;
  database_uuid: string | null;
}

/** A schedule by its uuid, with its database's engine and uuid. */
export async function findBackupForRun(tx: SqlExecutor, uuid: string): Promise<BackupForRunRow | null> {
  const r = await tx.execute<BackupForRunRow>(
    `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.enabled, b.frequency, b.save_s3, b.disable_local_backup, b.dump_all,
            b.databases_to_backup, b.timeout, b.s3_storage_id::text AS s3_storage_id, b.database_type, b.database_id::text AS database_id,
            b.database_backup_retention_amount_locally, b.database_backup_retention_days_locally, b.database_backup_retention_max_storage_locally,
            b.database_backup_retention_amount_s3, b.database_backup_retention_days_s3, b.database_backup_retention_max_storage_s3
       FROM deploy.scheduled_database_backups b WHERE b.uuid = $1`,
    [uuid],
  );
  const row = r.rows[0];
  if (!row) return null;
  const engine = (Object.keys(DATABASE_TABLES) as DatabaseEngine[]).find((e) => DATABASE_TABLES[e].morphClass === row.database_type) ?? null;
  let databaseUuid: string | null = null;
  if (engine) {
    const d = await tx.execute<{ uuid: string }>(`SELECT uuid FROM deploy.${DATABASE_TABLES[engine].table} WHERE id = $1 AND deleted_at IS NULL`, [row.database_id]);
    databaseUuid = d.rows[0]?.uuid ?? null;
  }
  return { ...row, engine: databaseUuid ? engine : null, database_uuid: databaseUuid };
}

/** The database as a backup's notifications and folder name read it. */
export interface BackupDatabaseSummaryRow extends SqlRow {
  name: string;
  uuid: string;
  environment_uuid: string;
  environment_name: string;
  project_uuid: string;
  project_name: string;
}

export async function backupDatabaseSummary(tx: SqlExecutor, engine: DatabaseEngine, id: Id): Promise<BackupDatabaseSummaryRow | null> {
  const r = await tx.execute<BackupDatabaseSummaryRow>(
    `SELECT d.name, d.uuid, e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name
       FROM deploy.${DATABASE_TABLES[engine].table} d JOIN deploy.environments e ON e.id = d.environment_id JOIN deploy.projects p ON p.id = e.project_id
      WHERE d.id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** $server->settings->backup_compression_cpu_percentage */
export async function serverBackupCompressionPercentage(tx: SqlExecutor, serverId: Id): Promise<number | null> {
  const r = await tx.execute<{ p: number | null }>("SELECT backup_compression_cpu_percentage AS p FROM deploy.server_settings WHERE server_id = $1", [serverId]);
  return r.rows[0]?.p ?? null;
}

/** markStaleExecutionsAsFailed(): running executions older than twice the timeout. */
export async function markStaleBackupExecutionsFailed(tx: SqlExecutor, backupId: Id, timeoutSeconds: number): Promise<number> {
  const r = await tx.execute(
    `UPDATE deploy.scheduled_database_backup_executions
        SET status = 'failed', message = 'Marked as failed - backup execution exceeded maximum allowed time', finished_at = ${NOW}, updated_at = ${NOW}
      WHERE scheduled_database_backup_id = $1 AND status = 'running' AND created_at < ${NOW} - make_interval(secs => $2::int)
      RETURNING id`,
    [backupId, timeoutSeconds],
  );
  return r.rows.length;
}

export interface NewBackupExecution {
  orgId: string;
  backupId: Id;
  uuid: string;
  databaseName: string | null;
  filename: string | null;
  /** recordSkippedBackup(): a run that took no backup is made failed with its message. */
  status?: "running" | "failed";
  message?: string | null;
  /** The application's clock (Eloquent's timestamps), UTC "Y-m-d H:i:s"; the database's when omitted. */
  createdAt?: string;
}

/** ScheduledDatabaseBackupExecution::create(); its created hook sets the schedule's last_execution_at. */
export async function insertBackupExecution(tx: SqlExecutor, x: NewBackupExecution): Promise<{ id: string; uuid: string }> {
  const at = x.createdAt === undefined ? NOW : "$8::timestamp";
  const r = await tx.execute<{ id: string; uuid: string }>(
    `INSERT INTO deploy.scheduled_database_backup_executions (uuid, status, message, filename, database_name, scheduled_database_backup_id, local_storage_deleted, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, false, $7, ${at}, ${at}) RETURNING id::text AS id, uuid`,
    [x.uuid, x.status ?? "running", x.message ?? null, x.filename, x.databaseName, x.backupId, x.orgId, ...(x.createdAt === undefined ? [] : [x.createdAt])],
  );
  await tx.execute(`UPDATE deploy.scheduled_database_backups SET last_execution_at = ${x.createdAt === undefined ? NOW : "$2::timestamp"} WHERE id = $1`, [x.backupId, ...(x.createdAt === undefined ? [] : [x.createdAt])]);
  return r.rows[0]!;
}

export interface BackupExecutionChanges {
  status?: "success" | "failed";
  message?: string | null;
  size?: number;
  filename?: string | null;
  s3_uploaded?: boolean | null;
  local_storage_deleted?: boolean;
  finished?: boolean;
}

/** $backup_log->update([...]) */
export async function updateBackupExecution(tx: SqlExecutor, id: Id, c: BackupExecutionChanges): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (c.status !== undefined) set("status", c.status);
  if (c.message !== undefined) set("message", c.message);
  if (c.size !== undefined) set("size", String(c.size));
  if (c.filename !== undefined) set("filename", c.filename);
  if (c.s3_uploaded !== undefined) set("s3_uploaded", c.s3_uploaded);
  if (c.local_storage_deleted !== undefined) set("local_storage_deleted", c.local_storage_deleted);
  if (c.finished) sets.push(`finished_at = ${NOW}`);
  sets.push(`updated_at = ${NOW}`);
  await tx.execute(`UPDATE deploy.scheduled_database_backup_executions SET ${sets.join(", ")} WHERE id = $1`, params);
}

/** A destination of a schedule, its key and secret as stored (encrypted). */
export interface BackupStorageRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  type: string;
  region: string;
  bucket: string | null;
  endpoint: string | null;
  use_path_style_endpoint: boolean;
  skip_tls_verification: boolean;
  /** DP-313: an SFTP storage's pinned host key. */
  sftp_host_key: string | null;
  /** DP-325: the private key an SFTP storage logs in with (null: the password). */
  private_key_id: string | null;
  key: string;
  secret: string;
}

const STORAGE_COLUMNS = "s.id::text AS id, s.uuid, s.name, s.type, s.region, s.bucket, s.endpoint, s.use_path_style_endpoint, s.skip_tls_verification, s.sftp_host_key, s.private_key_id::text AS private_key_id, s.key, s.secret";

/** selectedS3Storages(): the pivot's storages by name with the primary first, else the legacy s3_storage_id. */
export async function selectedBackupStorages(tx: SqlExecutor, backupId: Id): Promise<BackupStorageRow[]> {
  const pivot = await tx.execute<BackupStorageRow & { is_primary: boolean }>(
    `SELECT ${STORAGE_COLUMNS}, (s.id = b.s3_storage_id) AS is_primary
       FROM deploy.scheduled_database_backup_s3_storage p
       JOIN deploy.s3_storages s ON s.id = p.s3_storage_id
       JOIN deploy.scheduled_database_backups b ON b.id = p.scheduled_database_backup_id
      WHERE p.scheduled_database_backup_id = $1
      ORDER BY s.name, s.id`,
    [backupId],
  );
  if (pivot.rows.length > 0) return [...pivot.rows.filter((s) => s.is_primary), ...pivot.rows.filter((s) => !s.is_primary)].map(({ is_primary: _primary, ...s }) => s as BackupStorageRow);
  const legacy = await tx.execute<BackupStorageRow>(`SELECT ${STORAGE_COLUMNS} FROM deploy.scheduled_database_backups b JOIN deploy.s3_storages s ON s.id = b.s3_storage_id WHERE b.id = $1`, [backupId]);
  return legacy.rows;
}

/** uploadToS3Destinations() without a destination: S3 is switched off for the schedule. */
export async function disableBackupS3(tx: SqlExecutor, backupId: Id): Promise<void> {
  await tx.execute(`UPDATE deploy.scheduled_database_backups SET save_s3 = false, s3_storage_id = NULL, updated_at = ${NOW} WHERE id = $1`, [backupId]);
}

/** $backup_log->s3Replicas()->create([...]) */
export async function insertBackupS3Replica(tx: SqlExecutor, r: { orgId: string; executionId: Id; storageId: Id; uploaded: boolean; message: string | null }): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.database_backup_s3_replicas (execution_id, s3_storage_id, s3_uploaded, s3_storage_deleted, message, org_id, created_at, updated_at)
     VALUES ($1, $2, $3, false, $4, $5, ${NOW}, ${NOW})`,
    [r.executionId, r.storageId, r.uploaded, r.message, r.orgId],
  );
}

/** refreshS3Summary(): uploaded when every replica is; deleted when every uploaded one is. Nothing without replicas. */
export async function refreshBackupExecutionS3Summary(tx: SqlExecutor, executionId: Id): Promise<void> {
  await tx.execute(
    `UPDATE deploy.scheduled_database_backup_executions x SET
       s3_uploaded = (SELECT bool_and(COALESCE(r.s3_uploaded, false)) FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id),
       s3_storage_deleted = COALESCE((SELECT bool_and(r.s3_storage_deleted) FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded), false),
       updated_at = ${NOW}
     WHERE x.id = $1 AND EXISTS (SELECT 1 FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id)`,
    [executionId],
  );
}

/** An execution as the retention reads it. */
export interface RetentionExecutionRow extends SqlRow {
  id: string;
  database_name: string | null;
  filename: string | null;
  size: string | null;
  /** created_at in UTC, as an ISO string. */
  created_at: string;
}

const RETENTION_COLUMNS = `x.id::text AS id, x.database_name, x.filename, x.size, to_char(x.created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`;

/**
 * deleteOldBackupsLocally()'s query: the successful executions whose local file is not deleted, newest first; with
 * local backups disabled, only those with a live S3 copy.
 */
export async function localBackupExecutions(tx: SqlExecutor, backupId: Id, requireLiveS3Copy: boolean): Promise<RetentionExecutionRow[]> {
  const r = await tx.execute<RetentionExecutionRow>(
    `SELECT ${RETENTION_COLUMNS} FROM deploy.scheduled_database_backup_executions x
      WHERE x.scheduled_database_backup_id = $1 AND x.status = 'success' AND NOT x.local_storage_deleted
        ${requireLiveS3Copy ? "AND EXISTS (SELECT 1 FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded AND NOT r.s3_storage_deleted)" : ""}
      ORDER BY x.created_at DESC, x.id DESC`,
    [backupId],
  );
  return r.rows;
}

/** removeOldBackups(): the executions whose local file was deleted. */
export async function markBackupExecutionsLocalDeleted(tx: SqlExecutor, ids: Id[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(`UPDATE deploy.scheduled_database_backup_executions SET local_storage_deleted = true, updated_at = ${NOW} WHERE id::text = ANY($1::text[])`, [ids.map(String)]);
}

/** A live S3 copy of a successful execution of the schedule; storage_exists false when its storage is gone. */
export interface LiveBackupReplicaRow extends SqlRow {
  id: string;
  execution_id: string;
  s3_storage_id: string | null;
  storage_exists: boolean;
}

/** deleteOldBackupsFromS3()'s $liveReplicas. */
export async function liveBackupReplicas(tx: SqlExecutor, backupId: Id): Promise<LiveBackupReplicaRow[]> {
  const r = await tx.execute<LiveBackupReplicaRow>(
    `SELECT r.id::text AS id, r.execution_id::text AS execution_id, r.s3_storage_id::text AS s3_storage_id, (s.id IS NOT NULL) AS storage_exists
       FROM deploy.database_backup_s3_replicas r
       JOIN deploy.scheduled_database_backup_executions x ON x.id = r.execution_id
       LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id
      WHERE x.scheduled_database_backup_id = $1 AND x.status = 'success' AND r.s3_uploaded AND NOT r.s3_storage_deleted
      ORDER BY r.id`,
    [backupId],
  );
  return r.rows;
}

/** The executions with these ids, newest first (deleteOldBackupsFromS3()'s $successfulBackups of one storage). */
export async function backupExecutionsByIds(tx: SqlExecutor, backupId: Id, ids: Id[]): Promise<RetentionExecutionRow[]> {
  const r = await tx.execute<RetentionExecutionRow>(
    `SELECT ${RETENTION_COLUMNS} FROM deploy.scheduled_database_backup_executions x
      WHERE x.scheduled_database_backup_id = $1 AND x.id::text = ANY($2::text[]) ORDER BY x.created_at DESC, x.id DESC`,
    [backupId, ids.map(String)],
  );
  return r.rows;
}

/** A storage with its stored key and secret, by id. */
export async function backupStorageById(tx: SqlExecutor, id: Id): Promise<BackupStorageRow | null> {
  const r = await tx.execute<BackupStorageRow>(`SELECT ${STORAGE_COLUMNS} FROM deploy.s3_storages s WHERE s.id = $1`, [id]);
  return r.rows[0] ?? null;
}

/** The replicas deleted on S3 (or whose storage is gone), with their executions' summaries refreshed. */
export async function markBackupReplicasDeleted(tx: SqlExecutor, replicaIds: Id[]): Promise<void> {
  if (replicaIds.length === 0) return;
  const r = await tx.execute<{ execution_id: string }>(
    `UPDATE deploy.database_backup_s3_replicas SET s3_storage_deleted = true, updated_at = ${NOW} WHERE id::text = ANY($1::text[]) RETURNING execution_id::text AS execution_id`,
    [replicaIds.map(String)],
  );
  for (const executionId of new Set(r.rows.map((x) => x.execution_id))) await refreshBackupExecutionS3Summary(tx, executionId);
}

/** removeOldBackups(): the executions with no local file and no live S3 copy left are deleted, with their replicas. */
export async function deleteBackupExecutionsWithoutCopies(tx: SqlExecutor, backupId: Id): Promise<number> {
  const where = `x.scheduled_database_backup_id = $1 AND x.local_storage_deleted
    AND NOT EXISTS (SELECT 1 FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded AND NOT r.s3_storage_deleted)`;
  await tx.execute(`DELETE FROM deploy.database_backup_s3_replicas WHERE execution_id IN (SELECT x.id FROM deploy.scheduled_database_backup_executions x WHERE ${where})`, [backupId]);
  const r = await tx.execute(`DELETE FROM deploy.scheduled_database_backup_executions x WHERE ${where} RETURNING id`, [backupId]);
  return r.rows.length;
}

/** activeDatabaseNames()'s fallback: the database name of an execution of the schedule. */
export async function anyBackupExecutionDatabaseName(tx: SqlExecutor, backupId: Id): Promise<string | null> {
  const r = await tx.execute<{ database_name: string }>(
    "SELECT database_name FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1 AND database_name IS NOT NULL ORDER BY id LIMIT 1",
    [backupId],
  );
  return r.rows[0]?.database_name ?? null;
}

/** The executions of one run (their uuids start with the run's prefix), as failed() reads them. */
export async function backupExecutionsOfRun(tx: SqlExecutor, backupId: Id, uuidPrefix: string): Promise<Array<{ id: string; status: string; database_name: string | null }>> {
  const r = await tx.execute<{ id: string; status: string; database_name: string | null }>(
    "SELECT id::text AS id, status, database_name FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1 AND starts_with(uuid, $2) ORDER BY id",
    [backupId, uuidPrefix],
  );
  return r.rows;
}

// ── DP-148: deleting an execution's files ───────────────────────────────────

/** An execution of a schedule, as a delete of its files reads it. */
export interface BackupExecutionFileRow extends SqlRow {
  id: string;
  uuid: string;
  filename: string | null;
  local_storage_deleted: boolean;
}

/** $backup->executions()->where('uuid', …)->first() */
export async function findBackupExecutionFile(tx: SqlExecutor, backupId: Id, uuid: string): Promise<BackupExecutionFileRow | null> {
  const r = await tx.execute<BackupExecutionFileRow>(
    "SELECT id::text AS id, uuid, filename, local_storage_deleted FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1 AND uuid = $2 ORDER BY id LIMIT 1",
    [backupId, uuid],
  );
  return r.rows[0] ?? null;
}

/** DeleteScheduledDatabaseBackup's $localFilenames: the filled filenames of the executions whose local file is not deleted. */
export async function localBackupFilenames(tx: SqlExecutor, backupId: Id): Promise<string[]> {
  const r = await tx.execute<{ filename: string }>(
    "SELECT filename FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1 AND NOT local_storage_deleted AND filename IS NOT NULL AND filename <> '' ORDER BY id",
    [backupId],
  );
  return r.rows.map((x) => x.filename);
}

/** A live S3 copy (uploaded, not deleted) of an execution, with the execution's filename; s3_storage_id null when its storage is gone. */
export interface LiveExecutionReplicaRow extends SqlRow {
  id: string;
  execution_id: string;
  filename: string | null;
  s3_storage_id: string | null;
}

/** HasS3Replicas::deleteS3Copies()'s replicas of these executions (s3Replicas()->with('s3')->where(uploaded, not deleted)). */
export async function liveExecutionReplicas(tx: SqlExecutor, executionIds: Id[]): Promise<LiveExecutionReplicaRow[]> {
  if (executionIds.length === 0) return [];
  const r = await tx.execute<LiveExecutionReplicaRow>(
    `SELECT r.id::text AS id, r.execution_id::text AS execution_id, x.filename, s.id::text AS s3_storage_id
       FROM deploy.database_backup_s3_replicas r
       JOIN deploy.scheduled_database_backup_executions x ON x.id = r.execution_id
       LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id
      WHERE r.execution_id::text = ANY($1::text[]) AND r.s3_uploaded AND NOT r.s3_storage_deleted
      ORDER BY r.execution_id, r.id`,
    [executionIds.map(String)],
  );
  return r.rows;
}

/** The executions of a schedule with a live S3 copy (DeleteScheduledDatabaseBackup's whereHas('s3Replicas', …)). */
export async function backupExecutionsWithLiveS3Copies(tx: SqlExecutor, backupId: Id): Promise<string[]> {
  const r = await tx.execute<{ id: string }>(
    `SELECT x.id::text AS id FROM deploy.scheduled_database_backup_executions x
      WHERE x.scheduled_database_backup_id = $1
        AND EXISTS (SELECT 1 FROM deploy.database_backup_s3_replicas r WHERE r.execution_id = x.id AND r.s3_uploaded AND NOT r.s3_storage_deleted)
      ORDER BY x.id`,
    [backupId],
  );
  return r.rows.map((x) => x.id);
}

// ── DP-195: downloading a backup ────────────────────────────────────────────

/**
 * HasS3Replicas::s3Download()'s replicas of an execution: uploaded, not deleted, on a usable storage of the execution's
 * org, by id with the schedule's primary storage first; each with its storage (key and secret still encrypted).
 */
export async function downloadableBackupReplicas(tx: SqlExecutor, executionId: Id, primaryStorageId: Id | null): Promise<BackupStorageRow[]> {
  const r = await tx.execute<BackupStorageRow>(
    `SELECT ${STORAGE_COLUMNS}
       FROM deploy.database_backup_s3_replicas r
       JOIN deploy.scheduled_database_backup_executions x ON x.id = r.execution_id
       JOIN deploy.s3_storages s ON s.id = r.s3_storage_id AND s.org_id = x.org_id AND s.is_usable
      WHERE r.execution_id = $1 AND r.s3_uploaded AND NOT r.s3_storage_deleted
      ORDER BY (s.id IS NOT DISTINCT FROM $2::bigint) DESC, r.id`,
    [executionId, primaryStorageId],
  );
  return r.rows;
}

// ── DP-197: a service's database ────────────────────────────────────────────

export const SERVICE_DATABASE_MORPH_CLASS = "App\\Models\\ServiceDatabase";
const SERVICE_DATABASE = "App\\\\Models\\\\ServiceDatabase";
const SWARM = "App\\\\Models\\\\SwarmDocker";

/** A service's database as a backup run reads it (ScheduledDatabaseBackup::database() of a ServiceDatabase, its service). */
export interface ServiceDatabaseBackupTargetRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  image: string | null;
  custom_type: string | null;
  status: string;
  service_uuid: string;
  service_name: string;
  /** $service->server: null when the service has none. */
  server_id: string | null;
  /** $service->destination->network */
  network: string | null;
  environment_uuid: string;
  environment_name: string;
  project_uuid: string;
  project_name: string;
}

/** The schedule's ServiceDatabase (not deleted) with its service, the service's server, network, environment and project. */
export async function findServiceDatabaseForBackupRun(tx: SqlExecutor, databaseId: Id): Promise<ServiceDatabaseBackupTargetRow | null> {
  const r = await tx.execute<ServiceDatabaseBackupTargetRow>(
    `SELECT d.id::text AS id, d.uuid, d.name, d.image, d.custom_type, d.status, s.uuid AS service_uuid, s.name AS service_name, s.server_id::text AS server_id,
            CASE WHEN s.destination_type = E'${SWARM}' THEN (SELECT w.network FROM deploy.swarm_dockers w WHERE w.id = s.destination_id)
                 ELSE (SELECT sd.network FROM deploy.standalone_dockers sd WHERE sd.id = s.destination_id) END AS network,
            e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name
       FROM deploy.service_databases d
       JOIN deploy.services s ON s.id = d.service_id AND s.deleted_at IS NULL
       JOIN deploy.environments e ON e.id = s.environment_id
       JOIN deploy.projects p ON p.id = e.project_id
      WHERE d.id = $1 AND d.deleted_at IS NULL`,
    [databaseId],
  );
  return r.rows[0] ?? null;
}

/** ScheduledJobManager's backups of services' databases: the enabled schedules of a database of a service, with its server. */
export async function listScheduledServiceDatabaseBackupsToRun(tx: SqlExecutor): Promise<ScheduledBackupToRunRow[]> {
  const r = await tx.execute<ScheduledBackupToRunRow>(
    `SELECT b.id::text AS id, b.uuid, b.org_id::text AS org_id, b.frequency, ss.server_timezone,
            (ss.is_reachable AND ss.is_usable AND NOT ss.force_disabled AND sv.ip <> '' AND sv.ip <> '${PLACEHOLDER_IP}') AS server_functional
       FROM deploy.scheduled_database_backups b
       JOIN deploy.service_databases d ON d.id = b.database_id AND d.deleted_at IS NULL
       JOIN deploy.services s ON s.id = d.service_id AND s.deleted_at IS NULL
       JOIN deploy.servers sv ON sv.id = s.server_id AND sv.deleted_at IS NULL
       JOIN deploy.server_settings ss ON ss.server_id = sv.id
      WHERE b.enabled AND b.database_type = E'${SERVICE_DATABASE}'
      ORDER BY b.id`,
  );
  return r.rows;
}
