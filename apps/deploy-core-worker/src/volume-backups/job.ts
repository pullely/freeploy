// Derived from coollabsio/coolify@91b7e3e:app/Jobs/VolumeBackupJob.php (handle, failed, archiveScript, redact,
// containersUsingVolume, archiveWithStoppedContainers, recoverIncompleteBackup, uploadToDestinations, uploadToS3,
// startStreamHelper, setMinioClientAlias, streamToS3Command, removeExpiredBackups, hasRetentionLimits,
// executionsOutsideRetention, notifyIfRecovered), app/Jobs/VolumeBackupRecoveryJob.php, app/Models/ScheduledVolumeBackup.php
// (server, resourceUrl, targetType, targetName, sourcePath, DEFAULT_TIMEOUT), app/Models/S3Storage.php
// (retryMinioClientUpload) and bootstrap/helpers/shared.php (backup_dir) (Apache-2.0), modified.
//
// DP-220: Coolify's VolumeBackupJob — a persistent volume or a directory mount archived with tar in the helper image
// into /data/coolify/backups/volumes/<team>/<target uuid>/ on the resource's server, uploaded to each S3 destination
// (or streamed to the only one with `mc pipe` when the local archive is off), the containers that use the volume
// stopped meanwhile when the schedule says so, the retention applied — as an instance of the deployment Workflow
// (DEPLOYMENT_WORKFLOW, `volumeBackup` in its parameters). VolumeBackupRecoveryJob (the containers a failed run left
// stopped started again, a partial S3 upload deleted) runs inside a failed run, and as its own instance
// (`volumeBackupRecovery`) from the console's Retry and the cron. A run, step by step:
//
//   prepare    the schedule, its target, resource and server; WithoutOverlapping's lock (a second run while one holds
//              it does nothing); the execution, a replica per destination, the archive's file name
//   backup     handle()'s body to its `finally`: the archive, its size, the uploads, the execution, the retention
//   failed     failed(): the recovery again, the archive removed, the execution failed, BackupFailed to the team
//   notify     BackupSuccess, and ScheduledJobRecovered once after a failure or a warning
//   release    the lock
//
// Each step reads what it needs again: the server's key and the storages' keys are decrypted inside a step and never in
// what it answers; the keys reach the server only on the stdin of `mc alias set`. Commands are Coolify's, byte for byte
// (goldens: fixtures/volume-backups).
import {
  acquireCacheLock,
  deleteVolumeBackupExecutionsWithoutCopies,
  findVolumeBackupExecutionForRun,
  findVolumeBackupForRun,
  insertVolumeBackupExecution,
  latestRunningVolumeBackupExecution,
  liveVolumeBackupReplicas,
  localVolumeBackupExecutions,
  markVolumeBackupExecutionsLocalDeleted,
  markVolumeBackupReplicasDeleted,
  refreshVolumeBackupS3Summary,
  releaseCacheLock,
  releaseNotificationThrottle,
  claimNotificationThrottle,
  selectedVolumeBackupStorages,
  serverBackupCompressionPercentage,
  unfinishedVolumeBackupReplicas,
  updateVolumeBackupExecution,
  updateVolumeBackupReplica,
  updateVolumeBackupReplicasOf,
  backupStorageById,
  updateS3StorageColumns,
  volumeBackupExecutionCleanupPending,
  volumeBackupLockKey,
  volumeBackupReplicas,
  withOrg,
  type BackupStorageRow,
  type VolumeBackupForRunRow,
  type VolumeRetentionExecutionRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, RemoteProcessError, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { escapeshellarg } from "../deployments/php.js";
import { withStdin } from "../deployments/session-executor.js";
import { DEFAULT_ENGINE_CONFIG } from "../deployments/engine.js";
import { loadServerConnection } from "../deployments/sql.js";
import { dockerReadOnlyFileMountOption } from "../helpers/docker.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import { newPublicId } from "../helpers/names.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { slug } from "../labels/labels.js";
import { orgPublicId } from "../ids.js";
import { deleteS3Objects } from "../s3-storages/objects.js";
import { prepareCurlUpload, usesCurlTransfer } from "../s3-storages/curl-transfer.js";
import { rcloneRemoveCommand, rcloneUpload, startRclone, type RcloneStorage, type RcloneStorageType } from "../s3-storages/rclone.js";
import { deleteRcloneFiles, sftpPrivateKeyPem } from "../s3-storages/rclone-storage.js";
import { S3ConnectionError, s3Fetch, testS3Connection, type S3Http } from "../s3-storages/connection.js";
import { dohResolver } from "../s3-storages/safe-url.js";
import { buildNotification, type NotificationInput } from "../notifications/payloads.js";
import type { VolumeBackupData } from "../notifications/payloads-backups.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";
import { BACKUP_DIR, compressionCpuPercentage, compressorCommand, deleteBackupsLocally, minioClientAliasOptions, minioClientEnvOptions, minioClientPartSizeOption, teamDirectory } from "../databases/backup-job.js";

// ── constants and messages ──────────────────────────────────────────────────

/** ScheduledVolumeBackup::DEFAULT_TIMEOUT */
export const VOLUME_BACKUP_DEFAULT_TIMEOUT = 36000;
const BACKUP_MORPH_CLASS = "App\\Models\\ScheduledVolumeBackup";
const BACKUP_FAILED = "App\\Notifications\\VolumeBackup\\BackupFailed";
const BACKUP_SUCCESS = "App\\Notifications\\VolumeBackup\\BackupSuccess";
/** NotificationThrottle::FAILURE_REMINDER_INTERVAL_MINUTES */
const FAILURE_REMINDER_INTERVAL_MINUTES = 24 * 60;
/** S3Storage::MINIO_CLIENT_UPLOAD_RETRY_DELAYS_MS and REMOTE_COMMAND_TIMEOUT_EXIT_CODE */
const UPLOAD_RETRY_DELAYS_MS = [10_000, 30_000];
const TIMEOUT_EXIT_CODE = 124;
/** The recovery's WithoutOverlapping: expireAfter(300). */
const RECOVERY_LOCK_SECONDS = 300;

export const VOLUME_BACKUP_JOB_MESSAGES = {
  gone: "The storage backup resource, team, or server no longer exists.",
  notDirectory: "The backup target is not a directory or persistent volume.",
  noWorkdir: "The directory backup workdir is unavailable.",
  empty: "The storage backup archive is empty or was not created.",
  storageGone: "The selected backup storage no longer exists.",
  uploadFailed: "Storage upload failed: ",
  cleanupFailed: " Partial storage upload cleanup failed: ",
  localNotDeleted: "Storage upload succeeded, but the local archive could not be deleted: ",
  streamFailed: (message: string) => `S3-only streaming backup failed: ${message}. The S3 destination may not support streaming uploads. Enable local backups to use the local archive upload method.`,
  archiveCleanupFailed: " Archive cleanup failed: ",
  containerRecoveryFailed: " Container recovery failed: ",
  terminated: "Volume backup timed out or was terminated.",
  /** VolumeBackupRecoveryJob::skipRecovery() */
  containersSkipped: "Container recovery was skipped because the server or resource no longer exists.",
  s3Skipped: "S3 upload cleanup was skipped because the S3 storage or backup filename no longer exists.",
  /** VolumeBackups::backupNow() and /api/v1's run */
  queued: "Storage backup queued.",
  recoveryQueued: "Backup recovery queued.",
} as const;

/** VolumeBackupRecoveryJob's categories. */
export const RECOVERY_CATEGORY = { s3Auth: "s3_auth", s3Bucket: "s3_bucket", unreachable: "server_unreachable", remoteCommand: "remote_command", unknown: "unknown" } as const;

/** VolumeBackupRecoveryJob::UNREACHABLE_PATTERNS */
const UNREACHABLE_PATTERNS = ["ssh connection failed", "connection refused", "connection timed out", "operation timed out", "no route to host", "network is unreachable", "could not resolve hostname", "permission denied (publickey", "host key verification failed"];

// ── commands (byte for byte Coolify's) ──────────────────────────────────────

/** The archive's folder: backup_dir().'/volumes/'.<team folder>.'/'.$target->uuid */
export const volumeBackupDirectory = (teamFolder: string, targetUuid: string): string => `${BACKUP_DIR}/volumes/${teamFolder}/${targetUuid}`;

/** The archive's file: str(targetType())->lower().'-'.str(targetName())->slug().'-'.timestamp.'.tar.gz' */
export const volumeBackupFilename = (targetType: string, targetName: string, timestamp: number): string => `${targetType.toLowerCase()}-${slug(targetName)}-${timestamp}.tar.gz`;

/** archiveScript(): tar's exit status 1 (a file changed while read) does not fail the backup. */
export function archiveScript(cpuPercentage: number): string {
  return `compressor=$(${compressorCommand(cpuPercentage)}); { tar -I "$compressor" -cf - -C /volume . || { status=$?; [ $status -eq 1 ] || exit $status; }; }`;
}

/** The command that checks the source exists: a named Docker volume, or a host directory. */
export const verifySourceCommand = (source: string, namedVolume: boolean): string => (namedVolume ? `docker volume inspect ${escapeshellarg(source)} >/dev/null` : `test -d ${escapeshellarg(source)}`);

/** The archive written on the server by a helper container. */
export function localArchiveCommand(container: string, source: string, image: string, script: string, backupLocation: string): string {
  return `docker run --rm --name ${escapeshellarg(container)} -v ${escapeshellarg(`${source}:/volume:ro`)} ${escapeshellarg(image)} sh -c ${escapeshellarg(script)} > ${escapeshellarg(backupLocation)}`;
}

/** containersUsingVolume()'s command. */
export function containersUsingVolumeCommand(source: string): string {
  return (
    `containers=$(docker ps -q) || exit 1; for container in $containers; do mounts=$(docker inspect --format '{{if not .State.Paused}}{{range .Mounts}}{{println .Source}}{{println .Name}}{{end}}{{end}}' "$container" 2>/dev/null) || { remaining=$(docker ps -aq --filter "id=$container") || exit 1; [ -z "$remaining" ] && continue; docker inspect "$container" >/dev/null; exit 1; }; if printf '%s\\n' "$mounts" | grep -Fqx -- ` +
    `${escapeshellarg(source)}; then echo "$container"; fi; done`
  );
}

/** The container ids of an output: whitespace-separated, 6 to 64 hex digits. */
export const containerIds = (output: string | null): string[] =>
  String(output ?? "")
    .trim()
    .split(/\s+/)
    .filter((c) => /^[a-f0-9]{6,64}$/i.test(c));

/** VolumeBackupRecoveryJob::stateFile() */
export const recoveryStateFile = (executionUuid: string): string => `/tmp/coolify-volume-backup-${executionUuid}.stopped`;

/** archiveWithStoppedContainers(): the containers stopped, the archive, and the containers started again on exit. */
export function archiveWithStoppedContainers(archiveCommand: string, containers: readonly string[], stateFile: string): string {
  if (containers.length === 0) return archiveCommand;
  const script =
    "set -eu\n" +
    `state_file=${escapeshellarg(stateFile)}\n` +
    ': > "$state_file"\n' +
    'cleanup() { status=$?; trap - EXIT HUP INT TERM; while IFS= read -r container; do docker start "$container" >/dev/null || status=1; done < "$state_file"; [ $status -eq 0 ] && rm -f "$state_file"; exit $status; }\n' +
    "trap cleanup EXIT\n" +
    "trap 'exit 129' HUP\n" +
    "trap 'exit 130' INT\n" +
    "trap 'exit 143' TERM\n" +
    `for container in ${containers.join(" ")}; do echo "$container" >> "$state_file"; docker stop "$container" >/dev/null; done\n` +
    archiveCommand;
  return `sh -c ${escapeshellarg(script)}`;
}

/** startStreamHelper()'s batch: the source checked, the helper started with the volume mounted. */
export function streamHelperCommands(verify: string, container: string, s3: Pick<BackupStorageRow, "region" | "skip_tls_verification">, source: string, image: string): string[] {
  return [
    verify,
    `docker rm -f ${escapeshellarg(container)} >/dev/null 2>&1 || true`,
    `docker run -d --rm --name ${escapeshellarg(container)} ${minioClientEnvOptions(s3.region, s3.skip_tls_verification)} -v ${escapeshellarg(`${source}:/volume:ro`)} ${escapeshellarg(image)} >/dev/null`,
  ];
}

/** setMinioClientAlias()'s remote command (the key and the secret go to its stdin). */
export const aliasCommand = (container: string, s3: Pick<BackupStorageRow, "endpoint" | "use_path_style_endpoint">): string =>
  `docker exec -i ${escapeshellarg(container)} mc alias set${minioClientAliasOptions(s3.use_path_style_endpoint)} temporary ${escapeshellarg(s3.endpoint ?? "")} >/dev/null`;

/** streamToS3Command() */
export function streamToS3Command(bucket: string | null, script: string, backupLocation: string, container: string): string {
  const destination = `temporary/${bucket ?? ""}${backupLocation}`;
  const log = "/tmp/mc-pipe.log";
  const stream =
    `set -o pipefail; lock=$(mc retention info --default --json ${escapeshellarg(`temporary/${bucket ?? ""}`)} 2>/dev/null || true)` +
    ` && case "$lock" in *'"enabled":"Enabled"'*) checksum=--checksum=MD5 ;; *) checksum= ;; esac` +
    ` && (${script} | mc pipe $checksum ${escapeshellarg(destination)} >/dev/null 2>${log}` +
    // PHP's '\r' in single quotes: a backslash and an r, which awk reads as the carriage return.
    ` || { status=$?; awk -F ${escapeshellarg("\\r")} ${escapeshellarg("{ print $NF }")} ${log} >&2; exit $status; })` +
    ` && mc stat --json ${escapeshellarg(destination)}` +
    ` | sed -n ${escapeshellarg("s/.*\"size\":\\([0-9][0-9]*\\).*/\\1/p")}`;
  return `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg(stream)}`;
}

/** uploadToS3()'s helper: a leftover removed, the helper started with the archive mounted read-only. */
export function uploadHelperCommands(container: string, s3: Pick<BackupStorageRow, "region" | "skip_tls_verification">, backupLocation: string, image: string): string[] {
  return [
    `docker rm -f ${escapeshellarg(container)} >/dev/null 2>&1 || true`,
    `docker run -d --name ${escapeshellarg(container)} --rm ${minioClientEnvOptions(s3.region, s3.skip_tls_verification)} ${dockerReadOnlyFileMountOption(backupLocation, backupLocation)} ${escapeshellarg(image)}`,
  ];
}

/** uploadToS3()'s `mc cp` of the archive into temporary/<bucket><backup folder>/. */
export const uploadCommand = (container: string, size: number, backupLocation: string, bucket: string | null, backupDir: string): string =>
  `docker exec ${minioClientPartSizeOption(size)} ${escapeshellarg(container)} mc cp ${escapeshellarg(backupLocation)} ${escapeshellarg(`temporary/${bucket ?? ""}${backupDir}/`)}`;

/** recoverContainers()'s read of the state file. */
export const readStateFileCommand = (stateFile: string): string => `cat ${escapeshellarg(stateFile)} 2>/dev/null || true`;

/** recoverContainers()'s script: every container that still exists started; those that fail kept for the next attempt. */
export function recoverContainersCommand(stateFile: string): string {
  const remaining = `${stateFile}.remaining`;
  const script =
    `status=0; : > ${escapeshellarg(remaining)}; ` +
    `if [ -f ${escapeshellarg(stateFile)} ]; then while IFS= read -r container; do ` +
    `[ -z "$container" ] && continue; running=$(docker inspect --format '{{.State.Running}}' "$container" 2>&1) ` +
    `|| { case "$running" in *"o such object"*|*"o such container"*) continue ;; esac; ` +
    `echo "$container" >> ${escapeshellarg(remaining)}; status=1; continue; }; ` +
    `if [ "$running" != true ] && ! docker start "$container" >/dev/null; then echo "$container" >> ` +
    `${escapeshellarg(remaining)}; status=1; fi; done < ${escapeshellarg(stateFile)}; fi; ` +
    `if [ -s ${escapeshellarg(remaining)} ]; then mv ${escapeshellarg(remaining)} ${escapeshellarg(stateFile)}` +
    `; else rm -f ${escapeshellarg(stateFile)} ${escapeshellarg(remaining)}; fi; exit $status`;
  return `sh -c ${escapeshellarg(script)}`;
}

// ── the schedule's target ───────────────────────────────────────────────────

/** targetType() */
export const targetType = (b: Pick<VolumeBackupForRunRow, "target_kind">): string => (b.target_kind === "directory" ? "Directory" : "Volume");
/** targetName() */
export const targetName = (b: Pick<VolumeBackupForRunRow, "target_kind" | "target_name">): string => (b.target_kind === null ? "Unknown storage" : (b.target_name ?? ""));

/** sourcePath(): a volume's host path or name; a directory's path, a relative one under the resource's workdir(). */
export function sourcePath(b: Pick<VolumeBackupForRunRow, "target_kind" | "target_name" | "host_path" | "is_directory" | "workdir">): string {
  if (b.target_kind === "volume") return b.host_path !== null && b.host_path.trim() !== "" ? b.host_path : (b.target_name ?? "");
  if (b.target_kind !== "directory" || !b.is_directory) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.notDirectory);
  const path = b.target_name ?? "";
  if (path.startsWith(".")) {
    if (!b.workdir) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.noWorkdir);
    return b.workdir + path.slice(path.indexOf(".") + 1);
  }
  return path;
}

