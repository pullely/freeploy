// Derived from coollabsio/coolify@91b7e3e:app/Jobs/DatabaseBackupJob.php, bootstrap/helpers/databases.php
// (pipeToFileKeepingExitStatus, deleteBackupsLocally, deleteEmptyBackupFolder, removeOldBackups,
// backupExecutionsOutsideRetention, deleteOldBackupsLocally, deleteOldBackupsFromS3), bootstrap/helpers/shared.php
// (backup_dir), app/Support/{BackupCompression,ClickhouseBackupCommand,PostgresUser}.php, app/Models/S3Storage.php
// (minioClientEnvOptions, minioClientPartSizeOption, minioClientAliasOptions, usesCurlTransfer, retryMinioClientUpload),
// app/Models/ScheduledDatabaseBackup.php (activeDatabaseNames) and app/Models/StandaloneSqlite.php (DATA_DIRECTORY,
// DATABASES_PATTERN) (Apache-2.0), modified.
//
// DP-145: Coolify's DatabaseBackupJob for the standalone databases (PostgreSQL, MySQL, MariaDB, MongoDB, ClickHouse,
// SQLite), as an instance of the deployment Workflow (DEPLOYMENT_WORKFLOW, `backup` in its parameters). The cron
// (backup-schedule.ts) starts one for each schedule that is due; "Back up now" in the console and the API's
// `backup_now` start one at once. A run, step by step:
//
//   prepare        the schedule and its database; executions left running for twice the timeout are failed; a
//                  database that does not run takes no backup; the databases to back up and the run's deadline
//   backup <n>     one database: its execution row, the dump inside the database's container into
//                  /data/coolify/backups/databases/<team>/<database>-<uuid>/ on the server, its size, the upload to
//                  each S3 destination (the helper image with the MinIO client), the execution's status and message,
//                  and BackupSuccess, BackupSuccessWithS3Warning or BackupFailed to the team
//   retention      removeOldBackups(): the local files and the S3 copies outside the schedule's retention, and the
//                  executions that have neither left
//   recovered      ScheduledJobRecovered when a failure or an S3 warning had been sent before
//
// Each step reads what it needs again — passwords, the server's key, the storages' keys are decrypted inside the step
// and never in what it answers. Commands are Coolify's, byte for byte (goldens: fixtures/database-backups).
//
// DP-197: a service's database too (a ServiceDatabase whose databaseType() has a backup solution: PostgreSQL, MySQL,
// MariaDB, MongoDB). Its container is "<name>-<service uuid>" on the service's server; what the standalone database
// keeps in its row is read from the container's environment (`docker exec … env`): the PostgreSQL user, password and
// database, the MySQL/MariaDB account the container accepts (resolveServiceMysqlAccount()) and database, MongoDB's root
// login. The prepare step reads it to know the databases (and which account answered); each database's step reads the
// environment again for the passwords, which no step answers.
import {
  anyBackupExecutionDatabaseName,
  backupDatabaseSummary,
  backupExecutionsByIds,
  backupExecutionsOfRun,
  backupStorageById,
  deleteBackupExecutionsWithoutCopies,
  disableBackupS3,
  findBackupForRun,
  findServiceDatabaseForBackupRun,
  SERVICE_DATABASE_MORPH_CLASS,
  insertBackupExecution,
  databaseOperationHeldByOther,
  insertBackupS3Replica,
  liveBackupReplicas,
  localBackupExecutions,
  markBackupExecutionsLocalDeleted,
  markBackupReplicasDeleted,
  markStaleBackupExecutionsFailed,
  refreshBackupExecutionS3Summary,
  selectedBackupStorages,
  serverBackupCompressionPercentage,
  updateBackupExecution,
  claimNotificationThrottle,
  releaseNotificationThrottle,
  withOrg,
  type BackupDatabaseSummaryRow,
  type BackupForRunRow,
  type BackupStorageRow,
  type RetentionExecutionRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { DatabaseEngine } from "@saas/db/deploy";
import { instantRemoteProcess, RemoteProcessError, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { escapeshellarg } from "../deployments/php.js";
import { withStdin } from "../deployments/session-executor.js";
import { DEFAULT_ENGINE_CONFIG } from "../deployments/engine.js";
import { loadServerConnection } from "../deployments/sql.js";
import { dockerReadOnlyFileMountOption, dockerRemoveCommand } from "../helpers/docker.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import { newPublicId } from "../helpers/names.js";
import { RESERVATION_MESSAGES } from "./operation-reservation.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { slug } from "../labels/labels.js";
import { validateShellSafePath } from "../services/compose-helpers.js";
import { orgPublicId } from "../ids.js";
import { deleteS3Objects } from "../s3-storages/objects.js";
import { prepareCurlUpload, usesCurlTransfer as usesCurlTransferOf } from "../s3-storages/curl-transfer.js";
import { rcloneUpload, startRclone, type RcloneStorage, type RcloneStorageType } from "../s3-storages/rclone.js";
import { deleteRcloneFiles, sftpPrivateKeyPem } from "../s3-storages/rclone-storage.js";
import type { S3Http } from "../s3-storages/connection.js";
import { buildNotification, type NotificationInput } from "../notifications/payloads.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";
import { loadDatabaseOperationContext } from "./start-sql.js";
import type { DatabaseOperationContext } from "./start-engine.js";
import { internalDbUrl } from "./urls.js";

// ── constants ───────────────────────────────────────────────────────────────

/** backup_dir() */
export const BACKUP_DIR = "/data/coolify/backups";
/** StandaloneSqlite::DATA_DIRECTORY and DATABASES_PATTERN */
const SQLITE_DATA_DIRECTORY = "/var/lib/sqlite";
const SQLITE_DATABASES_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(,[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
/** S3Storage's MINIO_CLIENT_* constants. */
const MINIO_CLIENT_MIN_PART_SIZE_BYTES = 16 * 1024 * 1024;
const MINIO_CLIENT_MAX_UPLOAD_PARTS = 1000;
const MINIO_CLIENT_UPLOAD_RETRY_DELAYS_MS = [10_000, 30_000];
/** timeout(1)'s exit status, as the executor reports a batch that ran out of time. */
const TIMEOUT_EXIT_CODE = 124;
/** NotificationThrottle::FAILURE_REMINDER_INTERVAL_MINUTES */
const FAILURE_REMINDER_INTERVAL_MINUTES = 24 * 60;
const BACKUP_MORPH_CLASS = "App\\Models\\ScheduledDatabaseBackup";
const BACKUP_FAILED = "App\\Notifications\\Database\\BackupFailed";
const BACKUP_S3_WARNING = "App\\Notifications\\Database\\BackupSuccessWithS3Warning";

export const BACKUP_JOB_MESSAGES = {
  emptyFile: "Local backup file is empty or was not created",
  unsupported: "Unsupported database type",
  timeout: (seconds: number) => `The backup timeout of ${seconds} seconds has passed.`,
  stale: "Marked as failed - backup execution exceeded maximum allowed time",
  noStorage: (id: string | null) => `Backup storage configuration is missing or has been deleted (storage ID: ${id ?? "null"}). Uploads to a backup storage are disabled for this schedule.`,
  storageUploadFailed: "Warning: Storage upload failed: ",
  permanentlyFailed: (message: string) => `Job permanently failed after 1 attempts: ${message}`,
  queued: "Backup queued. It will be available in a few minutes.",
  /** DP-197: a service's database */
  invalidContainer: "Invalid database container name.",
  mongoCredentials: "MongoDB credentials not found. Ensure MONGO_INITDB_ROOT_USERNAME and MONGO_INITDB_ROOT_PASSWORD environment variables are available in the container.",
  undetermined: (envNames: string) => `No database to back up: the container does not set ${envNames}. Select "All databases" or enter the databases to back up in the backup settings.`,
} as const;

// ── commands (byte for byte Coolify's) ──────────────────────────────────────

/** The team's folder under backup_dir()/databases: str($team->name)->slug().'-'.$team->id. */
export function teamDirectory(teamName: string, teamId: string): string {
  return `${slug(teamName)}-${teamId}`;
}

/** $this->backup_dir of a standalone database. */
export function backupDirectory(teamFolder: string, databaseName: string, databaseUuid: string): string {
  return `${BACKUP_DIR}/databases/${teamFolder}/${slug(databaseName)}-${databaseUuid}`;
}

/** pipeToFileKeepingExitStatus() */
export function pipeToFileKeepingExitStatus(source: string, sink: string, escapedFile: string): string {
  return `status=$( { { ${source}; echo $? >&3; } | ${sink} > ${escapedFile}; } 3>&1 ) && [ "$status" -eq 0 ]`;
}

/** BackupCompression::cpuPercentage() */
export function compressionCpuPercentage(configured: number | string | null | undefined): number {
  const n = Number.parseInt(String(configured ?? ""), 10);
  return [25, 50, 75, 100].includes(n) ? n : 25;
}

/** BackupCompression::compressorCommand() */
export function compressorCommand(cpuPercentage: number): string {
  const p = compressionCpuPercentage(cpuPercentage);
  return `if command -v pigz >/dev/null 2>&1; then printf 'pigz -3 -p %s' "$(( ($(nproc) * ${p} + 99) / 100 ))"; else printf 'gzip -3'; fi`;
}

/** buildCompressedDumpCommand() */
export function compressedDumpCommand(dumpCommand: string, escapedBackupLocation: string, cpuPercentage: number | null, helperImage: string): string {
  const script = `compressor=$(${compressorCommand(compressionCpuPercentage(cpuPercentage))}); exec $compressor`;
  return pipeToFileKeepingExitStatus(dumpCommand, `docker run --rm -i ${escapeshellarg(helperImage)} sh -c ${escapeshellarg(script)}`, escapedBackupLocation);
}

/** PostgresUser::clientHost(): 127.0.0.1 for Supabase's images, else the socket. */
export function postgresClientHost(image: string | null): string | null {
  return /(^|\/)supabase\/postgres(:|@|$)/.test(image ?? "") ? "127.0.0.1" : null;
}

/** backupDirectoryCommands() for a root SSH user. */
const directoryCommands = (dir: string): string[] => [`mkdir -p ${escapeshellarg(dir)}`];

/** writeBackupFileAsRoot(): a line that writes the backup file runs as one `sh -c` script. */
export function writeBackupFileAsRoot(commands: string[], backupLocation: string): string[] {
  const redirect = `> ${escapeshellarg(backupLocation)}`;
  return commands.map((c) => (c.includes(redirect) ? `sh -c ${escapeshellarg(c)}` : c));
}

/** What a dump needs to know of its database. */
export interface DumpTarget {
  engine: DatabaseEngine;
  /** The container's name: the database's uuid. */
  container: string;
  image: string | null;
  dumpAll: boolean;
  backupDir: string;
  backupLocation: string;
  /** The engine's own columns, decrypted (root passwords, users, the MongoDB URL's parts). */
  values: Readonly<Record<string, string | null>>;
  /** internal_db_url of a MongoDB. */
  mongoUrl?: string;
  /** DP-197: a service's PostgreSQL password from the container's environment (PGPASSWORD). */
  postgresPassword?: string | null;
  /** DP-197: $this->mysql_account of a service's MySQL or MariaDB: [user, password]. */
  mysqlAccount?: readonly [string, string | null] | null;
  cpuPercentage: number | null;
  helperImage: string;
}

/** mysqlLoginArguments() */
function mysqlLoginArguments(user: string, password: string | null): string {
  const args = `-u ${user === "root" ? "root" : escapeshellarg(user)}`;
  return password !== null && password !== "" && password.trim() !== "" ? `${args} -p${escapeshellarg(password)}` : args;
}

/** mysqlDumpLoginArguments(): the service's account, else root; an application user skips the tablespaces. */
function mysqlDumpLoginArguments(account: readonly [string, string | null] | null, rootPassword: string | null): string {
  const [user, password] = account ?? ["root", rootPassword];
  const args = mysqlLoginArguments(user, password);
  return user === "root" ? args : `${args} --no-tablespaces`;
}

/**
 * The commands of one database's dump (backup_standalone_*() before runBackupCommands()), for the database name as
 * the loop has it ("all" for a dump of everything, MongoDB's "all" or "db:col1,col2").
 */
export function dumpCommands(t: DumpTarget, database: string): string[] {
  const commands = directoryCommands(t.backupDir);
  const container = escapeshellarg(t.container);
  const location = escapeshellarg(t.backupLocation);
  switch (t.engine) {
    case "postgresql": {
      let command = "docker exec";
      if (t.postgresPassword) command += ` -e PGPASSWORD=${escapeshellarg(t.postgresPassword)}`;
      const host = postgresClientHost(t.image);
      if (host !== null) command += ` -e PGHOST=${escapeshellarg(host)}`;
      const user = escapeshellarg(t.values.postgres_user ?? "");
      if (t.dumpAll) {
        command += ` ${container} pg_dumpall --username ${user}`;
        command = compressedDumpCommand(command, location, t.cpuPercentage, t.helperImage);
      } else {
        validateShellSafePath(database, "database name");
        command += ` ${container} pg_dump --format=custom --username ${user} ${escapeshellarg(database)} > ${location}`;
      }
      return [...commands, command];
    }
    case "mysql":
    case "mariadb": {
      const client = t.engine === "mysql" ? "mysqldump" : "mariadb-dump";
      const login = mysqlDumpLoginArguments(t.mysqlAccount ?? null, t.values[t.engine === "mysql" ? "mysql_root_password" : "mariadb_root_password"] ?? null);
      if (t.dumpAll) return [...commands, compressedDumpCommand(`docker exec ${container} ${client} ${login} --all-databases --single-transaction --quick --lock-tables=false`, location, t.cpuPercentage, t.helperImage)];
      validateShellSafePath(database, "database name");
      return [...commands, `docker exec ${container} ${client} ${login} ${escapeshellarg(database)} > ${location}`];
    }
    case "mongodb": {
      const url = escapeshellarg(t.mongoUrl ?? "");
      const mongo4 = (t.image ?? "").startsWith("mongo:4");
      if (database === "all") {
        return [...commands, mongo4 ? `docker exec ${container} mongodump --uri=${url} --gzip --archive > ${location}` : `docker exec ${container} mongodump --authenticationDatabase=admin --uri=${url} --gzip --archive > ${location}`];
      }
      const name = database.includes(":") ? database.slice(0, database.indexOf(":")) : database;
      const excluded = database.includes(":") ? database.slice(database.indexOf(":") + 1).split(",") : [];
      validateShellSafePath(name, "database name");
      const escapedName = escapeshellarg(name);
      if (excluded.length === 0) {
        return [...commands, mongo4 ? `docker exec ${container} mongodump --uri=${url} --gzip --archive > ${location}` : `docker exec ${container} mongodump --authenticationDatabase=admin --uri=${url} --db ${escapedName} --gzip --archive > ${location}`];
      }
      const collections = excluded.map((c) => escapeshellarg(validateShellSafePath(c.trim(), "collection name")));
      return [
        ...commands,
        mongo4
          ? `docker exec ${container} mongodump --uri=${url} --gzip --excludeCollection ${collections.join(" --excludeCollection ")} --archive > ${location}`
          : `docker exec ${container} mongodump --authenticationDatabase=admin --uri=${url} --db ${escapedName} --gzip --excludeCollection ${collections.join(" --excludeCollection ")} --archive > ${location}`,
      ];
    }
    case "clickhouse": {
      // ClickhouseBackupCommand::make()
      validateShellSafePath(database, "database name");
      const archive = t.backupLocation.slice(t.backupLocation.lastIndexOf("/") + 1);
      const dir = t.backupDir.replace(/\/+$/, "");
      const query = `BACKUP DATABASE \`${database}\` TO File('${archive}')`;
      return [
        ...commands,
        `mkdir -p ${escapeshellarg(dir)}`,
        `docker exec ${container} clickhouse-client --query ${escapeshellarg(query)}`,
        `docker cp ${escapeshellarg(`${t.container}:/var/lib/clickhouse/backups/${archive}`)} ${escapeshellarg(`${dir}/${archive}`)}`,
      ];
    }
    case "sqlite": {
      if (!SQLITE_DATABASES_PATTERN.test(database)) throw new Error(`Invalid database file name: ${database}`);
      const script = `f=$(mktemp) && sqlite3 -readonly ${escapeshellarg(`${SQLITE_DATA_DIRECTORY}/${database}`)} '.timeout 10000' "VACUUM INTO '$f'" && cat "$f"; s=$?; rm -f "$f"; exit $s`;
      return [...commands, compressedDumpCommand(`docker exec ${container} sh -c ${escapeshellarg(script)}`, location, t.cpuPercentage, t.helperImage)];
    }
    default:
      throw new Error(BACKUP_JOB_MESSAGES.unsupported);
  }
}

/** ClickhouseBackupCommand::cleanup() */
export function clickhouseCleanupCommand(container: string, archiveName: string): string {
  return `docker exec ${escapeshellarg(container)} rm -f ${escapeshellarg(`/var/lib/clickhouse/backups/${archiveName}`)}`;
}

/** The file of one database's backup: $this->backup_file, without the folder. */
export function backupFileName(engine: DatabaseEngine, database: string, dumpAll: boolean, timestamp: number, executionUuid: string): string {
  const part = database.replace(/[^A-Za-z0-9_.-]/g, "-");
  switch (engine) {
    case "postgresql":
      return dumpAll ? `/pg-dump-all-${timestamp}-${executionUuid}.gz` : `/pg-dump-${part}-${timestamp}-${executionUuid}.dmp`;
    case "mongodb":
      return `/mongo-dump-${part}-${timestamp}-${executionUuid}.tar.gz`;
    case "mysql":
      return dumpAll ? `/mysql-dump-all-${timestamp}-${executionUuid}.gz` : `/mysql-dump-${part}-${timestamp}-${executionUuid}.dmp`;
    case "mariadb":
      return dumpAll ? `/mariadb-dump-all-${timestamp}-${executionUuid}.gz` : `/mariadb-dump-${part}-${timestamp}-${executionUuid}.dmp`;
    case "clickhouse":
      return `/clickhouse-backup-${timestamp}-${executionUuid}.zip`;
    case "sqlite":
      return `/sqlite-backup-${database}-${timestamp}-${executionUuid}.gz`;
    default:
      throw new Error(BACKUP_JOB_MESSAGES.unsupported);
  }
}

/** calculate_size() */
export const sizeCommand = (backupLocation: string): string => `du -b ${escapeshellarg(backupLocation)} | cut -f1`;

/** deleteEmptyBackupFolder()'s check. */
export const emptyFolderCheckCommand = (folder: string): string => `[ -d ${escapeshellarg(folder)} ] && [ -z "$(ls -A ${escapeshellarg(folder)})" ] && echo 'empty' || echo 'not empty'`;

/** S3Storage::minioClientEnvOptions() */
export function minioClientEnvOptions(region: string, skipTlsVerification: boolean): string {
  return `-e ${escapeshellarg(`MC_REGION=${region}`)}${skipTlsVerification ? " -e MC_INSECURE=true" : ""}`;
}

/** S3Storage::minioClientPartSizeOption() */
export function minioClientPartSizeOption(fileSize: number): string {
  const mebibyte = 1024 * 1024;
  return `-e MC_UPLOAD_MULTIPART_SIZE=${Math.max(MINIO_CLIENT_MIN_PART_SIZE_BYTES, Math.ceil(fileSize / MINIO_CLIENT_MAX_UPLOAD_PARTS / mebibyte) * mebibyte)}`;
}

/** S3Storage::minioClientAliasOptions() */
export const minioClientAliasOptions = (usePathStyleEndpoint: boolean): string => ` --api S3v4${usePathStyleEndpoint ? "" : " --path off"}`;

/** S3Storage::usesCurlTransfer(): an S3 endpoint with a path. */
export function usesCurlTransfer(endpoint: string | null): boolean {
  return usesCurlTransferOf("s3", endpoint);
}

/** The helper container of an upload: its name. */
export const uploadContainer = (executionUuid: string): string => `backup-of-${executionUuid}`;

/** upload_to_s3()'s first batch: a leftover helper removed, the helper started with the backup file mounted. */
export function uploadContainerCommands(executionUuid: string, network: string, s3: Pick<BackupStorageRow, "region" | "skip_tls_verification">, backupLocation: string, helperImage: string): string[] {
  const name = uploadContainer(executionUuid);
  return [
    `docker rm -f ${name} >/dev/null 2>&1 || true`,
    `docker run -d --network ${escapeshellarg(network)} --name ${name} --rm ${minioClientEnvOptions(s3.region, s3.skip_tls_verification)} ${dockerReadOnlyFileMountOption(backupLocation, backupLocation)} ${helperImage}`,
  ];
}

/** setMinioClientAlias()'s remote command (the key and the secret go to its stdin). */
export const minioClientAliasCommand = (executionUuid: string, s3: Pick<BackupStorageRow, "endpoint" | "use_path_style_endpoint">): string =>
  `docker exec -i ${escapeshellarg(uploadContainer(executionUuid))} mc alias set${minioClientAliasOptions(s3.use_path_style_endpoint)} temporary ${escapeshellarg(s3.endpoint ?? "")} >/dev/null`;

/** upload_to_s3()'s `mc cp`. */
export const minioClientUploadCommand = (executionUuid: string, size: number, backupLocation: string, bucket: string | null, backupDir: string): string =>
  `docker exec ${minioClientPartSizeOption(size)} ${uploadContainer(executionUuid)} mc cp ${escapeshellarg(backupLocation)} ${escapeshellarg(`temporary/${bucket ?? ""}${backupDir}/`)}`;

/** exitCodeReason() */
export function exitCodeReason(exitCode: number, timeoutSeconds: number): string | null {
  switch (exitCode) {
    case 124:
      return (
        `The backup stopped with exit code 124: it did not finish within the backup timeout of ${timeoutSeconds} seconds. ` +
        "The timeout counts for the complete run: the dumps and S3 uploads of all databases. Increase the timeout in the backup settings."
      );
    case 137:
      return (
        "The backup stopped with exit code 137: the dump process or the database container was killed (SIGKILL). " +
        "This is usually the out-of-memory killer: the dump runs inside the database container and shares its memory limit. " +
        "Check the memory limit of the database and the kernel log (dmesg) on the server."
      );
    case 143:
      return "The backup stopped with exit code 143: the dump process or the database container was terminated (SIGTERM), for example because the database was stopped or restarted during the backup.";
    case 255:
      return "The backup stopped with exit code 255: the SSH connection to the server closed. Check the network connection and the SSH server log on the server.";
    default:
      return null;
  }
}

// ── which databases ─────────────────────────────────────────────────────────

/** The databases a run backs up: databases_to_backup, or the one the container creates, then databasesToBackup(). */
export function databasesToBackup(engine: DatabaseEngine, backup: Pick<BackupForRunRow, "dump_all" | "databases_to_backup">, values: Readonly<Record<string, string | null>>): string[] {
  const configured = backup.databases_to_backup;
  let list: string | string[];
  if (configured === null || configured.trim() === "") {
    if (engine === "postgresql") list = [values.postgres_db ?? ""];
    else if (engine === "mongodb") list = ["*"];
    else if (engine === "mysql") list = [values.mysql_database ?? ""];
    else if (engine === "mariadb") list = [values.mariadb_database ?? ""];
    else if (engine === "clickhouse") list = [values.clickhouse_db ?? ""];
    else if (engine === "sqlite") list = values.sqlite_databases ?? "";
    else return [];
  } else list = configured;
  // databasesToBackup()
  if (backup.dump_all && ["postgresql", "mysql", "mariadb"].includes(engine)) return ["all"];
  if (Array.isArray(list)) return list;
  if (engine === "mongodb") return list.split("|").map((s) => s.trim());
  return list.split(",").map((s) => s.trim());
}

/** ScheduledDatabaseBackup::activeDatabaseNames() of a standalone database. */
export function activeDatabaseNames(engine: DatabaseEngine, backup: Pick<BackupForRunRow, "dump_all" | "databases_to_backup">, sqliteDatabases: string | null, anyExecutionName: string | null): string[] {
  let databases = backup.databases_to_backup;
  const blank = (s: string | null) => s === null || s.trim() === "";
  if (engine === "mongodb") {
    return (blank(databases) ? ["*"] : databases!.split("|")).map((name) => (name.trim() === "*" ? "all" : (name.includes(":") ? name.slice(0, name.indexOf(":")) : name).trim())).filter((n) => n !== "" && n !== "0");
  }
  if (backup.dump_all && ["postgresql", "mysql", "mariadb"].includes(engine)) return ["all"];
  if (blank(databases) && engine === "sqlite") databases = sqliteDatabases;
  if (blank(databases)) return anyExecutionName !== null && anyExecutionName !== "" && anyExecutionName !== "0" ? [anyExecutionName] : [];
  return databases!
    .split(",")
    .map((n) => n.trim())
    .filter((n) => n !== "" && n !== "0");
}

// ── retention ───────────────────────────────────────────────────────────────

const toNumber = (v: unknown): number => (v === null || v === undefined || v === "" ? 0 : Number(v));

/**
 * backupExecutionsOutsideRetention(): the successful executions (newest first) that fall outside the amount, the days
 * and the storage limit. The amount and the days apply to each database the schedule still backs up; the storage
 * limit to all together, keeping the newest backup of each of those databases.
 */
export function executionsOutsideRetention(executions: readonly RetentionExecutionRow[], amount: number | null, days: number | null, maxStorageGb: number | string | null, active: readonly string[] | null): RetentionExecutionRow[] {
  if (executions.length === 0) return [];
  const isActive = (name: string | null) => active === null || active.includes(String(name ?? ""));
  const time = (x: RetentionExecutionRow) => new Date(x.created_at).getTime();
  const byDatabase = new Map<string, RetentionExecutionRow[]>();
  for (const x of executions) byDatabase.set(String(x.database_name ?? ""), [...(byDatabase.get(String(x.database_name ?? "")) ?? []), x]);
  const activeGroups = [...byDatabase.entries()].filter(([name]) => isActive(name)).map(([, group]) => group);
  const inactive = executions.filter((x) => !isActive(x.database_name));
  const out: RetentionExecutionRow[] = [];
  const amountN = toNumber(amount);
  const daysN = toNumber(days);
  for (const group of activeGroups) {
    if (amountN > 0) out.push(...group.slice(amountN));
    if (daysN > 0) {
      const oldest = time(group[0]!) - daysN * 86_400_000;
      out.push(...group.filter((x) => time(x) < oldest));
    }
  }
  if (amountN > 0) out.push(...executions.slice(amountN).filter((x) => !isActive(x.database_name)));
  if (daysN > 0) {
    const oldest = time(executions[0]!) - daysN * 86_400_000;
    out.push(...inactive.filter((x) => time(x) < oldest));
  }
  const maxGb = toNumber(maxStorageGb);
  if (maxGb > 0) {
    const maxBytes = maxGb * 1024 ** 3;
    const newest = new Set(activeGroups.map((g) => g[0]!.id));
    let total = 0;
    for (const x of executions.filter((e) => !newest.has(e.id))) {
      total += Math.trunc(toNumber(x.size));
      if (total > maxBytes) out.push(x);
    }
  }
  const seen = new Set<string>();
  return out.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

// ── the job ─────────────────────────────────────────────────────────────────

/** The parameters of a backup run (an instance of the deployment Workflow). */
export interface BackupJobParams {
  /** The org's uuid. */
  orgId: string;
  /** The schedule's uuid. */
  backup: string;
  /** "scheduled" (the cron), or "manual" (Back up now, the API's backup_now). */
  trigger: "scheduled" | "manual";
}

/** Whether a Workflow instance's parameters are a backup run's. */
export const isBackupJob = (params: object): params is BackupJobParams => "backup" in params && typeof (params as { backup?: unknown }).backup === "string";

/** The id of the Workflow instance of a backup run: per occurrence for the cron (so a cycle starts it once), per moment for a manual run. */
export function backupJobInstanceId(backupUuid: string, at: Date, trigger: BackupJobParams["trigger"]): string {
  return trigger === "scheduled" ? `database-backup-${backupUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}` : `database-backup-${backupUuid}-now-${at.getTime().toString(36)}`;
}

/** DatabaseBackupJob::dispatch($backup) now: an instance of the deployment Workflow. */
export async function dispatchBackupJob(env: { DEPLOYMENT_WORKFLOW?: { create(options: { id: string; params: BackupJobParams }): Promise<unknown> } }, params: BackupJobParams, at: Date = new Date()): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: backupJobInstanceId(params.backup, at, params.trigger), params });
}

export interface BackupSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
}

export interface BackupJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  ctx: PayloadContext;
  /** Team::notify() for the org (notifyOrg). */
  notify(orgId: string, notification: Notification): Promise<void>;
  /** getEnabledChannels($event) of the org. */
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  /** The S3 requests of the retention (DeleteObject). */
  s3Http?: S3Http;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  /** coolifyHelperImage():getHelperVersion() */
  helperImage?: string;
}

