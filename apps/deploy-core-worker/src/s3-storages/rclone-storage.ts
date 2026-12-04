// Derived from coollabsio/coolify@91b7e3e:app/Models/S3Storage.php (sftpPrivateKey, rcloneConfig's key_pem) and
// bootstrap/helpers/databases.php (deleteBackupsFromFileStorage, deleteEmptyFileStorageDirectories) (Apache-2.0),
// modified.
//
// DP-325: what the backup jobs, the deletes and the storage pages share about an SFTP, FTPS or WebDAV storage:
// - rcloneStorageOf(): a storage row (its key and secret decrypted) as rclone.ts reads it, with an SFTP storage's
//   private key decrypted when it logs in with one. As sftpPrivateKey(), only a key of the org that is not a Git key.
// - orgRcloneServer(): the server that reaches a storage where no backup names one (a delete, a connection test): the
//   org's first functional server, over its SshSession. Coolify reaches these storages from its own host (Flysystem);
//   a Worker has no SFTP or FTPS client.
// - deleteRcloneFiles(): deleteBackupsFromFileStorage() with rclone in a container on that server: each file deleted
//   (one that is gone counts as deleted, as on S3), then its directories that are empty now, below the base path.
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { findSftpLoginKey, storageTestServerId, withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { instantRemoteProcess } from "../executor.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { escapeshellarg } from "../deployments/php.js";
import { newPublicId } from "../helpers/names.js";
import { RCLONE_CONFIG_PATH, RCLONE_REMOTE, basePath, rcloneCommand, rcloneDownloadCommand, rcloneRemotePath, rcloneRemoveCommand, startRclone, type RcloneRemote, type RcloneStorage, type RcloneStorageType } from "./rclone.js";

/** A storage row with its key and secret decrypted (BackupStorageRow, DeployS3StorageWithSecretRow after decryption). */
export interface DecryptedRcloneStorageRow {
  type: string;
  endpoint: string | null;
  key: string;
  secret: string;
  sftp_host_key?: string | null;
  private_key_id?: string | number | null;
}

/** S3Storage::sftpPrivateKey(): the decrypted PEM of an SFTP storage's login key; null logs in with the password. */
export async function sftpPrivateKeyPem(tx: SqlExecutor, orgId: string, secret: string | undefined, s: Pick<DecryptedRcloneStorageRow, "type" | "private_key_id">): Promise<string | null> {
  if (s.type !== "sftp" || s.private_key_id === null || s.private_key_id === undefined) return null;
  const key = await findSftpLoginKey(tx, { id: s.private_key_id });
  return key ? columnCipher(tx, orgId, secret, "private_keys.private_key").decrypt(key.private_key) : null;
}

/** The storage as rclone.ts reads it. */
export async function rcloneStorageOf(tx: SqlExecutor, orgId: string, secret: string | undefined, s: DecryptedRcloneStorageRow): Promise<RcloneStorage> {
  return {
    type: s.type as RcloneStorageType,
    endpoint: s.endpoint ?? "",
    key: s.key,
    secret: s.secret,
    sftpHostKey: s.sftp_host_key ?? null,
    privateKeyPem: await sftpPrivateKeyPem(tx, orgId, secret, s),
  };
}

/** The org's first functional server, through its SshSession; null without one (or without SSH_SESSION). */
export async function orgRcloneServer(env: Env, orgId: string): Promise<RcloneRemote | null> {
  if (!env.SSH_SESSION || !env.PLATFORM_DB) return null;
  const db = createSqlExecutor(env.PLATFORM_DB);
  let server: Awaited<ReturnType<typeof loadServerConnection>>;
  try {
    server = await withOrg(db, orgId, async (tx) => {
      const id = await storageTestServerId(tx);
      return id === null ? null : loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, id);
    });
  } finally {
    await db.dispose();
  }
  if (!server) return null;
  const fetcher = sessionFetch(env.SSH_SESSION, server.serverUuid);
  const conn = server.conn;
  return (commands, throwError, timeout) => instantRemoteProcess(fetcher, conn, commands, timeout === undefined ? { throwError } : { throwError, timeout });
}

export const RCLONE_FILES_MESSAGES = {
  /** deleteBackupsFromFileStorage() */
  deleteFailed: (label: string) => `One or more backup files could not be deleted from the ${label} storage.`,
  /** Freeploy's: these storages are reached from a server of the org. */
  noServer: "Deleting backup files from an SFTP, FTPS or WebDAV storage runs on one of your servers. Add a server and validate its connection first.",
} as const;

const LABELS: Record<string, string> = { sftp: "SFTP", ftps: "FTPS", webdav: "WebDAV" };

/** `rclone deletefile` of one file; rclone's exit codes 3 (directory not found) and 4 (file not found) count as deleted. */
export function rcloneDeleteFileCommand(s: Pick<RcloneStorage, "type" | "endpoint">, container: string, file: string): string {
  const rclone = `rclone --config ${RCLONE_CONFIG_PATH} --contimeout 15s deletefile ${escapeshellarg(rcloneRemotePath(s, file))}`;
  return `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg(`${rclone}; rc=$?; [ "$rc" -eq 0 ] || [ "$rc" -eq 3 ] || [ "$rc" -eq 4 ]`)}`;
}