/** resourceUrl(): base_url() and the path of the resource's link() (a service's part links to its service). */
export function resourceUrl(ctx: PayloadContext, b: Pick<VolumeBackupForRunRow, "link_kind" | "link_uuid" | "project_uuid" | "environment_uuid">): string | null {
  if (!b.link_kind || !b.link_uuid || !b.project_uuid || !b.environment_uuid) return null;
  return `${ctx.baseUrl.replace(/\/+$/, "")}/project/${b.project_uuid}/environment/${b.environment_uuid}/${b.link_kind}/${b.link_uuid}`;
}

/** The notifications' view of the schedule. */
export function volumeBackupData(ctx: PayloadContext, b: VolumeBackupForRunRow): VolumeBackupData {
  return { uuid: b.uuid, frequency: b.frequency, missing_backup_notification_days: Number(b.missing_backup_notification_days), resourceName: b.resource_name, targetType: targetType(b), targetName: targetName(b), resourceUrl: resourceUrl(ctx, b) };
}

/** executionsOutsideRetention(): newest first; the amount, the days before now, and the storage limit (keeping the newest). */
export function volumeExecutionsOutsideRetention(executions: readonly VolumeRetentionExecutionRow[], amount: number, days: number, maxStorageGb: number, now: Date): VolumeRetentionExecutionRow[] {
  if (amount === 0 && days === 0 && maxStorageGb === 0) return [];
  const out: VolumeRetentionExecutionRow[] = [];
  if (amount > 0) out.push(...executions.slice(amount));
  if (days > 0) {
    const oldest = now.getTime() - days * 86_400_000;
    out.push(...executions.filter((x) => new Date(x.created_at).getTime() < oldest));
  }
  if (maxStorageGb > 0) {
    const max = maxStorageGb * 1024 ** 3;
    let total = 0;
    for (const [i, x] of executions.entries()) {
      total += Math.trunc(Number(x.size ?? 0));
      if (i > 0 && total > max) {
        out.push(...executions.slice(i));
        break;
      }
    }
  }
  const seen = new Set<string>();
  return out.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
}