/** What prepare answers: nothing secret. */
interface Prepared {
  run: boolean;
  backupId?: string;
  databases?: string[];
  deadline?: number;
  uuidPrefix?: string;
  /** DP-197: which of a service's MySQL/MariaDB accounts answered (resolveServiceMysqlAccount()), not the account. */
  account?: number | null;
  /** DP-197: why a service's run stopped before its databases (handle() threw: failed() follows). */
  error?: string;
}

interface DatabaseResult {
  ok: boolean;
  problem: boolean;
}

/** What a backup run answers. */
export interface BackupJobResult {
  ran: boolean;
  results: DatabaseResult[];
}

async function inOrg<T>(deps: BackupJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const now = (deps: BackupJobDeps) => deps.now?.() ?? new Date();
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const exitCodeOf = (e: unknown): number => (e instanceof RemoteProcessError ? e.exitCode : e instanceof BackupTimeoutError ? TIMEOUT_EXIT_CODE : 0);

class BackupTimeoutError extends Error {}

/** Everything one step reads of the schedule, its database and its server; secrets decrypted, never answered. */
interface Loaded {
  backup: BackupForRunRow;
  engine: DatabaseEngine;
  target: BackupTarget;
  summary: BackupDatabaseSummaryRow & { service_uuid?: string };
  server: { uuid: string; conn: ExecutorConn } | null;
  cpuPercentage: number | null;
}

/** What a run backs up, a standalone database or a service's (DP-197). */
interface BackupTarget {
  kind: "standalone" | "service";
  status: string;
  /** The database's uuid (its operation reservation). */
  uuid: string;
  image: string | null;
  /** $this->container_name */
  container: string;
  /** $this->directory_name */
  directoryName: string;
  /** The destination's network (upload_to_s3()). */
  network: string;
  /** A standalone database's own columns, decrypted; none for a service's. */
  values: Readonly<Record<string, string | null>>;
  /** A standalone MongoDB's internal_db_url. */
  mongoUrl?: string;
  /** A service's database: databaseType(). */
  databaseType?: string;
}

/** ServiceDatabase::databaseType() */
export function serviceDatabaseType(image: string | null, customType: string | null): string {
  if (customType !== null && customType.trim() !== "") return `standalone-${customType}`;
  const name = (image ?? "").split(":")[0]!;
  const final = name.includes("supabase/postgres") ? "supabase/postgres" : name.includes("timescale") || name.includes("pgvector") || name.includes("postgres") || name.includes("postgis") ? "postgresql" : name;
  return `standalone-${final}`;
}

/** The engine whose dump a service's databaseType() takes (handle()'s str($databaseType)->contains() order); null without one. */
export function serviceBackupEngine(databaseType: string): DatabaseEngine | null {
  if (databaseType.includes("postgres")) return "postgresql";
  if (databaseType.includes("mysql")) return "mysql";
  if (databaseType.includes("mariadb")) return "mariadb";
  if (databaseType.includes("mongo")) return "mongodb";
  return null;
}

/** ValidationPatterns::CONTAINER_NAME_PATTERN */
const CONTAINER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

async function load(deps: BackupJobDeps, orgId: string, backupUuid: string): Promise<Loaded | null> {
  return inOrg(deps, orgId, async (tx) => {
    const backup = await findBackupForRun(tx, backupUuid);
    if (!backup) return null;
    if (backup.database_type === SERVICE_DATABASE_MORPH_CLASS) {
      // $this->database->service->server
      const d = await findServiceDatabaseForBackupRun(tx, backup.database_id);
      if (!d) return null;
      const databaseType = serviceDatabaseType(d.image, d.custom_type);
      const container = `${d.name}-${d.service_uuid}`;
      const connection = d.server_id === null ? null : await loadServerConnection(tx, orgId, deps.secret, d.server_id);
      const cpuPercentage = d.server_id === null ? null : await serverBackupCompressionPercentage(tx, d.server_id);
      return {
        backup,
        engine: serviceBackupEngine(databaseType) ?? ("unsupported" as DatabaseEngine),
        target: { kind: "service", status: d.status, uuid: d.uuid, image: d.image, container, directoryName: `${slug(d.service_name)}-${container}`, network: d.network ?? "coolify", values: {}, databaseType },
        summary: { name: d.name, uuid: d.uuid, environment_uuid: d.environment_uuid, environment_name: d.environment_name, project_uuid: d.project_uuid, project_name: d.project_name, service_uuid: d.service_uuid },
        server: connection ? { uuid: connection.serverUuid, conn: connection.conn } : null,
        cpuPercentage,
      };
    }
    if (!backup.engine || !backup.database_uuid) return null;
    const loaded = await loadDatabaseOperationContext(tx, orgId, deps.secret, backup.database_uuid);
    const summary = await backupDatabaseSummary(tx, backup.engine, backup.database_id);
    if (!loaded || !summary) return null;
    const connection = loaded.target.serverId === null ? null : await loadServerConnection(tx, orgId, deps.secret, loaded.target.serverId);
    const cpuPercentage = loaded.target.serverId === null ? null : await serverBackupCompressionPercentage(tx, loaded.target.serverId);
    return { backup, engine: backup.engine, target: standaloneTarget(backup.engine, loaded.ctx, summary), summary, server: connection ? { uuid: connection.serverUuid, conn: connection.conn } : null, cpuPercentage };
  });
}

function standaloneTarget(engine: DatabaseEngine, ctx: DatabaseOperationContext, summary: BackupDatabaseSummaryRow): BackupTarget {
  const d = ctx.database;
  return {
    kind: "standalone",
    status: String(d.status ?? ""),
    uuid: d.uuid,
    image: d.image,
    container: summary.uuid,
    directoryName: `${slug(summary.name)}-${summary.uuid}`,
    network: ctx.network,
    values: d.values,
    ...(engine === "mongodb" ? { mongoUrl: internalDbUrl({ engine: "mongodb", uuid: d.uuid, image: d.image, isPublic: d.is_public, publicPort: d.public_port, enableSsl: d.enable_ssl, sslMode: d.ssl_mode, serverIp: ctx.server.ip, values: d.values }) } : {}),
  };
}

/** redact(): the database's passwords (a service's from its container), and every destination's key and secret. */
function redactor(l: Loaded, storages: readonly { key: string; secret: string }[], env: ServiceEnvironment | null = null): (text: string) => string {
  const locked: string[] = [];
  for (const [column, value] of Object.entries(l.target.values)) if (column.includes("password") && value) locked.push(value);
  if (env) for (const secret of [env.postgresPassword, env.mongoRootPassword, ...env.mysqlAccounts.map((a) => a[1])]) if (secret) locked.push(secret);
  for (const s of storages) locked.push(s.key, s.secret);
  return (text) => redactSensitiveText(text, [], locked.filter((s) => s !== ""));
}

/** The notification data of the database (Standalone*::link() reads its environment and project; ServiceDatabase::link() is its service's). */
const databaseData = (s: Loaded["summary"]) => ({
  name: s.name,
  uuid: s.uuid,
  environment: { uuid: s.environment_uuid, name: s.environment_name, project: { uuid: s.project_uuid, name: s.project_name } },
  ...(s.service_uuid ? { service: { uuid: s.service_uuid } } : {}),
});

// ── DP-197: a service's database: what its container's environment tells ────

/** What handle() reads of a service database's container (`docker exec … env`). */
export interface ServiceEnvironment {
  /** PostgresUser::fromEnvLines() */
  postgresUser: string;
  postgresPassword: string | null;
  /** POSTGRES_DB, MYSQL_DATABASE, MARIADB_DATABASE (or MYSQL_DATABASE): the database the container creates. */
  database: string | null;
  /** resolveServiceMysqlAccount()'s candidates, in its order. */
  mysqlAccounts: Array<readonly [string, string | null]>;
  mongoRootUser: string | null;
  mongoRootPassword: string | null;
}

/** The command handle() reads a service database's environment with. */
export function serviceEnvironmentCommand(engine: DatabaseEngine, container: string): string {
  const c = escapeshellarg(container);
  if (engine === "postgresql") return `docker exec ${c} env | grep -E '^(POSTGRES|PGUSER=)'`;
  if (engine === "mysql") return `docker exec ${c} env | grep MYSQL_`;
  if (engine === "mariadb") return `docker exec ${c} env`;
  return `docker exec ${c} env | grep MONGO_INITDB_`;
}

/** PostgresUser::ENV_NAMES and DEFAULT */
const POSTGRES_USER_ENV_NAMES = ["POSTGRES_USER", "PGUSER", "POSTGRESQL_USERNAME"];

/** str($envs)->explode("\n") of the command's output, read as handle() reads it. */
export function parseServiceEnvironment(engine: DatabaseEngine, output: string): ServiceEnvironment {
  const lines = output.split("\n");
  const after = (prefix: string): string | null => {
    const line = lines.find((l) => l.startsWith(prefix));
    return line === undefined ? null : line.slice(prefix.length);
  };
  const env: ServiceEnvironment = { postgresUser: "postgres", postgresPassword: null, database: null, mysqlAccounts: [], mongoRootUser: null, mongoRootPassword: null };
  if (engine === "postgresql") {
    const values = new Map<string, string>();
    for (const line of lines) {
      const trimmed = line.trim();
      const at = trimmed.indexOf("=");
      values.set(at < 0 ? trimmed : trimmed.slice(0, at), at < 0 ? "" : trimmed.slice(at + 1));
    }
    env.postgresUser = POSTGRES_USER_ENV_NAMES.map((n) => values.get(n) ?? "").find((v) => v !== "") ?? "postgres";
    env.database = after("POSTGRES_DB=");
    env.postgresPassword = after("POSTGRES_PASSWORD=");
  } else if (engine === "mysql" || engine === "mariadb") {
    const prefixes = engine === "mysql" ? ["MYSQL"] : ["MARIADB", "MYSQL"];
    const value = (name: string): string | null => {
      for (const prefix of prefixes) {
        const found = after(`${prefix}_${name}=`);
        if (filled(found)) return found;
      }
      return null;
    };
    const accounts: Array<readonly [string | null, string | null]> = [["root", value("ROOT_PASSWORD")], ["root", null], [value("USER"), value("PASSWORD")]];
    const seen = new Set<string>();
    for (const a of accounts) {
      if (!filled(a[0])) continue;
      const key = JSON.stringify(a);
      if (seen.has(key)) continue;
      seen.add(key);
      env.mysqlAccounts.push([a[0]!, a[1]]);
    }
    env.database = engine === "mysql" ? after("MYSQL_DATABASE=") : (lines.find((l) => l.startsWith("MARIADB_DATABASE=")) ?? lines.find((l) => l.startsWith("MYSQL_DATABASE=")) ?? null)?.replace(/^[^=]*=/, "") ?? null;
  } else {
    env.mongoRootPassword = after("MONGO_INITDB_ROOT_PASSWORD=");
    env.mongoRootUser = after("MONGO_INITDB_ROOT_USERNAME=");
  }
  return env;
}

/** filled() of a string */
const filled = (v: string | null | undefined): v is string => v !== null && v !== undefined && v.trim() !== "";

/** resolveServiceMysqlAccount()'s check of one account. */
export const mysqlAccountCheckCommand = (container: string, client: "mysql" | "mariadb", account: readonly [string, string | null]): string =>
  `docker exec ${escapeshellarg(container)} ${client} ${mysqlLoginArguments(account[0], account[1])} -N -e 'SELECT 1' >/dev/null 2>&1 && echo ok`;

/** backup_standalone_mongodb()'s URL of a service's MongoDB, from the container's root login. */
export function serviceMongoUrl(env: ServiceEnvironment, container: string): string {
  if (!filled(env.mongoRootUser) || !filled(env.mongoRootPassword)) throw new Error(BACKUP_JOB_MESSAGES.mongoCredentials);
  const raw = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `mongodb://${raw(env.mongoRootUser)}:${raw(env.mongoRootPassword)}@${container}:27017`;
}

/** The databases a service's run backs up (handle()'s service branch), or the env names that are missing to know them. */
export function serviceDatabasesToBackup(engine: DatabaseEngine, backup: Pick<BackupForRunRow, "dump_all" | "databases_to_backup">, env: ServiceEnvironment): string[] | { undetermined: string } {
  const configured: string | string[] | null = backup.dump_all ? ["all"] : backup.databases_to_backup;
  const isFilled = Array.isArray(configured) ? configured.length > 0 : filled(configured);
  let list: string | string[];
  if (engine === "mongodb") list = ["*"];
  else if (isFilled) list = configured!;
  else if (filled(env.database)) list = env.database;
  else if (engine === "postgresql") list = env.postgresUser;
  else return { undetermined: engine === "mysql" ? "MYSQL_DATABASE" : "MARIADB_DATABASE or MYSQL_DATABASE" };
  if (backup.dump_all && ["postgresql", "mysql", "mariadb"].includes(engine)) return ["all"];
  if (Array.isArray(list)) return list;
  return list.split(",").map((s) => s.trim());
}

/** The container's environment, and — when `account` is not given — the first MySQL/MariaDB account it accepts. */
async function readServiceEnvironment(remote: Remote, l: Loaded, account?: number | null): Promise<{ env: ServiceEnvironment; account: number | null }> {
  // MongoDB's environment is optional (a failure leaves the URL without credentials); the others' must be read.
  const read = l.engine === "mongodb" ? remote([serviceEnvironmentCommand(l.engine, l.target.container)], true).catch(() => ({ output: "" })) : remote([serviceEnvironmentCommand(l.engine, l.target.container)], true);
  const env = parseServiceEnvironment(l.engine, (await read).output ?? "");
  if (l.engine !== "mysql" && l.engine !== "mariadb") return { env, account: null };
  if (account !== undefined) return { env, account };
  for (const [i, a] of env.mysqlAccounts.entries()) {
    if (((await remote([mysqlAccountCheckCommand(l.target.container, l.engine, a)], false)).output ?? "").trim() === "ok") return { env, account: i };
  }
  return { env, account: env.mysqlAccounts.length > 0 ? 0 : null };
}

/**
 * Team::notify(): nothing without a channel for the event; a throttled notification claims its row first and gives it
 * back when sending fails. A failure to notify never changes the backup (Coolify logs it).
 */
async function teamNotify(deps: BackupJobDeps, orgId: string, event: string, input: NotificationInput, throttle?: { subjectId: string; notification: string }): Promise<boolean> {
  try {
    if ((await deps.enabledChannels(orgId, event)).length === 0) return false;
    const subject = throttle ? { type: BACKUP_MORPH_CLASS, id: throttle.subjectId } : null;
    if (throttle && !(await inOrg(deps, orgId, (tx) => claimNotificationThrottle(tx, orgId, subject!, throttle.notification, FAILURE_REMINDER_INTERVAL_MINUTES)))) return false;
    try {
      await deps.notify(orgId, buildNotification(deps.ctx, input));
      return true;
    } catch (e) {
      if (throttle) await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject!, throttle.notification));
      throw e;
    }
  } catch {
    return false;
  }
}