/**
 * deleteEmptyFileStorageDirectories(): the directories of the deleted files, deepest first, each with its parents up to
 * (not including) the base path; `rclone rmdir` refuses a directory with content, which ends that chain.
 */
export function rcloneEmptyDirectoryCommands(s: Pick<RcloneStorage, "type" | "endpoint">, container: string, files: readonly string[]): string[] {
  const root = `${RCLONE_REMOTE}:${s.type === "webdav" ? "" : basePath(s.endpoint)}`;
  const chains = new Map<string, string[]>();
  for (const file of files) {
    const chain: string[] = [];
    let path = rcloneRemotePath(s, file);
    for (;;) {
      const slash = path.lastIndexOf("/");
      if (slash <= root.length) break;
      path = path.slice(0, slash);
      if (path.length <= root.length) break;
      chain.push(path);
    }
    if (chain.length > 0) chains.set(chain[0]!, chain);
  }
  return [...chains.values()].map((chain) => {
    const script = chain.map((dir) => `rclone --config ${RCLONE_CONFIG_PATH} --contimeout 15s rmdir ${escapeshellarg(dir)} 2>/dev/null`).join(" && ");
    return `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg(`${script} || true`)}`;
  });
}

/** DP-338: `rclone lsf --format s` of one file in a started container: its size, null when it is not there. */
export async function rcloneFileSize(remote: RcloneRemote, s: Pick<RcloneStorage, "type" | "endpoint">, container: string, file: string): Promise<number | null> {
  const r = await remote([rcloneCommand(container, "lsf", "--format", "s", rcloneRemotePath(s, file))], false);
  const size = (r.output ?? "").trim();
  return /^\d+$/.test(size) ? Number(size) : null;
}

/** DP-338: $disk->exists($key) and $disk->size($key) of an SFTP, FTPS or WebDAV storage, with rclone on a server. */
export async function rcloneStorageFileSize(remote: RcloneRemote, s: RcloneStorage, file: string, container = `rclone-stat-${newPublicId()}`): Promise<number | null> {
  try {
    await startRclone(remote, s, container, { timeout: 120 });
    return await rcloneFileSize(remote, s, container, file);
  } catch {
    return null;
  } finally {
    await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
  }
}

/** Where a copy downloaded from a storage waits on the server while the executor streams it. */
export const rcloneDownloadPath = (id: string): string => `/tmp/freeploy-backup-download-${id}`;

/**
 * DP-338: HasS3Replicas::streamedDownload() for an SFTP, FTPS or WebDAV copy. Coolify streams it from the storage through
 * its own host; a Worker cannot reach these storages, so the server copies the file with rclone (`copyto` in the
 * container, `docker cp` to a temporary file), the executor's /download streams it, and the temporary file is deleted
 * when the stream ends or is cancelled. Null when the storage cannot be reached or has no such file.
 */
export async function streamRcloneCopy(
  remote: RcloneRemote,
  download: (path: string) => Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>,
  s: RcloneStorage,
  file: string,
  id = newPublicId(),
): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null> {
  const container = `rclone-download-${id}`;
  const path = rcloneDownloadPath(id);
  const removeFile = () => remote([`rm -f ${escapeshellarg(path)}`], false).catch(() => undefined);
  try {
    await startRclone(remote, s, container, { timeout: 3600 });
    if ((await rcloneFileSize(remote, s, container, file)) === null) return null;
    await remote([rcloneDownloadCommand(s, container, file, "/tmp/download")], true, 3600);
    await remote([`docker cp ${escapeshellarg(`${container}:/tmp/download`)} ${escapeshellarg(path)}`], true);
  } catch {
    await removeFile();
    return null;
  } finally {
    await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
  }
  const file$ = await download(path).catch(() => null);
  if (!file$) {
    await removeFile();
    return null;
  }
  let removed = false;
  const once = async () => {
    if (removed) return;
    removed = true;
    await removeFile();
  };
  const reader = file$.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await once();
          controller.close();
        } else controller.enqueue(value);
      } catch (e) {
        await once();
        controller.error(e);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
      await once();
    },
  });
  return { body, size: file$.size };
}

/** deleteBackupsFromFileStorage(): every file deleted (a missing one counts), then the directories left empty. */
export async function deleteRcloneFiles(remote: RcloneRemote, s: RcloneStorage, files: readonly string[], container = `rclone-delete-${newPublicId()}`): Promise<void> {
  const wanted = files.filter((f) => f.trim() !== "");
  if (wanted.length === 0) return;
  try {
    await startRclone(remote, s, container, { timeout: 600 });
    for (const file of wanted) await remote([rcloneDeleteFileCommand(s, container, file)], true);
  } catch (e) {
    await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
    throw new Error(RCLONE_FILES_MESSAGES.deleteFailed(LABELS[s.type] ?? s.type), { cause: e });
  }
  try {
    for (const command of rcloneEmptyDirectoryCommands(s, container, wanted)) await remote([command], false).catch(() => undefined);
  } finally {
    await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
  }
}