const hasRetentionLimits = (amount: number, days: number, maxGb: number): boolean => amount > 0 || days > 0 || maxGb > 0;

// ── the job ─────────────────────────────────────────────────────────────────

/** The parameters of a volume backup run (an instance of the deployment Workflow). */
export interface VolumeBackupJobParams {
  orgId: string;
  /** The schedule's uuid. */
  volumeBackup: string;
  /** "scheduled" (the cron) or "manual" (Back up now, /api/v1's run). */
  trigger: "scheduled" | "manual";
}

/** The parameters of a recovery (VolumeBackupRecoveryJob). */
export interface VolumeBackupRecoveryJobParams {
  orgId: string;
  /** The execution's uuid. */
  volumeBackupRecovery: string;
}

export const isVolumeBackupJob = (params: object): params is VolumeBackupJobParams => typeof (params as { volumeBackup?: unknown }).volumeBackup === "string";
export const isVolumeBackupRecoveryJob = (params: object): params is VolumeBackupRecoveryJobParams => typeof (params as { volumeBackupRecovery?: unknown }).volumeBackupRecovery === "string";

/** The Workflow instance's id: per occurrence for the cron (a cycle starts it once), per moment for a manual run. */
export function volumeBackupJobInstanceId(backupUuid: string, at: Date, trigger: VolumeBackupJobParams["trigger"]): string {
  return trigger === "scheduled" ? `volume-backup-${backupUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}` : `volume-backup-${backupUuid}-now-${at.getTime().toString(36)}`;
}

/** VolumeBackupRecoveryJob::dispatchCacheKey(): one instance per execution and 5-minute interval (the cron), or per moment (Retry). */
export function volumeBackupRecoveryInstanceId(executionUuid: string, at: Date, manual: boolean): string {
  return manual ? `volume-backup-recovery-${executionUuid}-now-${at.getTime().toString(36)}` : `volume-backup-recovery-${executionUuid}-${Math.floor(at.getTime() / 300_000).toString(36)}`;
}

type WorkflowBinding = { create(options: { id: string; params: VolumeBackupJobParams | VolumeBackupRecoveryJobParams }): Promise<unknown> };

/** VolumeBackupJob::dispatch($backup) now. */
export async function dispatchVolumeBackupJob(env: { DEPLOYMENT_WORKFLOW?: WorkflowBinding }, params: VolumeBackupJobParams, at: Date = new Date()): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: volumeBackupJobInstanceId(params.volumeBackup, at, params.trigger), params });
}

/** VolumeBackupRecoveryJob::dispatch($execution). */
export async function dispatchVolumeBackupRecovery(env: { DEPLOYMENT_WORKFLOW?: WorkflowBinding }, orgId: string, executionUuid: string, manual: boolean, at: Date = new Date()): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: volumeBackupRecoveryInstanceId(executionUuid, at, manual), params: { orgId, volumeBackupRecovery: executionUuid } });
}