/** One prepare step: nothing secret in what it answers. */
async function prepare(deps: BackupJobDeps, params: BackupJobParams): Promise<Prepared> {
  const l = await load(deps, params.orgId, params.backup);
  if (!l || !l.server) return { run: false };
  const timeout = Number(l.backup.timeout ?? 3600) || 3600;
  await inOrg(deps, params.orgId, (tx) => markStaleBackupExecutionsFailed(tx, l.backup.id, timeout * 2));
  // A database that does not run takes no backup (logSkippedRun('database_not_running')).
  if (!l.target.status.startsWith("running")) return { run: false };
  // recordSkippedBackup(): a failed execution with the message, nothing run; handle()'s finally sets its finished_at.
  const recordSkipped = (message: string) => {
    const names = l.backup.dump_all ? "all" : l.backup.databases_to_backup;
    return inOrg(deps, params.orgId, async (tx) => {
      const x = await insertBackupExecution(tx, { orgId: params.orgId, backupId: l.backup.id, uuid: newPublicId(), databaseName: names !== null && names !== "" ? (names.length > 250 ? `${names.slice(0, 250)}...` : names) : null, filename: null, status: "failed", message, createdAt: now(deps).toISOString().slice(0, 19).replace("T", " ") });
      await updateBackupExecution(tx, x.id, { finished: true });
    });
  };
  // DP-196: databaseOperationInProgress() — a start, restart or import holds the database.
  if (await inOrg(deps, params.orgId, (tx) => databaseOperationHeldByOther(tx, l.target.uuid))) {
    await recordSkipped(RESERVATION_MESSAGES.backupSkipped);
    return { run: false };
  }
  const run = { backupId: l.backup.id, deadline: now(deps).getTime() + timeout * 1000, uuidPrefix: newPublicId(16) };
  if (l.target.kind === "service") {
    // DP-197: the service branch of handle(): the container's name, its environment, the databases.
    let databases: string[] | { undetermined: string };
    let account: number | null = null;
    try {
      if (!CONTAINER_NAME_PATTERN.test(l.target.container)) throw new Error(BACKUP_JOB_MESSAGES.invalidContainer);
      // logSkippedRun('unsupported_database_type')
      if (!["postgresql", "mysql", "mariadb", "mongodb"].includes(l.engine)) return { run: false };
      const read = await readServiceEnvironment(remoteOf(deps.executorFetch(l.server.uuid), l.server.conn), l);
      account = read.account;
      databases = serviceDatabasesToBackup(l.engine, l.backup, read.env);
    } catch (e) {
      return { run: false, ...run, error: message(e) };
    }
    if (!Array.isArray(databases)) {
      // recordUndeterminedDatabases(): the execution, and BackupFailed to the team.
      const text = BACKUP_JOB_MESSAGES.undetermined(databases.undetermined);
      await recordSkipped(text);
      await teamNotify(deps, params.orgId, "backup_failure", { class: "BackupFailed", input: { backup: { frequency: l.backup.frequency }, database: databaseData(l.summary), output: text, database_name: "unknown" } }, { subjectId: l.backup.id, notification: BACKUP_FAILED });
      return { run: false };
    }
    if (databases.length === 0) return { run: false };
    return { run: true, ...run, databases, account };
  }
  const databases = databasesToBackup(l.engine, l.backup, l.target.values);
  if (databases.length === 0) return { run: false };
  return { run: true, ...run, databases };
}

