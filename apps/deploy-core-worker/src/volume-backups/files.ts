// Derived from coollabsio/coolify@91b7e3e:app/Actions/Shared/DeleteScheduledVolumeBackup.php,
// app/Livewire/Project/Shared/Storages/VolumeBackups.php (deleteBackup, downloadBackup), app/Traits/HasS3Replicas.php
// (deleteS3Copies, s3Download), routes/web.php (download.volume-backup) and bootstrap/helpers/databases.php
// (deleteBackupsLocally, streamBackupFromServer) (Apache-2.0), modified.
//
// DP-220: what deletes and downloads a volume backup's archives — on the server over the SSH executor (rm, then the
// folders left empty; the executor's /download streamed, never held in the Worker), on S3 with DeleteObject and a
// presigned link. Each database read or write is a short transaction of its own; nothing runs on the server inside one.
import {
  acquireCacheLock,
  deleteVolumeBackupSchedule,
  downloadableVolumeBackupReplicas,
  liveVolumeBackupCopies,
  localVolumeBackupFilenames,
  markVolumeBackupReplicasDeleted,
  refreshVolumeBackupS3Summary,
  releaseCacheLock,
  backupStorageById,
  volumeBackupBusy,
  volumeBackupLockKey,
  deleteVolumeBackupExecution,
  type BackupStorageRow,
} from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { deleteS3Objects } from "../s3-storages/objects.js";
import { RCLONE_FILES_MESSAGES, deleteRcloneFiles, rcloneStorageOf, streamRcloneCopy } from "../s3-storages/rclone-storage.js";
import type { RcloneStorage } from "../s3-storages/rclone.js";
import { presignedDownloadUrl } from "../s3-storages/curl-transfer.js";
import { FILE_DOWNLOAD_MESSAGES, orgFileDownloadStorage, prepareBackupDownloadLink } from "../s3-storages/file-downloads.js";
import type { S3Http } from "../s3-storages/connection.js";
import { deleteBackupsLocally } from "../databases/backup-job.js";
import { VOLUME_BACKUP_DEFAULT_TIMEOUT } from "./job.js";
import type { Env } from "../env.js";
import { findVolumeBackupForRun } from "@saas/db/deploy";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { downloadFile, instantRemoteProcess } from "../executor.js";

export const VOLUME_BACKUP_FILE_MESSAGES = {
  /** DeleteScheduledVolumeBackup */
  locked: "Wait for the queued or running storage backup to finish before deleting this schedule.",
  busy: "Wait for the running storage backup and recovery operations to finish before deleting this schedule.",
  serverUnavailable: "The server is unavailable, so local backup archives cannot be deleted.",
  /** deleteBackup() */
  executionServerUnavailable: "The server is unavailable.",
  /** deleteS3Copies() */
  storageUnavailable: "The S3 storage used by an existing backup is unavailable.",
  /** download.volume-backup */
  notFoundLocally: "Backup not found locally on the server.",
  serverNotFound: "Server not found.",
  failed: "Failed to download backup.",
} as const;

type Remote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;

export interface VolumeBackupFileDeps {
  orgId: string;
  secret: string | undefined;
  inOrg<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** The schedule's server (server()): its remote commands and the executor's /download; null when there is none. */
  server(): Promise<{ remote: Remote; download(path: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> } | null>;
  s3Http?: S3Http;
  now?: () => Date;
  /**
   * DP-326: prepareBackupDownload() — the presigned link of the archive after the server uploaded it to the org's
   * download storage; null when the org has none (or the file is not there, or too large): the archive streams then.
   */
  downloadStorageLink?(remote: Remote, path: string): Promise<string | null>;
}

async function decrypted(tx: SqlExecutor, deps: VolumeBackupFileDeps, s: BackupStorageRow): Promise<BackupStorageRow> {
  return { ...s, key: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.key").decrypt(s.key), secret: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.secret").decrypt(s.secret) };
}

const connection = (s: BackupStorageRow) => ({ endpoint: s.endpoint, bucket: s.bucket, region: s.region, key: s.key, secret: s.secret, usePathStyleEndpoint: s.use_path_style_endpoint });