export interface VolumeBackupSteps {
  do(name: string, fn: () => Promise<string>, timeoutSeconds?: number): Promise<string>;
}

export interface VolumeBackupJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  ctx: PayloadContext;
  notify(orgId: string, notification: Notification): Promise<void>;
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  /** VolumeBackupRecoveryJob::dispatch() of an execution whose recovery failed. */
  dispatchRecovery?(orgId: string, executionUuid: string): Promise<void>;
  s3Http?: S3Http;
  /**
   * DP-234: S3Storage::testConnection()'s check of the endpoint and listing — the endpoint and bucket rules (through DNS
   * over HTTPS), then ListObjectsV2 with the path-style fallback; answers the style that worked or throws
   * S3ConnectionError. Replaceable for tests (their fake storage is on localhost, which the endpoint rules refuse).
   */
  testConnection?: (storage: BackupStorageRow) => Promise<{ usePathStyleEndpoint: boolean }>;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  helperImage?: string;
}

/** What prepare answers: nothing secret. */
interface Prepared {
  run: boolean;
  error?: string;
  executionId?: string;
  executionUuid?: string;
  backupLocation?: string;
  backupDirectory?: string;
  token?: string;
  timeout?: number;
}

/** What the backup step answers. */
interface Outcome {
  ok: boolean;
  warning: string | null;
  uploadFailed: boolean;
  /** The failure's message (redacted), for failed(). */
  error?: string;
}

export interface VolumeBackupJobResult {
  ran: boolean;
  ok: boolean;
}

async function inOrg<T>(deps: Pick<VolumeBackupJobDeps, "db">, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const now = (deps: Pick<VolumeBackupJobDeps, "now">) => deps.now?.() ?? new Date();
const stamp = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const exitCodeOf = (e: unknown): number => (e instanceof RemoteProcessError ? e.exitCode : 0);

type Remote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;
const remoteOf =
  (fetcher: ExecutorFetch, conn: ExecutorConn): Remote =>
  (commands, throwError, timeout) =>
    instantRemoteProcess(fetcher, conn, commands, timeout === undefined ? { throwError } : { throwError, timeout });

/** The schedule, its server's connection and its compression setting, read in one transaction. */
interface Loaded {
  backup: VolumeBackupForRunRow;
  server: { uuid: string; remote: Remote } | null;
  cpuPercentage: number;
}

async function load(deps: VolumeBackupJobDeps, orgId: string, backupUuid: string): Promise<Loaded | null> {
  return inOrg(deps, orgId, async (tx) => {
    const backup = await findVolumeBackupForRun(tx, backupUuid);
    if (!backup) return null;
    const connection = backup.server_id === null ? null : await loadServerConnection(tx, orgId, deps.secret, backup.server_id);
    const cpu = backup.server_id === null ? null : await serverBackupCompressionPercentage(tx, backup.server_id);
    return { backup, server: connection ? { uuid: connection.serverUuid, remote: remoteOf(deps.executorFetch(connection.serverUuid), connection.conn) } : null, cpuPercentage: compressionCpuPercentage(cpu) };
  });
}

/** A destination with its key and secret decrypted, and (DP-325) an SFTP storage's login key. */
type DecryptedStorage = BackupStorageRow & { privateKeyPem?: string | null };

async function decryptStorage(tx: SqlExecutor, deps: VolumeBackupJobDeps, orgId: string, s: BackupStorageRow): Promise<DecryptedStorage> {
  return {
    ...s,
    key: await columnCipher(tx, orgId, deps.secret, "s3_storages.key").decrypt(s.key),
    secret: await columnCipher(tx, orgId, deps.secret, "s3_storages.secret").decrypt(s.secret),
    privateKeyPem: await sftpPrivateKeyPem(tx, orgId, deps.secret, s),
  };
}

/** DP-325: an SFTP, FTPS or WebDAV destination as rclone reads it. */
const rcloneStorage = (s: DecryptedStorage): RcloneStorage => ({ type: s.type as RcloneStorageType, endpoint: s.endpoint ?? "", key: s.key, secret: s.secret, sftpHostKey: s.sftp_host_key ?? null, privateKeyPem: s.privateKeyPem ?? null });

async function destinations(deps: VolumeBackupJobDeps, orgId: string, backupId: string): Promise<DecryptedStorage[]> {
  return inOrg(deps, orgId, async (tx) => {
    const out: DecryptedStorage[] = [];
    for (const s of await selectedVolumeBackupStorages(tx, backupId)) out.push(await decryptStorage(tx, deps, orgId, s));
    return out;
  });
}

/** redact(): every destination's key and secret. */
function redactor(storages: readonly { key: string; secret: string }[]): (text: string) => string {
  const locked = storages.flatMap((s) => [s.key, s.secret]).filter((s) => s !== "");
  return (text) => redactSensitiveText(text, [], locked);
}

const s3Connection = (s: BackupStorageRow) => ({ endpoint: s.endpoint, bucket: s.bucket, region: s.region, key: s.key, secret: s.secret, usePathStyleEndpoint: s.use_path_style_endpoint, skipTlsVerification: s.skip_tls_verification });

/**
 * Team::notify(): nothing without a channel for the event; a throttled notification claims its row first and gives it
 * back when sending fails. A failure to notify never changes the backup.
 */
async function teamNotify(deps: VolumeBackupJobDeps, orgId: string, event: string, input: NotificationInput, throttle?: { subjectId: string; notification: string }): Promise<boolean> {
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

/** The step before the work: the lock, the execution, its replicas and its file name. */
async function prepare(deps: VolumeBackupJobDeps, params: VolumeBackupJobParams): Promise<Prepared> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.volumeBackup);
  if (!l) return { run: false };
  if (!l.server || l.backup.target_kind === null || l.backup.resource_type === null) return { run: false, error: VOLUME_BACKUP_JOB_MESSAGES.gone };
  const b = l.backup;
  const timeout = Number(b.timeout ?? VOLUME_BACKUP_DEFAULT_TIMEOUT) || VOLUME_BACKUP_DEFAULT_TIMEOUT;
  // WithoutOverlapping('volume-backup-<id>')->shared()->expireAfter($timeout + 60)->dontRelease()
  const token = newPublicId(32);
  if (!(await inOrg(deps, orgId, (tx) => acquireCacheLock(tx, orgId, volumeBackupLockKey(b.id), token, timeout + 60)))) return { run: false };
  const storages = b.save_s3 ? await inOrg(deps, orgId, (tx) => selectedVolumeBackupStorages(tx, b.id)) : [];
  const uuid = newPublicId();
  const directory = volumeBackupDirectory(teamDirectory("team", orgPublicId(orgId)), b.target_uuid ?? "");
  const location = `${directory}/${volumeBackupFilename(targetType(b), targetName(b), Math.floor(now(deps).getTime() / 1000))}`;
  const executionId = await inOrg(deps, orgId, async (tx) => {
    const id = await insertVolumeBackupExecution(tx, { orgId, backupId: b.id, uuid, s3StorageId: storages[0]?.id ?? null, storageIds: storages.map((s) => s.id), createdAt: stamp(now(deps)) });
    await updateVolumeBackupExecution(tx, id, { filename: location });
    return id;
  });
  return { run: true, executionId, executionUuid: uuid, backupLocation: location, backupDirectory: directory, token, timeout };
}