/** One database of the run: the loop body of handle(). */
async function backupOneDatabase(deps: BackupJobDeps, params: BackupJobParams, prepared: Required<Prepared>, loopDatabase: string): Promise<DatabaseResult> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.backup);
  if (!l || !l.server) throw new Error("Database not found?!");
  const helperImage = deps.helperImage ?? `${DEFAULT_ENGINE_CONFIG.helperImage}:${DEFAULT_ENGINE_CONFIG.helperVersion}`;
  const timeoutSeconds = Number(l.backup.timeout ?? 3600) || 3600;
  const fetcher = deps.executorFetch(l.server.uuid);
  const conn = l.server.conn;
  const storages = l.backup.save_s3 ? await inOrg(deps, orgId, (tx) => decryptedStorages(tx, deps, orgId, l.backup.id)) : [];
  // DP-197: a service's passwords, read again from its container (no step answers them).
  const service = l.target.kind === "service" ? await readServiceEnvironment(remoteOf(deps.executorFetch(l.server.uuid), l.server.conn), l, prepared.account ?? null) : null;
  const redact = redactor(l, storages, service?.env ?? null);
  const remaining = (): number => {
    const left = Math.floor((prepared.deadline - now(deps).getTime()) / 1000);
    if (left < 1) throw new BackupTimeoutError(BACKUP_JOB_MESSAGES.timeout(timeoutSeconds));
    return left;
  };
  // backupTimeoutError(): a command that ran out of time names the backup timeout.
  const timeoutError = (e: unknown): unknown => (exitCodeOf(e) === TIMEOUT_EXIT_CODE ? new BackupTimeoutError(BACKUP_JOB_MESSAGES.timeout(timeoutSeconds)) : e);
  const remote = remoteOf(fetcher, conn);

  const executionUuid = `${prepared.uuidPrefix}${newPublicId(8)}`;
  const teamFolder = teamDirectory("team", orgPublicId(orgId));
  const backupDir = `${BACKUP_DIR}/databases/${teamFolder}/${l.target.directoryName}`;
  let database = loopDatabase;
  let databaseName = loopDatabase;
  if (l.engine === "mongodb") {
    if (database === "*") database = databaseName = "all";
    else databaseName = database.includes(":") ? database.slice(0, database.indexOf(":")) : database;
  }
  const timestamp = Math.floor(now(deps).getTime() / 1000);
  let backupLocation: string | null = null;
  let execution: { id: string } | null = null;
  let backupOutput: string | null = null;
  let errorOutput: string | null = null;
  let size = 0;

  // Step 1: the local backup.
  try {
    const file = backupFileName(l.engine, l.engine === "mongodb" ? databaseName : database, l.backup.dump_all, timestamp, executionUuid);
    backupLocation = backupDir + file;
    const location = backupLocation;
    const createdAt = now(deps).toISOString().slice(0, 19).replace("T", " ");
    execution = await inOrg(deps, orgId, (tx) => insertBackupExecution(tx, { orgId, backupId: l.backup.id, uuid: executionUuid, databaseName: l.engine === "mongodb" ? databaseName : database, filename: location, createdAt }));
    const target: DumpTarget = {
      engine: l.engine,
      container: l.target.container,
      image: l.target.image,
      dumpAll: l.backup.dump_all,
      backupDir,
      backupLocation: location,
      values: service ? { postgres_user: service.env.postgresUser } : l.target.values,
      cpuPercentage: l.cpuPercentage,
      helperImage,
      ...(l.target.mongoUrl !== undefined ? { mongoUrl: l.target.mongoUrl } : {}),
      ...(service ? { postgresPassword: service.env.postgresPassword, mysqlAccount: service.account === null ? null : (service.env.mysqlAccounts[service.account] ?? null) } : {}),
    };
    try {
      try {
        // A service's MongoDB: the URL from the container's root login, or Coolify's message.
        if (service && l.engine === "mongodb") target.mongoUrl = serviceMongoUrl(service.env, l.target.container);
        const commands = dumpCommands(target, database);
        // runBackupCommands(): the batch runs once, within what is left of the backup timeout.
        const out = (await remote(writeBackupFileAsRoot(commands, location), true, remaining())).output ?? "";
        backupOutput = out.trim() === "" ? null : out.trim();
      } catch (e) {
        throw timeoutError(e);
      } finally {
        if (l.engine === "clickhouse") await remote([clickhouseCleanupCommand(target.container, file.replace(/^\//, ""))], false).catch(() => undefined);
      }
    } catch (e) {
      errorOutput = errorOutput ? `${errorOutput}\n${message(e)}` : message(e);
      throw e;
    }
    size = Number.parseInt((await remote([sizeCommand(location)], false)).output ?? "0", 10) || 0;
    if (size <= 0) throw new Error(BACKUP_JOB_MESSAGES.emptyFile);
  } catch (e) {
    // The partial file is not tracked, so retention would never remove it.
    if (backupLocation) await deleteBackupsLocally(remote, [backupLocation], false).catch(() => undefined);
    let failure = redact(errorOutput ?? backupOutput ?? message(e));
    const reason = exitCodeReason(exitCodeOf(e), timeoutSeconds);
    if (reason !== null) failure = `${reason}\n\n${failure}`;
    if (execution) {
      const id = execution.id;
      await inOrg(deps, orgId, (tx) => updateBackupExecution(tx, id, { status: "failed", message: failure, size, filename: null, s3_uploaded: null, finished: true }));
    }
    await teamNotify(deps, orgId, "backup_failure", { class: "BackupFailed", input: { backup: { frequency: l.backup.frequency }, database: databaseData(l.summary), output: failure, database_name: database } }, { subjectId: l.backup.id, notification: BACKUP_FAILED });
    return { ok: false, problem: true };
  }

  // Step 2: the S3 destinations.
  let s3UploadError: string | null = null;
  let s3Uploaded = false;
  let localStorageDeleted = false;
  const executionId = execution!.id;
  const location = backupLocation!;
  if (l.backup.save_s3) {
    try {
      if (storages.length === 0) {
        const previous = l.backup.s3_storage_id;
        await inOrg(deps, orgId, (tx) => disableBackupS3(tx, l.backup.id));
        throw new Error(BACKUP_JOB_MESSAGES.noStorage(previous));
      }
      const failures: string[] = [];
      for (const storage of storages) {
        let uploaded = false;
        let uploadError: string | null = null;
        try {
          await uploadToS3(deps, remote, remaining, timeoutError, storage, { executionUuid, network: l.target.network, backupLocation: location, backupDir, size, helperImage });
          uploaded = true;
        } catch (e) {
          uploadError = redact(message(e));
          failures.push(`${storage.name}: ${uploadError}`);
        }
        try {
          await inOrg(deps, orgId, (tx) => insertBackupS3Replica(tx, { orgId, executionId, storageId: storage.id, uploaded, message: uploadError }));
        } catch (e) {
          failures.push(`${storage.name}: ${redact(message(e))}`);
        }
      }
      await inOrg(deps, orgId, (tx) => refreshBackupExecutionS3Summary(tx, executionId));
      s3Uploaded = failures.length === 0;
      s3UploadError = failures.length === 0 ? null : failures.join("\n");
      if (s3UploadError === null && l.backup.disable_local_backup) {
        await deleteBackupsLocally(remote, [location], false);
        localStorageDeleted = true;
      }
    } catch (e) {
      s3UploadError = redact(message(e));
    }
  }

  // Step 3: the execution and the team.
  let finalMessage = backupOutput === null ? null : redact(backupOutput);
  if (s3UploadError) finalMessage = finalMessage ? `${finalMessage}\n\n${BACKUP_JOB_MESSAGES.storageUploadFailed}${s3UploadError}` : `${BACKUP_JOB_MESSAGES.storageUploadFailed}${s3UploadError}`;
  await inOrg(deps, orgId, (tx) => updateBackupExecution(tx, executionId, { status: "success", message: finalMessage, size, s3_uploaded: l.backup.save_s3 ? s3Uploaded : null, local_storage_deleted: localStorageDeleted, finished: true }));
  const data = { backup: { frequency: l.backup.frequency }, database: databaseData(l.summary), database_name: database };
  if (s3UploadError) {
    const primary = storages[0] ? { uuid: storages[0].uuid } : null;
    await teamNotify(deps, orgId, "backup_failure", { class: "BackupSuccessWithS3Warning", input: { ...data, backup: { frequency: l.backup.frequency, s3: primary }, s3_error: s3UploadError } }, { subjectId: l.backup.id, notification: BACKUP_S3_WARNING });
  } else {
    await teamNotify(deps, orgId, "backup_success", { class: "BackupSuccess", input: data });
  }
  return { ok: true, problem: s3UploadError !== null };
}

type Remote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;

/** instant_remote_process() on one server. */
const remoteOf =
  (fetcher: ExecutorFetch, conn: ExecutorConn): Remote =>
  (commands, throwError, timeout) =>
    instantRemoteProcess(fetcher, conn, commands, timeout === undefined ? { throwError } : { throwError, timeout });

/** A storage with its key and secret decrypted (inside a step only). */
type DecryptedStorage = BackupStorageRow & {
  /** DP-325: an SFTP storage's login key, decrypted; null logs in with the password. */
  privateKeyPem: string | null;
};

/** DP-313/DP-325: an SFTP, FTPS or WebDAV storage as rclone reads it. */
const rcloneStorage = (s: DecryptedStorage): RcloneStorage => ({ type: s.type as RcloneStorageType, endpoint: s.endpoint ?? "", key: s.key, secret: s.secret, sftpHostKey: s.sftp_host_key ?? null, privateKeyPem: s.privateKeyPem });

async function decryptedStorages(tx: SqlExecutor, deps: BackupJobDeps, orgId: string, backupId: string): Promise<DecryptedStorage[]> {
  const out: DecryptedStorage[] = [];
  for (const s of await selectedBackupStorages(tx, backupId)) out.push(await decryptStorage(tx, deps, orgId, s));
  return out;
}

async function decryptStorage(tx: SqlExecutor, deps: BackupJobDeps, orgId: string, s: BackupStorageRow): Promise<DecryptedStorage> {
  return {
    ...s,
    key: await columnCipher(tx, orgId, deps.secret, "s3_storages.key").decrypt(s.key),
    secret: await columnCipher(tx, orgId, deps.secret, "s3_storages.secret").decrypt(s.secret),
    privateKeyPem: await sftpPrivateKeyPem(tx, orgId, deps.secret, s),
  };
}

/**
 * upload_to_s3() with the MinIO client, or (DP-313) uploadWithRclone() for an SFTP, FTPS or WebDAV storage; the
 * container is removed afterwards.
 */
async function uploadToS3(
  deps: BackupJobDeps,
  remote: Remote,
  remaining: () => number,
  timeoutError: (e: unknown) => unknown,
  s3: DecryptedStorage,
  u: { executionUuid: string; network: string; backupLocation: string; backupDir: string; size: number; helperImage: string },
): Promise<void> {
  try {
    if (s3.type !== "s3") {
      // RcloneTransfer: the backup file mounted read-only at its own path, uploaded to that path below the storage's base.
      const storage = rcloneStorage(s3);
      const container = uploadContainer(u.executionUuid);
      await startRclone(remote, storage, container, { files: { [u.backupLocation]: u.backupLocation }, network: u.network, timeout: remaining() });
      await rcloneUpload(remote, storage, container, u.backupLocation, u.backupLocation, remaining());
      return;
    }
    await remote(uploadContainerCommands(u.executionUuid, u.network, s3, u.backupLocation, u.helperImage), true, remaining());
    let upload: string;
    if (usesCurlTransfer(s3.endpoint)) {
      // prepareCurlUpload(): the presigned URL in a curl config written through the command's stdin.
      const key = `${u.backupDir.replace(/^\/+/, "")}/${u.backupLocation.slice(u.backupLocation.lastIndexOf("/") + 1)}`;
      const connection = { endpoint: s3.endpoint, bucket: s3.bucket, region: s3.region, key: s3.key, secret: s3.secret, usePathStyleEndpoint: s3.use_path_style_endpoint, skipTlsVerification: s3.skip_tls_verification };
      const transfer = await prepareCurlUpload(connection, uploadContainer(u.executionUuid), u.backupLocation, key, deps.now?.() ?? new Date());
      await remote([withStdin(transfer.write.command, transfer.write.stdin)], true);
      upload = transfer.command;
    } else {
      // setMinioClientAlias(): the key and the secret on the command's stdin, never in its arguments.
      await remote([withStdin(minioClientAliasCommand(u.executionUuid, s3), `${s3.key}\n${s3.secret}\n`)], true);
      upload = minioClientUploadCommand(u.executionUuid, u.size, u.backupLocation, s3.bucket, u.backupDir);
    }
    // retryMinioClientUpload(): twice more after 10 and 30 seconds, not after a timeout.
    for (let attempt = 0; ; attempt++) {
      try {
        await remote([upload], true, remaining());
        break;
      } catch (e) {
        if (attempt >= MINIO_CLIENT_UPLOAD_RETRY_DELAYS_MS.length || exitCodeOf(e) === TIMEOUT_EXIT_CODE) throw e;
        await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(MINIO_CLIENT_UPLOAD_RETRY_DELAYS_MS[attempt]!);
      }
    }
  } catch (e) {
    throw timeoutError(e);
  } finally {
    await remote([dockerRemoveCommand(uploadContainer(u.executionUuid))], true).catch(() => undefined);
  }
}

/** deleteBackupsLocally(): the files, then each folder that is empty now and its parent. */
export async function deleteBackupsLocally(remote: Remote, filenames: string[], throwError: boolean): Promise<void> {
  if (filenames.length === 0) return;
  await remote([`rm -f ${filenames.map(escapeshellarg).join(" ")}`], throwError);
  for (const folder of new Set(filenames.map((f) => f.slice(0, Math.max(1, f.lastIndexOf("/")))))) {
    if (((await remote([emptyFolderCheckCommand(folder)], false)).output ?? "").trim() !== "empty") continue;
    await remote([`rmdir ${escapeshellarg(folder)}`], false);
    const parent = folder.slice(0, Math.max(1, folder.lastIndexOf("/")));
    if (((await remote([emptyFolderCheckCommand(parent)], false)).output ?? "").trim() === "empty") await remote([`rmdir ${escapeshellarg(parent)}`], false);
  }
}

/** removeOldBackups(): local retention, S3 retention, then the executions with no copy left. */
async function removeOldBackups(deps: BackupJobDeps, params: BackupJobParams): Promise<void> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.backup);
  if (!l) return;
  const b = l.backup;
  const anyName = await inOrg(deps, orgId, (tx) => anyBackupExecutionDatabaseName(tx, b.id));
  const active = activeDatabaseNames(l.engine, b, l.target.values.sqlite_databases ?? null, anyName);
  let localError: unknown = null;
  try {
    const executions = await inOrg(deps, orgId, (tx) => localBackupExecutions(tx, b.id, b.disable_local_backup));
    const toDelete = executionsOutsideRetention(executions, b.database_backup_retention_amount_locally, b.database_backup_retention_days_locally, b.database_backup_retention_max_storage_locally, active);
    const files = toDelete.map((x) => x.filename).filter((f): f is string => f !== null && f !== "");
    if (toDelete.length > 0 && files.length > 0 && l.server) {
      const fetcher = deps.executorFetch(l.server.uuid);
      const conn = l.server.conn;
      await deleteBackupsLocally(remoteOf(fetcher, conn), files, true);
      await inOrg(deps, orgId, (tx) => markBackupExecutionsLocalDeleted(tx, toDelete.map((x) => x.id)));
    }
  } catch (e) {
    localError = e;
  }
  if (b.save_s3) {
    // deleteOldBackupsFromS3(): each storage on its own; the copies in a storage that is gone are marked deleted.
    const replicas = await inOrg(deps, orgId, (tx) => liveBackupReplicas(tx, b.id));
    const deleted = replicas.filter((r) => !r.storage_exists).map((r) => r.id);
    const byStorage = new Map<string, typeof replicas>();
    for (const r of replicas.filter((x) => x.storage_exists)) byStorage.set(r.s3_storage_id!, [...(byStorage.get(r.s3_storage_id!) ?? []), r]);
    for (const [storageId, group] of byStorage) {
      const executions = await inOrg(deps, orgId, (tx) => backupExecutionsByIds(tx, b.id, group.map((r) => r.execution_id)));
      const toDelete = executionsOutsideRetention(executions, b.database_backup_retention_amount_s3, b.database_backup_retention_days_s3, b.database_backup_retention_max_storage_s3, active);
      const files = toDelete.map((x) => x.filename).filter((f): f is string => f !== null && f !== "");
      if (files.length === 0) continue;
      try {
        const storage = await inOrg(deps, orgId, async (tx) => {
          const row = await backupStorageById(tx, storageId);
          return row ? decryptStorage(tx, deps, orgId, row) : null;
        });
        if (!storage) continue;
        if (storage.type !== "s3") {
          // DP-325: deleteBackupsFromFileStorage() with rclone on the backup's server; without one the copies stay.
          if (!l.server) continue;
          await deleteRcloneFiles(remoteOf(deps.executorFetch(l.server.uuid), l.server.conn), rcloneStorage(storage), files);
        } else {
          await deleteS3Objects({ endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.use_path_style_endpoint }, files, deps.s3Http, deps.now);
        }
        const ids = new Set(toDelete.map((x) => x.id));
        deleted.push(...group.filter((r) => ids.has(r.execution_id)).map((r) => r.id));
      } catch {
        // report($e): the next run tries again.
      }
    }
    await inOrg(deps, orgId, (tx) => markBackupReplicasDeleted(tx, deleted));
  }
  await inOrg(deps, orgId, (tx) => deleteBackupExecutionsWithoutCopies(tx, b.id));
  if (localError) throw localError;
}

/** notifyIfRecovered(): ScheduledJobRecovered once, after a run without problems that follows a failure or an S3 warning. */
async function notifyIfRecovered(deps: BackupJobDeps, params: BackupJobParams): Promise<boolean> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.backup);
  if (!l) return false;
  const subject = { type: BACKUP_MORPH_CLASS, id: l.backup.id };
  const wasFailing = await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, BACKUP_FAILED));
  const hadWarning = await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, BACKUP_S3_WARNING));
  if (!wasFailing && !hadWarning) return false;
  const s = l.summary;
  return teamNotify(deps, orgId, "backup_failure", {
    class: "ScheduledJobRecovered",
    input: {
      failureEvent: "backup_failure",
      title: `Database backup for ${s.name} works again.`,
      webhookEvent: "backup_recovered",
      url: s.service_uuid ? `${deps.ctx.appUrl}/project/${s.project_uuid}/environment/${s.environment_uuid}/service/${s.service_uuid}` : `${deps.ctx.appUrl}/project/${s.project_uuid}/environment/${s.environment_uuid}/database/${s.uuid}`,
      webhookData: { database_name: s.name, database_uuid: s.uuid, backup_uuid: l.backup.uuid },
    },
  });
}