/** deleteS3Copies() of the schedule's executions (or of one): each live copy deleted, a gone storage stops it; the summaries refreshed. */
export async function deleteVolumeBackupS3Copies(deps: VolumeBackupFileDeps, backupId: string, executionId: string | null): Promise<void> {
  const copies = await deps.inOrg((tx) => liveVolumeBackupCopies(tx, backupId, executionId));
  const touched = new Set<string>();
  try {
    for (const c of copies) {
      touched.add(c.execution_id);
      if (!c.storage_exists || !c.s3_storage_id) throw new Error(VOLUME_BACKUP_FILE_MESSAGES.storageUnavailable);
      if (c.filename) {
        const storage = await deps.inOrg(async (tx) => {
          const s = await decrypted(tx, deps, (await backupStorageById(tx, c.s3_storage_id!))!);
          return { ...s, rclone: s.type === "s3" ? null : await rcloneStorageOf(tx, deps.orgId, deps.secret, s) };
        });
        if (storage.rclone) {
          // DP-325: deleteBackupsFromFileStorage() with rclone on the schedule's server.
          const server = await deps.server();
          if (!server) throw new Error(RCLONE_FILES_MESSAGES.noServer);
          await deleteRcloneFiles(server.remote, storage.rclone, [c.filename]);
        } else await deleteS3Objects(connection(storage), [c.filename], deps.s3Http, deps.now);
      }
      await deps.inOrg((tx) => markVolumeBackupReplicasDeleted(tx, [c.replica_id]));
    }
  } finally {
    for (const id of touched) await deps.inOrg((tx) => refreshVolumeBackupS3Summary(tx, id));
  }
}

/** DeleteScheduledVolumeBackup: the schedule's lock, the running check, the local archives, the S3 copies, then the rows. */
export async function deleteVolumeBackupScheduleWithArchives(deps: VolumeBackupFileDeps, backup: { id: string; timeout: number | null }, options: { local: boolean; s3: boolean }): Promise<void> {
  const token = newPublicId(32);
  const key = volumeBackupLockKey(backup.id);
  if (!(await deps.inOrg((tx) => acquireCacheLock(tx, deps.orgId, key, token, (Number(backup.timeout ?? VOLUME_BACKUP_DEFAULT_TIMEOUT) || VOLUME_BACKUP_DEFAULT_TIMEOUT) + 300)))) throw new Error(VOLUME_BACKUP_FILE_MESSAGES.locked);
  try {
    if (await deps.inOrg((tx) => volumeBackupBusy(tx, backup.id))) throw new Error(VOLUME_BACKUP_FILE_MESSAGES.busy);
    if (options.local) {
      const filenames = await deps.inOrg((tx) => localVolumeBackupFilenames(tx, backup.id));
      if (filenames.length > 0) {
        const server = await deps.server();
        if (!server) throw new Error(VOLUME_BACKUP_FILE_MESSAGES.serverUnavailable);
        await deleteBackupsLocally(server.remote, filenames, true);
      }
    }
    if (options.s3) await deleteVolumeBackupS3Copies(deps, backup.id, null);
    await deps.inOrg((tx) => deleteVolumeBackupSchedule(tx, backup.id));
  } finally {
    await deps.inOrg((tx) => releaseCacheLock(tx, key, token));
  }
}

/** deleteBackup(): the local archive (the server must exist), the S3 copies when asked, then the row. */
export async function deleteVolumeBackupExecutionWithArchives(deps: VolumeBackupFileDeps, backupId: string, execution: { id: string; filename: string | null; local_storage_deleted: boolean }, deleteS3: boolean): Promise<void> {
  if (!execution.local_storage_deleted && execution.filename) {
    const server = await deps.server();
    if (!server) throw new Error(VOLUME_BACKUP_FILE_MESSAGES.executionServerUnavailable);
    await deleteBackupsLocally(server.remote, [execution.filename], true);
  }
  if (deleteS3) await deleteVolumeBackupS3Copies(deps, backupId, execution.id);
  await deps.inOrg((tx) => deleteVolumeBackupExecution(tx, backupId, execution.id));
}