/** handle()'s body to its `finally`, for one execution. */
async function backup(deps: VolumeBackupJobDeps, params: VolumeBackupJobParams, p: Required<Omit<Prepared, "error">>): Promise<Outcome> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.volumeBackup);
  if (!l || !l.server) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.gone);
  const b = l.backup;
  const remote = l.server.remote;
  const storages = b.save_s3 ? await destinations(deps, orgId, b.id) : [];
  const redact = redactor(storages);
  const update = (changes: Parameters<typeof updateVolumeBackupExecution>[2]) => inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, p.executionId, changes));
  const location = p.backupLocation;
  const first = storages[0];
  // Streaming writes no local archive, so it can upload to one destination only; a curl upload needs the size first.
  const streamToS3 = b.disable_local_backup && storages.length === 1 && first!.type === "s3" && !usesCurlTransfer(first!.type, first!.endpoint);
  const helperImage = deps.helperImage ?? `${DEFAULT_ENGINE_CONFIG.helperImage}:${DEFAULT_ENGINE_CONFIG.helperVersion}`;
  const container = `volume-backup-${p.executionUuid}`;
  let warning: string | null = null;
  let uploadFailed = false;
  try {
    const source = sourcePath(b);
    const verify = verifySourceCommand(source, b.target_kind === "volume" && (b.host_path === null || b.host_path.trim() === ""));
    const script = archiveScript(l.cpuPercentage);
    let archive: string;
    if (streamToS3) {
      await update({ local_storage_deleted: true });
      // DP-234: $streamS3->testConnection(shouldSave: true) before the stream.
      await testStorageConnection(deps, orgId, first!);
      archive = streamToS3Command(first!.bucket, script, location, container);
      await update({ s3_cleanup_pending: true });
    } else {
      archive = localArchiveCommand(container, source, helperImage, script, location);
    }
    if (b.stop_during_backup) {
      const containers = containerIds((await remote([containersUsingVolumeCommand(source)], true)).output);
      if (containers.length > 0) {
        await update({ stop_recovery_pending: true });
        archive = archiveWithStoppedContainers(archive, containers, recoveryStateFile(p.executionUuid));
      }
    }
    let archiveOutput: string | null;
    try {
      if (streamToS3) {
        await remote(streamHelperCommands(verify, container, first!, source, helperImage), true, p.timeout);
        await remote([withStdin(aliasCommand(container, first!), `${first!.key}\n${first!.secret}\n`)], true);
      }
      archiveOutput = (await remote(streamToS3 ? [verify, archive] : [verify, `mkdir -p ${escapeshellarg(p.backupDirectory)}`, archive], true, p.timeout)).output;
    } finally {
      if (streamToS3) await remote([`docker rm -f ${escapeshellarg(container)} >/dev/null 2>&1 || true`], false).catch(() => undefined);
    }
    await update({ stop_container_ids: null, stop_recovery_pending: false });
    const size = streamToS3
      ? Number.parseInt(String(archiveOutput ?? "").trim().split("\n").pop() ?? "0", 10) || 0
      : Number.parseInt((await remote([`du -b ${escapeshellarg(location)} | cut -f1`], true)).output ?? "0", 10) || 0;
    if (size <= 0) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.empty);

    let s3CleanupPending = false;
    let localStorageDeleted = streamToS3;
    if (streamToS3) {
      await inOrg(deps, orgId, async (tx) => {
        await updateVolumeBackupReplicasOf(tx, p.executionId, { s3_uploaded: true });
        await refreshVolumeBackupS3Summary(tx, p.executionId);
        await updateVolumeBackupExecution(tx, p.executionId, { s3_cleanup_pending: false });
      });
    } else if (b.save_s3 && storages.length === 0) {
      uploadFailed = true;
      warning = `${VOLUME_BACKUP_JOB_MESSAGES.uploadFailed}${VOLUME_BACKUP_JOB_MESSAGES.storageGone}`;
    } else if (b.save_s3) {
      s3CleanupPending = true;
      await update({ s3_cleanup_pending: true });
      const errors = await uploadToDestinations(deps, orgId, p, remote, storages, size, helperImage, redact);
      const uploaded = errors.length === 0;
      if (uploaded) s3CleanupPending = false;
      else {
        uploadFailed = true;
        warning = `${VOLUME_BACKUP_JOB_MESSAGES.uploadFailed}${errors.join(" ")}`;
        try {
          await cleanupS3Upload(deps, orgId, p.executionId);
          s3CleanupPending = false;
        } catch (e) {
          await deps.dispatchRecovery?.(orgId, p.executionUuid).catch(() => undefined);
          warning += `${VOLUME_BACKUP_JOB_MESSAGES.cleanupFailed}${message(e)}`;
        }
      }
      if (uploaded && b.disable_local_backup) {
        try {
          await deleteBackupsLocally(remote, [location], true);
          localStorageDeleted = true;
        } catch (e) {
          warning = `${VOLUME_BACKUP_JOB_MESSAGES.localNotDeleted}${message(e)}`;
        }
      }
    }
    warning = warning === null ? null : redact(warning);
    await update({ status: "success", message: warning, size, filename: location, s3_cleanup_pending: s3CleanupPending, local_storage_deleted: localStorageDeleted });
    // removeExpiredBackups(): a failing cleanup is only logged.
    await removeExpiredBackups(deps, orgId, l).catch(() => undefined);
  } catch (e) {
    let recoveryError = await recoverIncompleteBackup(deps, orgId, p.executionUuid);
    let archiveDeleted = streamToS3;
    let failure = message(e);
    if (streamToS3) failure = VOLUME_BACKUP_JOB_MESSAGES.streamFailed(failure);
    if (!streamToS3) {
      try {
        await deleteBackupsLocally(remote, [location], true);
        archiveDeleted = true;
      } catch (cleanup) {
        recoveryError += `${VOLUME_BACKUP_JOB_MESSAGES.archiveCleanupFailed}${message(cleanup)}`;
      }
    }
    const pending = await inOrg(deps, orgId, async (tx) => {
      await updateVolumeBackupReplicasOf(tx, p.executionId, { s3_uploaded: false }, true);
      await refreshVolumeBackupS3Summary(tx, p.executionId);
      return volumeBackupExecutionCleanupPending(tx, p.executionId);
    });
    await update({
      status: "failed",
      message: redact(failure + recoveryError),
      filename: streamToS3 ? (pending ? location : null) : archiveDeleted && !pending ? null : location,
      local_storage_deleted: archiveDeleted,
      finishedAt: stamp(now(deps)),
    });
    return { ok: false, warning: null, uploadFailed: false, error: redact(failure) };
  }
  await update({ finishedAt: stamp(now(deps)) });
  return { ok: true, warning, uploadFailed };
}

/** uploadToDestinations(): each replica uploaded, its result recorded; one error per failed destination. */
async function uploadToDestinations(deps: VolumeBackupJobDeps, orgId: string, p: Required<Omit<Prepared, "error">>, remote: Remote, storages: readonly DecryptedStorage[], size: number, helperImage: string, redact: (t: string) => string): Promise<string[]> {
  const errors: string[] = [];
  const replicas = await inOrg(deps, orgId, (tx) => volumeBackupReplicas(tx, p.executionId));
  for (const r of replicas) {
    const storage = storages.find((s) => s.id === r.s3_storage_id) ?? null;
    try {
      if (!storage) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.storageGone);
      await uploadToS3(deps, orgId, remote, storage, p, size, helperImage);
      await inOrg(deps, orgId, (tx) => updateVolumeBackupReplica(tx, r.id, { s3_uploaded: true, message: null }));
    } catch (e) {
      const text = redact(message(e));
      await inOrg(deps, orgId, (tx) => updateVolumeBackupReplica(tx, r.id, { s3_uploaded: false, message: text }));
      errors.push(`${storage?.name ?? r.storage_name ?? "Deleted storage"}: ${text}`);
    }
  }
  await inOrg(deps, orgId, (tx) => refreshVolumeBackupS3Summary(tx, p.executionId));
  return errors;
}

