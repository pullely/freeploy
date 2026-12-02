// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/databases.php (deleteBackupsLocally, deleteEmptyBackupFolder,
// deleteBackupsS3), app/Traits/HasS3Replicas.php (deleteS3Copies), app/Actions/Database/DeleteScheduledDatabaseBackup.php
// and app/Livewire/Project/Database/BackupExecutions.php (deleteBackup) (Apache-2.0), modified.
//
// DP-148: deleting the files of a database backup — one execution's (the execution history's Delete, the API's
// delete_execution_by_uuid) or every execution's of a schedule (DeleteScheduledDatabaseBackup, "Delete the backups
// on the server / on S3" of a schedule's delete). The local file goes with deleteBackupsLocally() on the server
// (backup-job.ts, the commands of DP-145's goldens), each live S3 copy with DeleteObject (s3-storages/objects.ts).
// Each read and write is its own short transaction; nothing runs on the server or on S3 inside one.
import {
  backupStorageById,
  deleteDatabaseBackupExecution,
  liveExecutionReplicas,
  markBackupReplicasDeleted,
  refreshBackupExecutionS3Summary,
  type BackupStorageRow,
} from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { deleteS3Objects } from "../s3-storages/objects.js";
import type { S3Http } from "../s3-storages/connection.js";
import { deleteBackupsLocally } from "./backup-job.js";

export const BACKUP_FILES_MESSAGES = {
  /** HasS3Replicas::deleteS3Copies() */
  storageUnavailable: "The S3 storage used by an existing backup is unavailable.",
  /** DeleteScheduledDatabaseBackup::handle() */
  serverUnavailable: "The server is unavailable, so local backup files cannot be deleted.",
  /** BackupExecutions::deleteBackup() */
  backupServerUnavailable: "The backup server is unavailable.",
  /** Freeploy's: only S3 storages can be created, so another type is only an old row. */
  notS3: "Deleting backup files from an SFTP, FTPS or WebDAV storage is not available yet.",
} as const;

/** One short transaction of the org. */
export type OrgTx = <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

/** instant_remote_process() on one server. */
export type Remote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;

export const remoteOn =
  (fetcher: ExecutorFetch, conn: ExecutorConn): Remote =>
  (commands, throwError, timeout) =>
    instantRemoteProcess(fetcher, conn, commands, timeout === undefined ? { throwError } : { throwError, timeout });

export interface BackupFileDeps {
  orgId: string;
  secret: string | undefined;
  inOrg: OrgTx;
  s3Http?: S3Http;
  now?: () => Date;
}

/** deleteBackupsLocally($filenames, $server, throwError: true) */
export async function deleteLocalBackupFiles(remote: Remote, filenames: string[]): Promise<void> {
  await deleteBackupsLocally(remote, filenames, true);
}

async function decryptedStorage(deps: BackupFileDeps, storageId: string): Promise<BackupStorageRow | null> {
  return deps.inOrg(async (tx) => {
    const s = await backupStorageById(tx, storageId);
    if (!s) return null;
    return { ...s, key: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.key").decrypt(s.key), secret: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.secret").decrypt(s.secret) };
  });
}

/** An execution as its delete reads it. */
export interface ExecutionFile {
  id: string;
  filename: string | null;
  local_storage_deleted: boolean;
}

/**
 * One execution deleted with its files: the local file when `remote` reaches the server (deleteBackupsLocally(),
 * throwError), its S3 copies when asked (deleteS3Copies()), then its row with its replicas.
 */
export async function deleteExecutionWithFiles(deps: BackupFileDeps, remote: Remote | null, x: ExecutionFile, deleteS3: boolean): Promise<void> {
  if (remote && x.filename !== null && x.filename !== "" && !x.local_storage_deleted) await deleteLocalBackupFiles(remote, [x.filename]);
  if (deleteS3) await deleteExecutionS3Copies(deps, [x.id]);
  await deps.inOrg((tx) => deleteDatabaseBackupExecution(tx, x.id));
}

/**
 * HasS3Replicas::deleteS3Copies() of each execution: every live copy deleted from its storage (deleteBackupsS3()) and
 * marked deleted; a copy whose storage is gone stops it with Coolify's message. The execution's S3 summary is
 * refreshed in the end, also after a failure.
 */
export async function deleteExecutionS3Copies(deps: BackupFileDeps, executionIds: string[]): Promise<void> {
  for (const executionId of executionIds) {
    const replicas = await deps.inOrg((tx) => liveExecutionReplicas(tx, [executionId]));
    try {
      for (const replica of replicas) {
        if (replica.s3_storage_id === null) throw new Error(BACKUP_FILES_MESSAGES.storageUnavailable);
        const storage = await decryptedStorage(deps, replica.s3_storage_id);
        if (!storage) throw new Error(BACKUP_FILES_MESSAGES.storageUnavailable);
        if (replica.filename !== null && replica.filename.trim() !== "") {
          if (storage.type !== "s3") throw new Error(BACKUP_FILES_MESSAGES.notS3);
          await deleteS3Objects({ endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.use_path_style_endpoint }, [replica.filename], deps.s3Http, deps.now);
        }
        await deps.inOrg((tx) => markBackupReplicasDeleted(tx, [replica.id]));
      }
    } finally {
      await deps.inOrg((tx) => refreshBackupExecutionS3Summary(tx, executionId));
    }
  }
}