/**
 * failed(): the executions of this run that are not finished are failed with the error, and the team is told — once
 * for each, or once when none was made.
 */
async function failRun(deps: BackupJobDeps, params: BackupJobParams, prepared: Prepared, error: string): Promise<void> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.backup);
  if (!l || !prepared.backupId || !prepared.uuidPrefix) return;
  const redact = redactor(l, []);
  const executions = await inOrg(deps, orgId, (tx) => backupExecutionsOfRun(tx, prepared.backupId!, prepared.uuidPrefix!));
  const unfinished = executions.filter((x) => x.status !== "success" && x.status !== "failed");
  for (const x of unfinished) await inOrg(deps, orgId, (tx) => updateBackupExecution(tx, x.id, { status: "failed", message: redact(BACKUP_JOB_MESSAGES.permanentlyFailed(error)), size: 0, filename: null, finished: true }));
  if (executions.length > 0 && unfinished.length === 0) return;
  const output = redact(error);
  for (const name of unfinished.length === 0 ? ["unknown"] : unfinished.map((x) => x.database_name ?? "unknown")) {
    await teamNotify(deps, orgId, "backup_failure", { class: "BackupFailed", input: { backup: { frequency: l.backup.frequency }, database: databaseData(l.summary), output, database_name: name } }, { subjectId: l.backup.id, notification: BACKUP_FAILED });
  }
}