/**
 * DP-234: $s3->testConnection(shouldSave: true) before an upload or a stream — the storage usable again (and its URL
 * style saved) when the listing works; marked unusable and the error thrown when it does not. Coolify's email to the
 * team about an unusable storage is not sent (Freeploy's notifications have no storage alert), so unusable_email_sent
 * stays as it is. Only what changed is written, as Eloquent's save() of dirty attributes.
 */
async function testStorageConnection(deps: VolumeBackupJobDeps, orgId: string, s3: BackupStorageRow): Promise<void> {
  const test =
    deps.testConnection ??
    ((storage: BackupStorageRow) =>
      testS3Connection(
        { endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.use_path_style_endpoint },
        dohResolver,
        { http: deps.s3Http ?? s3Fetch, ...(deps.now ? { now: deps.now } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) },
      ));
  try {
    const tested = await test(s3);
    await saveStorageStatus(deps, orgId, s3.id, { use_path_style_endpoint: tested.usePathStyleEndpoint, is_usable: true, unusable_email_sent: false });
    s3.use_path_style_endpoint = tested.usePathStyleEndpoint;
  } catch (e) {
    if (e instanceof S3ConnectionError) await saveStorageStatus(deps, orgId, s3.id, { is_usable: false });
    throw e;
  }
}

/** testConnection()'s $this->save() in its finally: the attributes that changed, and updated_at only then. */
async function saveStorageStatus(deps: VolumeBackupJobDeps, orgId: string, id: string, wanted: { use_path_style_endpoint?: boolean; is_usable: boolean; unusable_email_sent?: boolean }): Promise<void> {
  await inOrg(deps, orgId, async (tx) => {
    const r = await tx.execute<{ use_path_style_endpoint: boolean; is_usable: boolean; unusable_email_sent: boolean }>("SELECT use_path_style_endpoint, is_usable, unusable_email_sent FROM deploy.s3_storages WHERE id = $1", [id]);
    const current = r.rows[0];
    if (!current) return;
    const dirty = Object.fromEntries(Object.entries(wanted).filter(([k, v]) => current[k as keyof typeof current] !== v));
    await updateS3StorageColumns(tx, id, dirty);
  });
}

/** uploadToS3(): the helper with the archive mounted, the alias (or curl's config), `mc cp` with its retries, the helper removed. */
async function uploadToS3(deps: VolumeBackupJobDeps, orgId: string, remote: Remote, s3: DecryptedStorage, p: Required<Omit<Prepared, "error">>, size: number, helperImage: string): Promise<void> {
  if (s3.type !== "s3") {
    // DP-325: RcloneTransfer, as Coolify's uploadToS3() does for these storages: the archive mounted read-only at its
    // own path and uploaded to that path below the storage's base; the container removed afterwards. Coolify's
    // testConnection() before it runs on its own host; here rclone's host_keys pins the saved SFTP host key instead.
    const storage = rcloneStorage(s3);
    const container = `volume-upload-${p.executionUuid}`;
    try {
      await startRclone(remote, storage, container, { files: { [p.backupLocation]: p.backupLocation }, timeout: p.timeout });
      await rcloneUpload(remote, storage, container, p.backupLocation, p.backupLocation, p.timeout);
    } finally {
      await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
    }
    return;
  }
  // DP-234: $s3->testConnection(shouldSave: true) first.
  await testStorageConnection(deps, orgId, s3);
  const container = `volume-upload-${p.executionUuid}`;
  try {
    await remote(uploadHelperCommands(container, s3, p.backupLocation, helperImage), true, p.timeout);
    let upload: string;
    if (usesCurlTransfer(s3.type, s3.endpoint)) {
      const key = `${p.backupDirectory.replace(/^\/+/, "")}/${p.backupLocation.slice(p.backupLocation.lastIndexOf("/") + 1)}`;
      const transfer = await prepareCurlUpload(s3Connection(s3), container, p.backupLocation, key, now(deps));
      await remote([withStdin(transfer.write.command, transfer.write.stdin)], true);
      upload = transfer.command;
    } else {
      await remote([withStdin(aliasCommand(container, s3), `${s3.key}\n${s3.secret}\n`)], true);
      upload = uploadCommand(container, size, p.backupLocation, s3.bucket, p.backupDirectory);
    }
    // retryMinioClientUpload(): twice more after 10 and 30 seconds, not after a timeout.
    for (let attempt = 0; ; attempt++) {
      try {
        await remote([upload], true, p.timeout);
        break;
      } catch (e) {
        if (attempt >= UPLOAD_RETRY_DELAYS_MS.length || exitCodeOf(e) === TIMEOUT_EXIT_CODE) throw e;
        await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(UPLOAD_RETRY_DELAYS_MS[attempt]!);
      }
    }
  } finally {
    await remote([`docker rm -f ${escapeshellarg(container)}`], false).catch(() => undefined);
  }
}

/** removeExpiredBackups(): local archives, then each destination's copies, outside the retention; then the executions with nothing left. */
async function removeExpiredBackups(deps: VolumeBackupJobDeps, orgId: string, l: Loaded): Promise<void> {
  const b = l.backup;
  const at = now(deps);
  const num = (v: unknown) => Number(v ?? 0) || 0;
  if (hasRetentionLimits(num(b.retention_amount_locally), num(b.retention_days_locally), num(b.retention_max_storage_locally))) {
    const executions = await inOrg(deps, orgId, (tx) => localVolumeBackupExecutions(tx, b.id));
    const outside = volumeExecutionsOutsideRetention(executions, num(b.retention_amount_locally), num(b.retention_days_locally), num(b.retention_max_storage_locally), at);
    const files = outside.map((x) => x.filename).filter((f): f is string => f !== null && f !== "");
    if (files.length > 0) {
      if (!l.server) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.gone);
      await deleteBackupsLocally(l.server.remote, files, true);
      await inOrg(deps, orgId, (tx) => markVolumeBackupExecutionsLocalDeleted(tx, outside.map((x) => x.id)));
    }
  }
  if (b.save_s3 && hasRetentionLimits(num(b.retention_amount_s3), num(b.retention_days_s3), num(b.retention_max_storage_s3))) {
    const copies = await inOrg(deps, orgId, (tx) => liveVolumeBackupReplicas(tx, b.id));
    // Each destination keeps its own copies within the same retention settings.
    for (const storageId of [...new Set(copies.map((c) => c.s3_storage_id))]) {
      const onStorage = copies.filter((c) => c.s3_storage_id === storageId);
      const executions = [...new Map(copies.filter((c) => onStorage.some((o) => o.id === c.id)).map((c) => [c.id, c] as const)).values()];
      const outside = volumeExecutionsOutsideRetention(executions, num(b.retention_amount_s3), num(b.retention_days_s3), num(b.retention_max_storage_s3), at);
      if (outside.length === 0) continue;
      const replicas = outside.map((x) => onStorage.find((c) => c.id === x.id)!.replica_id);
      if (!onStorage[0]!.storage_exists) {
        await inOrg(deps, orgId, (tx) => markVolumeBackupReplicasDeleted(tx, replicas));
        continue;
      }
      const files = outside.map((x) => x.filename).filter((f): f is string => f !== null && f !== "");
      if (files.length > 0) {
        const storage = await inOrg(deps, orgId, async (tx) => {
          const row = await backupStorageById(tx, storageId);
          return row ? decryptStorage(tx, deps, orgId, row) : null;
        });
        if (storage && storage.type !== "s3") {
          // DP-325: deleteBackupsFromFileStorage() with rclone on the schedule's server; without one the copies stay.
          if (!l.server) continue;
          await deleteRcloneFiles(l.server.remote, rcloneStorage(storage), files);
        } else if (storage) await deleteS3Objects(s3Connection(storage), files, deps.s3Http, deps.now);
      }
      await inOrg(deps, orgId, (tx) => markVolumeBackupReplicasDeleted(tx, replicas));
    }
  }
  await inOrg(deps, orgId, (tx) => deleteVolumeBackupExecutionsWithoutCopies(tx, b.id));
}

