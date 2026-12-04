// Derived from coollabsio/coolify@91b7e3e:routes/web.php (download.backup), bootstrap/helpers/databases.php
// (streamBackupFromServer), app/Traits/HasS3Replicas.php (s3Download) and app/Services/FileDownloadStorageService.php
// (LINK_TTL_MINUTES, contentDisposition) (Apache-2.0), modified.
//
// DP-195: downloading a database backup. As Coolify's /download/backup/{executionId}: the local file on the database's
// server when its execution still has one — streamed from the server through the SSH executor's /download, never held
// in the Worker's memory — else, when it is not there, a presigned link to its first S3 copy (the schedule's primary
// storage first) valid 15 minutes, else Coolify's 404 messages; anything that throws answers "Failed to download backup."
// (500). The storages' keys are decrypted only to sign the link; the link is in no log.
import { downloadableBackupReplicas, findBackupExecutionFile, type BackupStorageRow } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { columnCipher } from "../handlers/cloud-tokens.js";
import type { ExecutorConn } from "../executor.js";
import { presignedDownloadUrl } from "../s3-storages/curl-transfer.js";
import type { RcloneRemote, RcloneStorage } from "../s3-storages/rclone.js";
import { rcloneStorageOf, streamRcloneCopy } from "../s3-storages/rclone-storage.js";
import { FILE_DOWNLOAD_MESSAGES } from "../s3-storages/file-downloads.js";

export const BACKUP_DOWNLOAD_MESSAGES = {
  failed: "Failed to download backup.",
  onlyS3: "Backup not available locally, but available on S3.",
  notFoundLocally: "Backup not found locally on the server.",
  executionNotFound: "Backup execution not found.",
} as const;

/** The schedule as the download reads it. */
export interface DownloadSchedule {
  id: string;
  s3_storage_id: string | number | null;
  save_s3: boolean;
  disable_local_backup: boolean;
}

export interface BackupDownloadDeps {
  orgId: string;
  secret: string | undefined;
  inOrg<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  /** The database's server, or null when it has none (a destination without a server). */
  server(): Promise<{ uuid: string; conn: ExecutorConn } | null>;
  /** The executor's /download on that server: the stream and its size, or null when the path is not a file. */
  download(server: { uuid: string; conn: ExecutorConn }, path: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  /** DP-338: instant_remote_process() on that server, which copies an SFTP, FTPS or WebDAV copy with rclone. */
  remote?(server: { uuid: string; conn: ExecutorConn }): RcloneRemote;
  /**
   * DP-326: prepareBackupDownload() — the presigned link of the file after the server uploaded it to the org's download
   * storage; null when the org has none (or the file is not there, or too large): the file streams then.
   */
  downloadStorageLink?(server: { uuid: string; conn: ExecutorConn }, path: string): Promise<string | null>;
  now?: () => Date;
}

export type BackupDownload =
  | { kind: "file"; body: ReadableStream<Uint8Array>; size: number; filename: string }
  | { kind: "redirect"; url: string }
  | { kind: "error"; status: 404 | 500; message: string };

const basename = (path: string): string => path.replace(/\/+$/, "").split("/").pop() ?? path;

async function decrypted(tx: SqlExecutor, deps: BackupDownloadDeps, s: BackupStorageRow): Promise<BackupStorageRow> {
  return { ...s, key: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.key").decrypt(s.key), secret: await columnCipher(tx, deps.orgId, deps.secret, "s3_storages.secret").decrypt(s.secret) };
}

/** The route's closure, after the schedule is found and the actor may manage its backups. */
export async function downloadBackup(deps: BackupDownloadDeps, schedule: DownloadSchedule, executionUuid: string): Promise<BackupDownload> {
  try {
    const execution = await deps.inOrg((tx) => findBackupExecutionFile(tx, schedule.id, executionUuid));
    if (!execution) return { kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.executionNotFound };
    const filename = execution.filename ?? "";
    if (!execution.local_storage_deleted && filename !== "") {
      const server = await deps.server();
      if (!server) throw new Error("Server not found.");
      // DP-326: through the org's download storage when it has one.
      const link = deps.downloadStorageLink ? await deps.downloadStorageLink(server, filename) : null;
      if (link) return { kind: "redirect", url: link };
      const file = await deps.download(server, filename);
      // FileNotFoundException: fall back to an S3 copy.
      if (file) return { kind: "file", body: file.body, size: file.size, filename: basename(filename) };
    }
    if (filename !== "") {
      const storages = await deps.inOrg(async (tx) => {
        const rows = await downloadableBackupReplicas(tx, execution.id, schedule.s3_storage_id);
        const out: Array<BackupStorageRow & { rclone: RcloneStorage | null }> = [];
        for (const s of rows) {
          const d = await decrypted(tx, deps, s);
          out.push({ ...d, rclone: d.type === "s3" ? null : await rcloneStorageOf(tx, deps.orgId, deps.secret, d) });
        }
        return out;
      });
      for (const s of storages) {
        if (s.rclone) {
          // DP-338: streamedDownload() — the copy brought to the server with rclone and streamed from there; a storage
          // that cannot be reached, or has no such file, gives way to the next copy.
          const server = deps.remote ? await deps.server() : null;
          if (!server || !deps.remote) continue;
          const file = await streamRcloneCopy(deps.remote(server), (path) => deps.download(server, path), s.rclone, filename);
          if (file) return { kind: "file", body: file.body, size: file.size, filename: basename(filename) };
          continue;
        }
        const url = await presignedDownloadUrl({ endpoint: s.endpoint, bucket: s.bucket, region: s.region, key: s.key, secret: s.secret, usePathStyleEndpoint: s.use_path_style_endpoint }, filename, deps.now?.() ?? new Date());
        return { kind: "redirect", url };
      }
    }
    if (schedule.disable_local_backup && schedule.save_s3) return { kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.onlyS3 };
    return { kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.notFoundLocally };
  } catch (e) {
    // DP-326: PrepareFileDownloadJob's own message for a failed upload to the download storage.
    if (e instanceof Error && e.message === FILE_DOWNLOAD_MESSAGES.failed) return { kind: "error", status: 500, message: e.message };
    return { kind: "error", status: 500, message: BACKUP_DOWNLOAD_MESSAGES.failed };
  }
}