/** The deps of a schedule's archives: the given transactions, and the schedule's server over the SSH executor. */
export function volumeBackupFileDeps(env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">, orgId: string, backupUuid: string, inOrg: VolumeBackupFileDeps["inOrg"]): VolumeBackupFileDeps {
  return {
    orgId,
    secret: env.DEPLOY_ENCRYPTION_KEY,
    inOrg,
    downloadStorageLink: async (remote, path) => prepareBackupDownloadLink(await inOrg((tx) => orgFileDownloadStorage(tx, orgId, env.DEPLOY_ENCRYPTION_KEY)), remote, path),
    server: async () => {
      const c = await inOrg(async (tx) => {
        const b = await findVolumeBackupForRun(tx, backupUuid);
        return b?.server_id && b.resource_type ? loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, b.server_id) : null;
      });
      if (!c || !env.SSH_SESSION) return null;
      const fetcher = sessionFetch(env.SSH_SESSION, c.serverUuid);
      return {
        remote: (commands, throwError, timeout) => instantRemoteProcess(fetcher, c.conn, commands, timeout === undefined ? { throwError } : { throwError, timeout }),
        download: (path) => downloadFile(fetcher, c.conn, path),
      };
    },
  };
}

export type VolumeBackupDownload =
  | { kind: "file"; body: ReadableStream<Uint8Array>; size: number; filename: string }
  | { kind: "redirect"; url: string }
  | { kind: "error"; status: 404 | 500; message: string };

const basename = (path: string): string => path.replace(/\/+$/, "").split("/").pop() ?? path;

/**
 * download.volume-backup after its checks: the archive streamed from the server unless its local copy is deleted, else
 * (also when the file is not there) a presigned link to the first live copy on a usable storage of the org (the
 * execution's primary storage first), else Coolify's 404 messages; anything that throws answers "Failed to download backup.".
 */
export async function downloadVolumeBackup(deps: VolumeBackupFileDeps, execution: { id: string; filename: string | null; local_storage_deleted: boolean; s3_storage_id: string | null }): Promise<VolumeBackupDownload> {
  try {
    if (!execution.filename) return { kind: "error", status: 404, message: VOLUME_BACKUP_FILE_MESSAGES.notFoundLocally };
    const server = execution.local_storage_deleted ? null : await deps.server();
    if (server) {
      // DP-326: through the org's download storage when it has one.
      const link = deps.downloadStorageLink ? await deps.downloadStorageLink(server.remote, execution.filename) : null;
      if (link) return { kind: "redirect", url: link };
      const file = await server.download(execution.filename);
      // FileNotFoundException: fall back to an S3 copy.
      if (file) return { kind: "file", body: file.body, size: file.size, filename: basename(execution.filename) };
    }
    const storages = await deps.inOrg(async (tx) => {
      const out: Array<BackupStorageRow & { rclone: RcloneStorage | null }> = [];
      for (const s of await downloadableVolumeBackupReplicas(tx, execution.id, execution.s3_storage_id)) {
        const d = await decrypted(tx, deps, s);
        out.push({ ...d, rclone: d.type === "s3" ? null : await rcloneStorageOf(tx, deps.orgId, deps.secret, d) });
      }
      return out;
    });
    for (const s of storages) {
      if (s.rclone) {
        // DP-338: streamedDownload() — the copy brought to the schedule's server with rclone and streamed from there; a
        // storage that cannot be reached, or has no such file, gives way to the next copy.
        const via = server ?? (await deps.server());
        if (!via) continue;
        const file = await streamRcloneCopy(via.remote, (path) => via.download(path), s.rclone, execution.filename);
        if (file) return { kind: "file", body: file.body, size: file.size, filename: basename(execution.filename) };
        continue;
      }
      return { kind: "redirect", url: await presignedDownloadUrl(connection(s), execution.filename, deps.now?.() ?? new Date()) };
    }
    if (!execution.local_storage_deleted && !server) return { kind: "error", status: 404, message: VOLUME_BACKUP_FILE_MESSAGES.serverNotFound };
    return { kind: "error", status: 404, message: VOLUME_BACKUP_FILE_MESSAGES.notFoundLocally };
  } catch (e) {
    // DP-326: PrepareFileDownloadJob's own message for a failed upload to the download storage.
    if (e instanceof Error && e.message === FILE_DOWNLOAD_MESSAGES.failed) return { kind: "error", status: 500, message: e.message };
    return { kind: "error", status: 500, message: VOLUME_BACKUP_FILE_MESSAGES.failed };
  }
}