// ── VolumeBackupRecoveryJob ─────────────────────────────────────────────────

interface RecoveryFailure {
  category: string;
  error: unknown;
}

/** categorizeContainerFailure() */
function containerFailureCategory(e: unknown): string {
  if (exitCodeOf(e) === 255) return RECOVERY_CATEGORY.unreachable;
  const text = message(e).toLowerCase();
  if (UNREACHABLE_PATTERNS.some((p) => text.includes(p))) return RECOVERY_CATEGORY.unreachable;
  return e instanceof RemoteProcessError || e instanceof Error ? RECOVERY_CATEGORY.remoteCommand : RECOVERY_CATEGORY.unknown;
}

/** skipRecovery(): a recovery that cannot succeed is cleared, its reason appended to the message. */
async function skipRecovery(deps: VolumeBackupJobDeps, orgId: string, executionUuid: string, changes: Parameters<typeof updateVolumeBackupExecution>[2], reason: string): Promise<void> {
  await inOrg(deps, orgId, async (tx) => {
    const x = await findVolumeBackupExecutionForRun(tx, executionUuid);
    if (!x) return;
    await updateVolumeBackupExecution(tx, x.id, { ...changes, message: `${x.message ?? ""} ${reason}`.trim() });
  });
}

/** recoverContainers(): the state file read, the containers started, the state cleared. */
async function recoverContainers(deps: VolumeBackupJobDeps, orgId: string, executionUuid: string, backupUuid: string): Promise<void> {
  const l = await load(deps, orgId, backupUuid);
  if (!l || !l.server || l.backup.resource_type === null) return skipRecovery(deps, orgId, executionUuid, { stop_container_ids: null, stop_recovery_pending: false }, VOLUME_BACKUP_JOB_MESSAGES.containersSkipped);
  const stateFile = recoveryStateFile(executionUuid);
  const containers = containerIds((await l.server.remote([readStateFileCommand(stateFile)], true)).output);
  const id = (await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, executionUuid)))!.id;
  await inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, id, { stop_container_ids: containers }));
  await l.server.remote([recoverContainersCommand(stateFile)], true);
  await inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, id, { stop_container_ids: null, stop_recovery_pending: false }));
}

/** cleanupS3Upload(): the partial upload deleted from every destination whose copy did not finish; the first failure rethrown. */
async function cleanupS3Upload(deps: VolumeBackupJobDeps, orgId: string, executionId: string): Promise<void> {
  const { replicas, execution } = await inOrg(deps, orgId, async (tx) => {
    const r = await unfinishedVolumeBackupReplicas(tx, executionId);
    const x = (
      await tx.execute<{ uuid: string; filename: string | null; backup_uuid: string | null }>(
        "SELECT x.uuid, x.filename, b.uuid AS backup_uuid FROM deploy.scheduled_volume_backup_executions x LEFT JOIN deploy.scheduled_volume_backups b ON b.id = x.scheduled_volume_backup_id WHERE x.id = $1",
        [executionId],
      )
    ).rows[0];
    return { replicas: r, execution: x };
  });
  if (!execution) return;
  if (replicas.length === 0 || !execution.filename) return skipRecovery(deps, orgId, execution.uuid, { s3_cleanup_pending: false }, VOLUME_BACKUP_JOB_MESSAGES.s3Skipped);
  let failure: unknown = null;
  for (const r of replicas) {
    try {
      if (r.storage_exists && r.s3_storage_id) {
        const storage = await inOrg(deps, orgId, async (tx) => decryptStorage(tx, deps, orgId, (await backupStorageById(tx, r.s3_storage_id!))!));
        if (storage.type !== "s3") {
          // DP-325: the partial upload on an SFTP, FTPS or WebDAV storage, with rclone on the schedule's server.
          const server = execution.backup_uuid === null ? null : (await load(deps, orgId, execution.backup_uuid))?.server;
          if (!server) throw new Error(VOLUME_BACKUP_JOB_MESSAGES.gone);
          await deleteRcloneFiles(server.remote, rcloneStorage(storage), [execution.filename]);
        } else await deleteS3Objects(s3Connection(storage), [execution.filename], deps.s3Http, deps.now);
      }
      await inOrg(deps, orgId, (tx) => updateVolumeBackupReplica(tx, r.id, { s3_storage_deleted: true }));
    } catch (e) {
      failure ??= e;
    }
  }
  await inOrg(deps, orgId, (tx) => refreshVolumeBackupS3Summary(tx, executionId));
  if (failure) throw failure;
  await inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, executionId, { s3_cleanup_pending: false }));
}

/** runRecoverySteps(): the containers first, then the partial S3 upload; each runs even when the other fails. */
async function runRecoverySteps(deps: VolumeBackupJobDeps, orgId: string, executionUuid: string): Promise<RecoveryFailure | null> {
  const x = await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, executionUuid));
  if (!x) return null;
  let failure: RecoveryFailure | null = null;
  if (x.stop_recovery_pending) {
    try {
      await recoverContainers(deps, orgId, executionUuid, x.backup_uuid);
    } catch (e) {
      failure = { category: containerFailureCategory(e), error: e };
    }
  }
  if (x.s3_cleanup_pending) {
    try {
      await cleanupS3Upload(deps, orgId, x.id);
    } catch (e) {
      // categorizeS3Failure(): the S3 error codes; Freeploy's DeleteObject reports none.
      failure ??= { category: RECOVERY_CATEGORY.unknown, error: e };
    }
  }
  return failure;
}

/** recoverIncompleteBackup(): the recovery now, else queued, with its message. */
async function recoverIncompleteBackup(deps: VolumeBackupJobDeps, orgId: string, executionUuid: string): Promise<string> {
  const x = await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, executionUuid));
  if (!x || (!x.stop_recovery_pending && !x.s3_cleanup_pending)) return "";
  const failure = await runRecoverySteps(deps, orgId, executionUuid).catch((e: unknown) => ({ category: RECOVERY_CATEGORY.unknown, error: e }));
  if (!failure) return "";
  await deps.dispatchRecovery?.(orgId, executionUuid).catch(() => undefined);
  return `${VOLUME_BACKUP_JOB_MESSAGES.containerRecoveryFailed}${message(failure.error)}`;
}