/** Runs one backup to its end, each part a step of the Workflow. */
export async function runBackupJob(steps: BackupSteps, deps: BackupJobDeps, params: BackupJobParams): Promise<BackupJobResult> {
  const prepared = JSON.parse(await steps.do("prepare", async () => JSON.stringify(await prepare(deps, params)))) as Prepared;
  if (prepared.error !== undefined) {
    // handle() threw before its databases: failed().
    await steps.do("failed", async () => JSON.stringify(await failRun(deps, params, prepared, prepared.error!)));
    return { ran: false, results: [] };
  }
  if (!prepared.run) return { ran: false, results: [] };
  const full = prepared as Required<Prepared>;
  const results: DatabaseResult[] = [];
  try {
    for (const [i, database] of full.databases.entries()) {
      results.push(JSON.parse(await steps.do(`backup ${i + 1}: ${database}`, async () => JSON.stringify(await backupOneDatabase(deps, params, full, database)))) as DatabaseResult);
    }
  } catch (e) {
    await steps.do("failed", async () => JSON.stringify(await failRun(deps, params, prepared, message(e))));
    throw e;
  }
  if (results.some((r) => r.ok)) {
    // removeExpiredBackups(): a failing cleanup is only logged.
    await steps.do("retention", async () => JSON.stringify(await removeOldBackups(deps, params).then(() => null, (e: unknown) => message(e))));
  }
  if (!results.some((r) => r.problem)) await steps.do("recovered", async () => JSON.stringify(await notifyIfRecovered(deps, params)));
  return { ran: true, results };
}