/** VolumeBackupRecoveryJob::recoverWithBounds(): one attempt, its outcome recorded; RecoveryFailed when it newly needs attention. */
export async function recoverVolumeBackupExecution(deps: VolumeBackupJobDeps, orgId: string, executionUuid: string): Promise<{ recovered: boolean; category: string | null }> {
  const x = await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, executionUuid));
  if (!x || (!x.stop_recovery_pending && !x.s3_cleanup_pending) || x.recovery_needs_attention) return { recovered: false, category: null };
  const failure = await runRecoverySteps(deps, orgId, executionUuid).catch((e: unknown) => ({ category: RECOVERY_CATEGORY.unknown, error: e }));
  if (!failure) {
    await inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, x.id, { recoveryLastAttemptAt: null, recovery_error: null, recovery_needs_attention: false }));
    return { recovered: true, category: null };
  }
  const needsAttention = failure.category !== RECOVERY_CATEGORY.unreachable;
  const entered = await inOrg(deps, orgId, async (tx) => {
    const current = await findVolumeBackupExecutionForRun(tx, executionUuid);
    if (!current) return null;
    await updateVolumeBackupExecution(tx, current.id, { recoveryLastAttemptAt: new Date(now(deps)).toISOString(), recovery_error: failure.category, recovery_needs_attention: needsAttention });
    return needsAttention && !current.recovery_needs_attention;
  });
  if (entered) {
    const l = await load(deps, orgId, x.backup_uuid);
    const fresh = await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, executionUuid));
    await teamNotify(deps, orgId, "backup_failure", {
      class: "VolumeBackupRecoveryFailed",
      input: { execution: { uuid: executionUuid, recovery_error: failure.category, stop_recovery_pending: fresh?.stop_recovery_pending ?? x.stop_recovery_pending, backup: l ? volumeBackupData(deps.ctx, l.backup) : null } },
    });
  }
  return { recovered: false, category: failure.category };
}

/** failed(): the recovery again, the archive removed, the execution failed with the error, BackupFailed to the team. */
async function failed(deps: VolumeBackupJobDeps, params: VolumeBackupJobParams, prepared: Prepared, error: string | null): Promise<void> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.volumeBackup);
  if (!l) return;
  const storages = l.backup.save_s3 ? await destinations(deps, orgId, l.backup.id).catch(() => []) : [];
  const redact = redactor(storages);
  const x = prepared.executionUuid
    ? await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, prepared.executionUuid!))
    : await inOrg(deps, orgId, (tx) => latestRunningVolumeBackupExecution(tx, l.backup.id));
  const text = error ?? VOLUME_BACKUP_JOB_MESSAGES.terminated;
  if (x) {
    let recoveryError = await recoverIncompleteBackup(deps, orgId, x.uuid);
    const current = (await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, x.uuid))) ?? x;
    let filename = current.filename;
    let localStorageDeleted = current.local_storage_deleted;
    if (l.server && l.backup.resource_type !== null && filename) {
      try {
        await deleteBackupsLocally(l.server.remote, [filename], true);
        localStorageDeleted = true;
        if (!(await inOrg(deps, orgId, (tx) => volumeBackupExecutionCleanupPending(tx, x.id)))) filename = null;
      } catch (e) {
        recoveryError += `${VOLUME_BACKUP_JOB_MESSAGES.archiveCleanupFailed}${message(e)}`;
      }
    }
    await inOrg(deps, orgId, (tx) => updateVolumeBackupExecution(tx, x.id, { status: "failed", message: redact(text + recoveryError), finishedAt: stamp(now(deps)), filename, local_storage_deleted: localStorageDeleted }));
  }
  await teamNotify(deps, orgId, "backup_failure", { class: "VolumeBackupFailed", input: { backup: volumeBackupData(deps.ctx, l.backup), output: redact(text) } }, { subjectId: l.backup.id, notification: BACKUP_FAILED });
}

/** After handle(): BackupSuccess, then — without a warning — ScheduledJobRecovered once after a failure or a warning. */
async function notifySuccess(deps: VolumeBackupJobDeps, params: VolumeBackupJobParams, outcome: Outcome): Promise<void> {
  const { orgId } = params;
  const l = await load(deps, orgId, params.volumeBackup);
  if (!l) return;
  const data = volumeBackupData(deps.ctx, l.backup);
  await teamNotify(deps, orgId, outcome.warning ? "backup_failure" : "backup_success", { class: "VolumeBackupSuccess", input: { backup: data, warning: outcome.warning, uploadFailed: outcome.uploadFailed } }, outcome.warning ? { subjectId: l.backup.id, notification: BACKUP_SUCCESS } : undefined);
  if (outcome.warning !== null) return;
  const subject = { type: BACKUP_MORPH_CLASS, id: l.backup.id };
  const wasFailing = await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, BACKUP_FAILED));
  const hadWarning = await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, BACKUP_SUCCESS));
  if (!wasFailing && !hadWarning) return;
  await teamNotify(deps, orgId, "backup_failure", {
    class: "ScheduledJobRecovered",
    input: { failureEvent: "backup_failure", title: `Storage backup of ${data.targetType} ${data.targetName} works again.`, webhookEvent: "volume_backup_recovered", url: data.resourceUrl, webhookData: { backup_uuid: l.backup.uuid } },
  });
}

/** Runs one volume backup to its end, each part a step of the Workflow. */
export async function runVolumeBackupJob(steps: VolumeBackupSteps, deps: VolumeBackupJobDeps, params: VolumeBackupJobParams): Promise<VolumeBackupJobResult> {
  const prepared = JSON.parse(await steps.do("prepare", async () => JSON.stringify(await prepare(deps, params)))) as Prepared;
  if (prepared.error !== undefined) {
    // handle() threw before its execution: failed().
    await steps.do("failed", async () => (await failed(deps, params, prepared, prepared.error!), "null"));
    return { ran: false, ok: false };
  }
  if (!prepared.run) return { ran: false, ok: false };
  const full = prepared as Required<Omit<Prepared, "error">>;
  try {
    let outcome: Outcome;
    try {
      outcome = JSON.parse(await steps.do("backup", async () => JSON.stringify(await backup(deps, params, full)), full.timeout + 600)) as Outcome;
    } catch (e) {
      // The step itself failed (the database, the executor's session): failed() with its message.
      outcome = { ok: false, warning: null, uploadFailed: false, error: message(e) };
    }
    if (!outcome.ok) {
      await steps.do("failed", async () => (await failed(deps, params, prepared, outcome.error ?? null), "null"));
      return { ran: true, ok: false };
    }
    await steps.do("notify", async () => (await notifySuccess(deps, params, outcome), "null"));
    return { ran: true, ok: true };
  } finally {
    await steps.do("release", async () => JSON.stringify(await inOrg(deps, params.orgId, async (tx) => {
      const b = await findVolumeBackupForRun(tx, params.volumeBackup);
      if (b) await releaseCacheLock(tx, volumeBackupLockKey(b.id), full.token);
      return null;
    })));
  }
}

/** VolumeBackupRecoveryJob as its own Workflow instance: the schedule's lock for 300 s, one attempt, the lock released. */
export async function runVolumeBackupRecoveryJob(steps: VolumeBackupSteps, deps: VolumeBackupJobDeps, params: VolumeBackupRecoveryJobParams): Promise<{ recovered: boolean; category: string | null }> {
  return JSON.parse(
    await steps.do("recover", async () => {
      const { orgId } = params;
      const x = await inOrg(deps, orgId, (tx) => findVolumeBackupExecutionForRun(tx, params.volumeBackupRecovery));
      if (!x) return JSON.stringify({ recovered: false, category: null });
      const token = newPublicId(32);
      if (!(await inOrg(deps, orgId, (tx) => acquireCacheLock(tx, orgId, volumeBackupLockKey(x.scheduled_volume_backup_id), token, RECOVERY_LOCK_SECONDS)))) return JSON.stringify({ recovered: false, category: null });
      try {
        return JSON.stringify(await recoverVolumeBackupExecution(deps, orgId, params.volumeBackupRecovery));
      } finally {
        await inOrg(deps, orgId, (tx) => releaseCacheLock(tx, volumeBackupLockKey(x.scheduled_volume_backup_id), token));
      }
    }),
  ) as { recovered: boolean; category: string | null };
}
