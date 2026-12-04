// Derived from coollabsio/coolify@91b7e3e:app/Actions/Database/StartDatabaseImport.php (handle, startImport,
// allowsSourcePath, sqliteRestoreTarget, assertServerPath, assertS3Path, copyIntoContainer, startS3Helper,
// setMinioClientAlias, MAX_BYTES), app/Support/DatabaseImport/DatabaseImportSource.php, app/Listeners/
// CleanupDatabaseImport.php, app/Http/Controllers/Api/Concerns/HandlesDatabaseImportsApi.php (uploadDatabaseImport's
// staging, showDatabaseImport's status), app/Support/DatabaseBackupFileValidator.php (extensionFor,
// contentMatchesExtension) and app/Livewire/Project/Database/ImportForm.php (validateServerPath, validateS3Path, the
// messages) (Apache-2.0), modified.
//
// DP-148: restoring a backup into a running database — a backup execution's file on the server (its path), a file the
// user uploads, or a file in an S3 storage — as Coolify's StartDatabaseImport does it, in three parts:
//
//   1. the checks Coolify makes in the request (the engine, the status, the destination, the source's path and its
//      owner, the S3 storage), then on the server the size and the first bytes of the file, the helper container
//      that decompresses bz2, xz and zip backups or downloads from S3 (its MinIO alias set with the storage's key and
//      secret on stdin, never in an argument), and the list of commands of the restore (import-commands.ts);
//   2. that list run on the server by an instance of the deployment Workflow (`databaseImport` in its parameters):
//      Coolify's remote_process() of the activity — the copy into the container, PostgreSQL's scan, the restore
//      script — with its output as the import's log;
//   3. CleanupDatabaseImport afterwards: the helper, the temporary files on the server and in the container, and the
//      restore stopped first when the run timed out or the connection was lost.
//
// An import's id is Coolify's activity id: a number, here the Workflow instance's (database-import-<db uuid>-<id>),
// whose status and answer are the import's status, exit code and output. Coolify uploads a file to its own instance
// and sends it to the server when the import starts; Freeploy writes each uploaded chunk to the server at once
// (/tmp/database-import-uploads/<db uuid>/<upload id>/, the SSH executor's /upload), joins the chunks after the
// last one, and moves the file into place when the import starts.
//
// Departures: no lock or reservation against a second import or a start of the same database (Coolify's cache lock);
// the upload is not scanned for PostgreSQL's PROGRAM directives in the Worker (the scan in the container that every
// PostgreSQL restore runs first blocks the same patterns); an upload request carries at most 8 MiB, so a larger file
// is sent in chunks (Dropzone's dzuuid, dzchunkindex and dztotalchunkcount, as Coolify's uploader sends it); only S3
// storages. An S3 endpoint with a path is read with curl and a presigned URL (DP-167, s3-storages/curl-transfer.ts).
import { loadServerConnection } from "../deployments/sql.js";
import { escapeshellarg } from "../deployments/php.js";
import { withStdin } from "../deployments/session-executor.js";
import { DEFAULT_ENGINE_CONFIG } from "../deployments/engine.js";
import { execBatch, RemoteProcessError, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import type { S3Http } from "../s3-storages/connection.js";
import { s3ObjectSize } from "../s3-storages/objects.js";
import { validS3BucketName } from "../s3-storages/validation.js";
import { BACKUP_DIR, usesCurlTransfer } from "./backup-job.js";
import { prepareCurlDownload } from "../s3-storages/curl-transfer.js";
import { rcloneDownloadCommand, rcloneRemoveCommand, startRclone, type RcloneStorage } from "../s3-storages/rclone.js";
import { rcloneFileSize } from "../s3-storages/rclone-storage.js";
import type { Remote } from "./backup-files.js";
import {
  buildPostgresSafetyCommand,
  buildRestoreCommand,
  copyIntoContainerCommands,
  decompressHelperName,
  decompressHelperStartCommands,
  importCleanupCommands,
  importSupported,
  needsDecompression,
  restoreScriptCommands,
  s3DownloadCommand,
  s3HelperAliasCommand,
  s3HelperStartCommands,
  s3RestoreHelperName,
  sqliteDefaultRestoreFile,
  SQLITE_NOT_OWN_FILE,
  streamFromHelper,
  type ImportCleanup,
  type ImportDatabaseType,
  type RestoreOptions,
} from "./import-commands.js";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { releaseDatabaseOperation, withOrg } from "@saas/db/deploy";
import { IMPORT_OPERATION_SECONDS, RESERVATION_MESSAGES, type OperationReservations } from "./operation-reservation.js";

/** StartDatabaseImport::MAX_BYTES: 10 GiB. */
export const IMPORT_MAX_BYTES = 10 * 1024 * 1024 * 1024;
/** Freeploy's: the most one upload request carries (a Worker holds the request, its base64 and its JSON in memory). */
export const UPLOAD_REQUEST_MAX_BYTES = 8 * 1024 * 1024;
/** Coolify's constants.ssh.command_timeout, kept below the Workflow step's 60 minutes. */
const IMPORT_COMMAND_TIMEOUT = 3300;
/** What an import's answer keeps of its log (a Workflow step's answer is bounded). */
const KEPT_OUTPUT_CHARS = 400_000;

export const DATABASE_IMPORT_MESSAGES = {
  unsupported: "Database imports are not supported for this database type.",
  notRunning: "The database must be running before an import can start.",
  swarm: "Database imports are not supported for Swarm servers yet.",
  invalidTarget: "The database server or container is invalid.",
  alreadyRunning: "A database import is already running.",
  uploadNotFound: "The completed upload was not found.",
  invalidServerPath: "The server path is invalid.",
  ownBackupsOnly: "You can import only backups of this database. Importing other files needs write access on the whole team.",
  tooLarge: "The backup file is empty or exceeds the 10 GiB limit.",
  invalidStorage: "S3 storage was not found or has an invalid bucket.",
  invalidS3Path: "The S3 path is invalid.",
  s3TooLarge: "The S3 backup was not found or exceeds the 10 GiB limit.",
  decompressHelper: "Unable to start the backup decompression helper.",
  s3Helper: "Unable to start the S3 restore helper.",
  queued: "Database import queued.",
  notFound: "Database import not found.",
  /** ImportForm */
  fileExists: "The file exists.",
  fileMissing: "The file does not exist or has been deleted.",
  invalidFilePath: "Invalid file path. Path must be absolute and contain only safe characters (alphanumerics, dots, dashes, underscores, slashes).",
  invalidS3FilePath: "Invalid file path. Path must contain only safe characters (alphanumerics, dots, dashes, underscores, slashes).",
  s3FileMissing: "File not found in the storage. Please check the path.",
  s3Restoring: "Restoring database from the storage. Progress will be shown in the activity monitor...",
  /** uploadDatabaseImport() */
  unsupportedExtension: "Unsupported backup file extension.",
  uploadTooLarge: "The backup exceeds the 10 GiB limit.",
  uploadFailedValidation: "Uploaded file failed validation.",
  /** Freeploy's */
  uploadRequestTooLarge: "An upload request carries at most 8 MiB. Send a larger backup in chunks of at most 8 MiB (dzuuid, dzchunkindex, dztotalchunkcount).",
  uploadChunksMissing: "A chunk of the upload is missing. Upload the file again.",
  /** DP-338: StartDatabaseImport's RcloneTransfer start failure */
  restoreHelper: "Unable to start the restore helper.",
} as const;

export class DatabaseImportError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

// ── the target and the request ──────────────────────────────────────────────

/** The database an import goes into, with what StartDatabaseImport reads of it. */
export interface ImportTarget {
  kind: "standalone" | "service";
  /** The database's uuid (a service database's own). */
  uuid: string;
  type: ImportDatabaseType;
  image: string | null;
  status: string;
  swarm: boolean;
  serverId: string | number | null;
  /** target(): the database's uuid, or <name>-<service uuid>. */
  container: string;
  /** The destination's network. */
  network: string;
  /** The folder suffix of its backups (allowsSourcePath()). */
  directorySuffix: string;
  /** StandaloneSqlite::databaseFiles() of a standalone SQLite database, else null. */
  sqliteFiles: string[] | null;
}

/** DatabaseImportSource */
export interface ImportRequest {
  source: "upload" | "server" | "s3";
  uploadId: string | null;
  path: string | null;
  s3StorageUuid: string | null;
  options: RestoreOptions;
}

/** ValidationPatterns::CONTAINER_NAME_PATTERN */
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const UNSAFE_PATH = /\.\.|[$()`|;&><\r\n\0'"\\]/;
const quote = (s: string): string => s.replace(/[.*+?^${}()|[\]\\#]/g, "\\$&");

/** allowsSourcePath(): team-wide write access, or one of this database's own backup folders. */
export function allowsSourcePath(teamWide: boolean, orgPublicId: string, directorySuffix: string, path: string): boolean {
  if (teamWide) return true;
  const pattern = new RegExp(`^${quote(`${BACKUP_DIR}/databases/`)}[^/]*-${quote(orgPublicId)}/[^/]*-${quote(directorySuffix)}/[^/]+$`);
  return pattern.test(`/${path.replace(/^\/+/, "")}`);
}

/** assertServerPath() */
export const validServerPath = (path: string | null): boolean => !!path && path.startsWith("/") && !UNSAFE_PATH.test(path);

const ALLOWED_EXTENSIONS = ["sql", "sql.gz", "gz", "zip", "tar", "tar.gz", "tgz", "dump", "bak", "bson", "bson.gz", "archive", "archive.gz", "bz2", "xz", "dmp", "db", "db.gz", "sqlite", "sqlite.gz", "sqlite3", "sqlite3.gz"];
const DANGEROUS_EXTENSIONS = ["asp", "aspx", "bat", "bash", "cgi", "cmd", "com", "exe", "htm", "html", "jar", "js", "jsp", "php", "php3", "php4", "php5", "phtml", "pl", "ps1", "py", "rb", "sh"];

/** DatabaseBackupFileValidator::extensionFor() */
export function backupExtension(name: string): string | null {
  const lower = name.toLowerCase();
  for (const ext of [...ALLOWED_EXTENSIONS].sort((a, b) => b.length - a.length)) {
    if (!lower.endsWith(`.${ext}`)) continue;
    const stem = lower.slice(0, -(ext.length + 1));
    if (stem === "" || stem.endsWith(".")) return null;
    return stem.split(".").filter(Boolean).some((p) => DANGEROUS_EXTENSIONS.includes(p)) ? null : ext;
  }
  return null;
}

/** assertS3Path() */
export const validS3Key = (key: string): boolean => key !== "" && !UNSAFE_PATH.test(key) && backupExtension(key.split("/").pop()!) !== null;

/** looksLikeText(): no NUL, valid UTF-8 (ASCII is). */
function looksLikeText(sample: Uint8Array): boolean {
  if (sample.length === 0 || sample.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(sample);
    return true;
  } catch {
    return false;
  }
}

const startsWith = (b: Uint8Array, ...bytes: number[]): boolean => bytes.every((x, i) => b[i] === x);

/** contentMatchesExtension() of the first 4096 bytes; `totalSize` for a BSON file's first document length. */
export function contentMatchesExtension(sample: Uint8Array, extension: string, totalSize: number): boolean {
  const s = sample.subarray(0, 4096);
  switch (extension) {
    case "sql":
      return looksLikeText(s);
    case "sql.gz":
    case "gz":
    case "tar.gz":
    case "tgz":
    case "bson.gz":
    case "archive.gz":
    case "db.gz":
    case "sqlite.gz":
    case "sqlite3.gz":
      return startsWith(s, 0x1f, 0x8b);
    case "zip":
      return startsWith(s, 0x50, 0x4b, 0x03, 0x04) || startsWith(s, 0x50, 0x4b, 0x05, 0x06) || startsWith(s, 0x50, 0x4b, 0x07, 0x08);
    case "tar":
      return new TextDecoder("latin1").decode(s.subarray(257, 262)) === "ustar";
    case "bz2":
      return startsWith(s, 0x42, 0x5a, 0x68);
    case "xz":
      return startsWith(s, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00);
    case "dump":
    case "bak":
    case "archive":
    case "dmp":
      return startsWith(s, 0x50, 0x47, 0x44, 0x4d, 0x50) || looksLikeText(s);
    case "bson": {
      if (s.length < 5) return false;
      const length = s[0]! | (s[1]! << 8) | (s[2]! << 16) | (s[3]! << 24);
      return length >= 5 && length <= totalSize;
    }
    case "db":
    case "sqlite":
    case "sqlite3":
      return new TextDecoder("latin1").decode(s.subarray(0, 16)) === "SQLite format 3\0";
    default:
      return false;
  }
}

/** Freeploy's: the uploaded file's type by its first bytes (Coolify asks finfo). */
export function mimeTypeOf(sample: Uint8Array): string {
  if (startsWith(sample, 0x1f, 0x8b)) return "application/gzip";
  if (startsWith(sample, 0x50, 0x4b, 0x03, 0x04)) return "application/zip";
  if (startsWith(sample, 0x42, 0x5a, 0x68)) return "application/x-bzip2";
  if (startsWith(sample, 0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00)) return "application/x-xz";
  if (new TextDecoder("latin1").decode(sample.subarray(257, 262)) === "ustar") return "application/x-tar";
  if (new TextDecoder("latin1").decode(sample.subarray(0, 16)) === "SQLite format 3\0") return "application/vnd.sqlite3";
  return looksLikeText(sample.subarray(0, 4096)) ? "text/plain" : "application/octet-stream";
}

/** handle()'s checks before the source: the engine, the status, the SQLite file, the destination, the server. Answers the SQLite file. */
export function checkImportTarget(t: ImportTarget, req: ImportRequest): string | null {
  if (!importSupported(t.type)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.unsupported);
  if (!t.status.startsWith("running")) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.notRunning);
  let sqliteDatabase: string | null = null;
  if (t.sqliteFiles !== null) {
    // sqliteRestoreTarget()
    sqliteDatabase = req.options.sqliteDatabase ?? sqliteDefaultRestoreFile(t.sqliteFiles, req.source === "upload" ? null : req.path);
    if (sqliteDatabase === null || !t.sqliteFiles.includes(sqliteDatabase)) throw new DatabaseImportError(SQLITE_NOT_OWN_FILE);
  }
  if (t.swarm) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.swarm, 501);
  if (t.serverId === null || !CONTAINER_NAME.test(t.container)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.invalidTarget, 400);
  return sqliteDatabase;
}

/** An S3 storage with its key and secret decrypted (inside the request only). */
export interface ImportStorage {
  type: string;
  region: string;
  bucket: string | null;
  endpoint: string | null;
  usePathStyleEndpoint: boolean;
  skipTlsVerification: boolean;
  key: string;
  secret: string;
  /** DP-338: an SFTP, FTPS or WebDAV storage as rclone reads it; null or absent for S3. */
  rclone?: RcloneStorage | null;
}

/** Everything the import needs that the database holds; read in one transaction, before anything runs. */
export interface PreparedImport {
  target: ImportTarget;
  request: ImportRequest;
  sqliteDatabase: string | null;
  server: { id: string; uuid: string; conn: ExecutorConn };
  storage: ImportStorage | null;
  /** The S3 key (the path without its leading slash). */
  key: string | null;
}

/**
 * handle() and startImport() up to what runs on the server: the target's checks, then the source's — a server path
 * and its owner, the upload (found on the server later), the S3 storage, key and owner. `teamWide`: Gate
 * useTeamCredentials; `storage`: the org's usable storage by uuid or id, decrypted.
 */
export async function prepareImport(
  tx: SqlExecutor,
  orgId: string,
  orgPublicId: string,
  secret: string | undefined,
  target: ImportTarget,
  request: ImportRequest,
  teamWide: boolean,
  findStorage: (tx: SqlExecutor, wanted: string) => Promise<ImportStorage | null>,
): Promise<PreparedImport> {
  const sqliteDatabase = checkImportTarget(target, request);
  let storage: ImportStorage | null = null;
  let key: string | null = null;
  if (request.source === "server") {
    if (!validServerPath(request.path)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.invalidServerPath);
    if (!allowsSourcePath(teamWide, orgPublicId, target.directorySuffix, request.path!)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.ownBackupsOnly, 403);
  } else if (request.source === "s3") {
    storage = await findStorage(tx, String(request.s3StorageUuid ?? ""));
    if (!storage || (storage.type === "s3" && !validS3BucketName(storage.bucket ?? ""))) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.invalidStorage);
    key = String(request.path ?? "").replace(/^\/+/, "");
    if (!validS3Key(key)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.invalidS3Path);
    if (!allowsSourcePath(teamWide, orgPublicId, target.directorySuffix, key)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.ownBackupsOnly, 403);
  }
  const connection = await loadServerConnection(tx, orgId, secret, target.serverId!);
  if (!connection) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.invalidTarget, 400);
  return { target, request, sqliteDatabase, server: { id: String(target.serverId), uuid: connection.serverUuid, conn: connection.conn }, storage, key };
}

// ── on the server ───────────────────────────────────────────────────────────

/** Where an upload is staged on the server: its chunks, then the joined file. */
export const uploadDirectory = (databaseUuid: string, uploadId: string): string => `/tmp/database-import-uploads/${databaseUuid}/${uploadId}`;

export interface ImportRuntime {
  remote: Remote;
  s3Http?: S3Http;
  now?: () => Date;
  /** coolifyHelperImage():getHelperVersion() */
  helperImage?: string;
  /** Str::uuid() of the operation (replaceable in tests). */
  operationUuid?: () => string;
  /** bin2hex(random_bytes(16)) of a PostgreSQL restore's temporary databases (replaceable in tests). */
  suffix?: () => string;
  /** DP-196: the staged upload moved into the import — nothing left for CleanupDatabaseImportUploads. */
  uploadImported?: (uploadId: string) => Promise<void>;
}

/** What the import's Workflow runs: the commands and the cleanup, nothing secret. */
export interface ImportPlan {
  commands: string[];
  cleanup: ImportCleanup;
}

const helperImageOf = (rt: ImportRuntime): string => rt.helperImage ?? `${DEFAULT_ENGINE_CONFIG.helperImage}:${DEFAULT_ENGINE_CONFIG.helperVersion}`;

/** copyIntoContainer(): a plain copy, or through the decompression helper started now. */
async function copyIntoContainer(rt: ImportRuntime, path: string, magic: string, operation: string, container: string, containerPath: string, cleanup: ImportCleanup): Promise<string[]> {
  const decompress = needsDecompression(magic);
  const helper = decompressHelperName(operation);
  if (decompress) {
    try {
      await rt.remote(decompressHelperStartCommands(helper, helperImageOf(rt)), true);
    } catch {
      await rt.remote([`docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`], false).catch(() => undefined);
      throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.decompressHelper);
    }
    cleanup.containerName = helper;
  }
  return copyIntoContainerCommands(path, decompress, helper, container, containerPath);
}

/** startImport(): the source brought to the server and the commands of the restore. */
export async function planImport(p: PreparedImport, rt: ImportRuntime): Promise<ImportPlan> {
  const { target, request } = p;
  const operation = rt.operationUuid?.() ?? crypto.randomUUID();
  const container = target.container;
  const containerPath = `/tmp/restore_${operation}`;
  const scriptPath = `/tmp/restore_${operation}.sh`;
  const cleanup: ImportCleanup = { container, containerTmpPath: containerPath, scriptPath, operationUuid: operation };
  let commands: string[] = [];

  if (request.source === "upload") {
    const staged = `${uploadDirectory(target.uuid, request.uploadId ?? "")}/restore`;
    const exists = await rt.remote([`test -f ${escapeshellarg(staged)} && echo yes || echo no`], false);
    if ((exists.output ?? "").trim() !== "yes") throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadNotFound);
    // instant_scp(): the staged file moved to the server path Coolify copies it to; its folder removed.
    const serverPath = `/tmp/database-import-${operation}`;
    const magic = (await rt.remote([`head -c 6 -- ${escapeshellarg(staged)} | od -An -tx1`, `mv -- ${escapeshellarg(staged)} ${escapeshellarg(serverPath)}`, `rm -rf -- ${escapeshellarg(uploadDirectory(target.uuid, request.uploadId ?? ""))}`], true)).output ?? "";
    await rt.uploadImported?.(request.uploadId ?? "").catch(() => undefined);
    commands = [...(await copyIntoContainer(rt, serverPath, magic, operation, container, containerPath, cleanup)), `rm -f ${escapeshellarg(serverPath)}`];
    cleanup.serverTmpPath = serverPath;
  } else if (request.source === "server") {
    const path = request.path!;
    const size = Number.parseInt(((await rt.remote([`stat -c %s -- ${escapeshellarg(path)}`], true)).output ?? "").trim(), 10) || 0;
    if (size < 1 || size > IMPORT_MAX_BYTES) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.tooLarge);
    const magic = (await rt.remote([`head -c 6 -- ${escapeshellarg(path)} | od -An -tx1`], true)).output ?? "";
    commands = await copyIntoContainer(rt, path, magic, operation, container, containerPath, cleanup);
  } else if (p.storage?.rclone) {
    // DP-338: an SFTP, FTPS or WebDAV storage — RcloneTransfer's container as the restore helper (its image has the
    // BusyBox tools streamFromHelper() needs), on the database's network; the file's size read there first.
    const storage = p.storage.rclone;
    const key = p.key!;
    const helper = s3RestoreHelperName(operation);
    try {
      await startRclone(rt.remote, storage, helper, { network: target.network });
    } catch {
      await rt.remote([rcloneRemoveCommand(helper)], false).catch(() => undefined);
      throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.restoreHelper);
    }
    const size = await rcloneFileSize(rt.remote, storage, helper, key).catch(() => null);
    if (size === null || size > IMPORT_MAX_BYTES) {
      await rt.remote([rcloneRemoveCommand(helper)], false).catch(() => undefined);
      throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.s3TooLarge);
    }
    commands = [rcloneDownloadCommand(storage, helper, key, "/tmp/restore"), ...streamFromHelper(helper, container, containerPath), `docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`];
    cleanup.containerName = helper;
  } else {
    const storage = p.storage!;
    const key = p.key!;
    const size = await s3ObjectSize({ endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.usePathStyleEndpoint }, key, rt.s3Http, rt.now).catch(() => null);
    if (size === null || size > IMPORT_MAX_BYTES) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.s3TooLarge);
    const helper = s3RestoreHelperName(operation);
    let download: string;
    try {
      await rt.remote(s3HelperStartCommands(helper, target.network, storage.region, storage.skipTlsVerification, helperImageOf(rt)), true);
      if (usesCurlTransfer(storage.endpoint)) {
        // prepareCurlDownload(): the presigned URL in a curl config written through the command's stdin.
        const transfer = await prepareCurlDownload(storage, helper, key, "/tmp/restore", rt.now?.() ?? new Date());
        await rt.remote([withStdin(transfer.write.command, transfer.write.stdin)], true);
        download = transfer.command;
      } else {
        // setMinioClientAlias(): the key and the secret on the command's stdin.
        await rt.remote([withStdin(s3HelperAliasCommand(helper, storage.usePathStyleEndpoint, storage.endpoint ?? ""), `${storage.key}\n${storage.secret}\n`)], true);
        download = s3DownloadCommand(helper, storage.bucket ?? "", key);
      }
    } catch {
      await rt.remote([`docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`], false).catch(() => undefined);
      throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.s3Helper);
    }
    commands = [download, ...streamFromHelper(helper, container, containerPath), `docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`];
    cleanup.containerName = helper;
  }

  const safety = buildPostgresSafetyCommand(target.type, container, containerPath);
  if (safety !== null) commands.push(safety);
  const restore = buildRestoreCommand({ type: target.type, image: target.image, sqliteFiles: target.sqliteFiles ?? [] }, containerPath, { ...request.options, sqliteDatabase: p.sqliteDatabase }, rt.suffix?.());
  commands.push(...restoreScriptCommands(container, scriptPath, restore));
  return { commands, cleanup };
}

/**
 * DP-196: StartDatabaseImport::handle()'s DatabaseOperationReservation::acquire() — another start, restart or import of
 * the database answers 409 — around the request's part of an import. The token goes to the Workflow, which releases it
 * after its cleanup; a request that fails before the import is queued releases it here.
 */
export async function withImportReservation<T>(reservations: OperationReservations | null, databaseUuid: string, fn: (token: string | undefined) => Promise<T>): Promise<T> {
  if (!reservations) return fn(undefined);
  const token = await reservations.acquire(databaseUuid, IMPORT_OPERATION_SECONDS);
  if (token === null) throw new DatabaseImportError(RESERVATION_MESSAGES.inProgress, 409);
  try {
    return await fn(token);
  } catch (e) {
    await reservations.release(databaseUuid, token).catch(() => undefined);
    throw e;
  }
}

/** A failure of the request's own commands on the server (an exception Coolify does not catch): 500, with the error's text. */
export function importFailure(e: unknown): DatabaseImportError {
  if (e instanceof DatabaseImportError) return e;
  return new DatabaseImportError(e instanceof RemoteProcessError || e instanceof Error ? e.message : String(e), 500);
}

// ── uploads ─────────────────────────────────────────────────────────────────

export interface UploadChunk {
  /** Dropzone's dzchunkindex and dztotalchunkcount; a request without them is the whole file. */
  index: number;
  total: number;
  /** dzTotalFilesize, else the chunk's size. */
  totalSize: number;
}

export type UploadAnswer = { done: false; percent: number } | { done: true; filename: string; mimeType: string; size: number };

/**
 * uploadDatabaseImport() after its validation: the chunk written to the server; after the last chunk the file joined,
 * its size checked, and the file left as <upload folder>/restore for the import.
 */
export async function stageUploadChunk(
  remote: Remote,
  upload: (path: string, bytes: Uint8Array) => Promise<void>,
  databaseUuid: string,
  uploadId: string,
  file: { name: string; bytes: Uint8Array },
  chunk: UploadChunk,
): Promise<UploadAnswer> {
  if (file.bytes.length > UPLOAD_REQUEST_MAX_BYTES) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadRequestTooLarge, 413);
  const extension = backupExtension(file.name);
  if (extension === null) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.unsupportedExtension);
  // isUploadAllowed(): the size, then the content of the file's start (the first chunk) against its extension.
  if (chunk.totalSize > IMPORT_MAX_BYTES) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadFailedValidation);
  if (chunk.index === 0 && !contentMatchesExtension(file.bytes, extension, chunk.totalSize)) throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadFailedValidation);
  const dir = uploadDirectory(databaseUuid, uploadId);
  await remote([`mkdir -p -m 700 ${escapeshellarg(dir)}`], true);
  await upload(`${dir}/part-${chunk.index}`, file.bytes);
  if (chunk.index < chunk.total - 1) return { done: false, percent: Math.floor(((chunk.index + 1) / chunk.total) * 100) };
  const parts = Array.from({ length: chunk.total }, (_, i) => escapeshellarg(`${dir}/part-${i}`));
  const restore = escapeshellarg(`${dir}/restore`);
  const joined = await remote([`for f in ${parts.join(" ")}; do [ -f "$f" ] || { echo missing; exit 0; }; done; cat ${parts.join(" ")} > ${restore} && rm -f ${parts.join(" ")} && stat -c %s -- ${restore}`], true);
  const out = (joined.output ?? "").trim();
  if (out === "missing") {
    await remote([`rm -rf -- ${escapeshellarg(dir)}`], false);
    throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadChunksMissing);
  }
  const size = Number.parseInt(out, 10) || 0;
  if (size < 1 || size > IMPORT_MAX_BYTES) {
    await remote([`rm -rf -- ${escapeshellarg(dir)}`], false);
    throw new DatabaseImportError(DATABASE_IMPORT_MESSAGES.uploadFailedValidation);
  }
  const head = chunk.index === 0 ? file.bytes : new Uint8Array();
  return { done: true, filename: file.name, mimeType: head.length ? mimeTypeOf(head) : "application/octet-stream", size };
}

/** ImportForm::checkFile()'s serverFileExists(): `ls -l` answers. */
export async function serverFileExists(remote: Remote, path: string): Promise<boolean> {
  const r = await remote([`ls -l ${escapeshellarg(path)}`], false);
  return r.output !== null && r.output.trim() !== "";
}

// ── the Workflow ────────────────────────────────────────────────────────────

export interface ImportJobParams {
  /** The org's uuid. */
  orgId: string;
  databaseImport: {
    /** The import's id (Coolify's activity id). */
    id: number;
    /** The database's uuid. */
    database: string;
    /** The server's id: its connection is read inside the step. */
    serverId: string;
    commands: string[];
    cleanup: ImportCleanup;
    /** DP-196: the request's DatabaseOperationReservation, released after the cleanup. */
    reservation?: string;
  };
}

/** Whether a Workflow instance's parameters are an import's. */
export const isImportJob = (params: object): params is ImportJobParams => "databaseImport" in params;

/** The id of the Workflow instance of an import. */
export const importInstanceId = (databaseUuid: string, id: number | string): string => `database-import-${databaseUuid}-${id}`;

/** A new import id: a number, like an activity's (milliseconds, and three random digits). */
export const newImportId = (now: Date = new Date()): number => now.getTime() * 1000 + Math.floor(Math.random() * 1000);

/** What an import answers: Coolify's activity status (finished or error), the exit code and the log. */
export interface ImportJobResult {
  status: "finished" | "error";
  exitCode: number;
  output: string;
  finishedAt: string;
}

export interface ImportJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  now?: () => Date;
}

export interface ImportSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
}

/** The workflow instance binding's part an import's status reads. */
export interface WorkflowInstances {
  get(id: string): Promise<{ status(): Promise<{ status: string; output?: unknown; error?: unknown }> }>;
}

async function serverOf(deps: ImportJobDeps, orgId: string, serverId: string): Promise<{ uuid: string; conn: ExecutorConn } | null> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, async (tx) => {
      const c = await loadServerConnection(tx, orgId, deps.secret, serverId);
      return c ? { uuid: c.serverUuid, conn: c.conn } : null;
    });
  } finally {
    await db.dispose();
  }
}

/** remote_process() of the import, then CleanupDatabaseImport: each a step of the Workflow. */
export async function runImportJob(steps: ImportSteps, deps: ImportJobDeps, params: ImportJobParams): Promise<ImportJobResult> {
  const { orgId, databaseImport: job } = params;
  const ran = JSON.parse(
    await steps.do("import", async () => {
      const server = await serverOf(deps, orgId, job.serverId);
      if (!server) return JSON.stringify({ exitCode: 255, output: "Server not found." });
      const lines: string[] = [];
      try {
        const r = await execBatch(deps.executorFetch(server.uuid), server.conn, job.commands, IMPORT_COMMAND_TIMEOUT, (_stream, line) => void lines.push(line));
        if (r.error) lines.push(r.error);
        return JSON.stringify({ exitCode: r.exitCode, output: lines.join("\n") });
      } catch (e) {
        lines.push(e instanceof Error ? e.message : String(e));
        return JSON.stringify({ exitCode: 255, output: lines.join("\n") });
      }
    }),
  ) as { exitCode: number; output: string };
  // DatabaseImportFinished → CleanupDatabaseImport; a timed-out run or a lost connection stops the restore first.
  await steps.do("cleanup", async () => {
    const server = await serverOf(deps, orgId, job.serverId);
    if (!server) return "null";
    const commands = importCleanupCommands(job.cleanup, ran.exitCode === 124 || ran.exitCode === 255);
    await execBatch(deps.executorFetch(server.uuid), server.conn, commands).catch(() => undefined);
    return "null";
  });
  // DP-196: the database is free for another start, restart, import or backup.
  if (job.reservation) {
    await steps.do("release", async () => {
      const db = deps.db();
      try {
        await withOrg(db, orgId, (tx) => releaseDatabaseOperation(tx, job.database, job.reservation!));
      } finally {
        await db.dispose();
      }
      return "null";
    });
  }
  const output = redactSensitiveText(ran.output.length > KEPT_OUTPUT_CHARS ? ran.output.slice(-KEPT_OUTPUT_CHARS) : ran.output);
  return { status: ran.exitCode === 0 ? "finished" : "error", exitCode: ran.exitCode, output: output === "" ? "" : `${output}\n`, finishedAt: (deps.now?.() ?? new Date()).toISOString() };
}

/** dispatch of the import's activity: an instance of the deployment Workflow. */
export async function dispatchImportJob(env: { DEPLOYMENT_WORKFLOW?: { create(options: { id: string; params: ImportJobParams }): Promise<unknown> } }, params: ImportJobParams): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: importInstanceId(params.databaseImport.database, params.databaseImport.id), params });
}

/** showDatabaseImport()'s view of an import: null when there is none. */
export interface ImportStatus {
  id: number;
  status: string;
  exitCode: number | null;
  output: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** The import's status from its Workflow instance: queued, in_progress, finished, error or killed (ProcessStatus). */
export async function importStatus(workflows: WorkflowInstances | undefined, databaseUuid: string, id: string): Promise<ImportStatus | null> {
  if (!workflows || !/^\d{1,16}$/.test(id)) return null;
  let s: { status: string; output?: unknown; error?: unknown };
  try {
    s = await (await workflows.get(importInstanceId(databaseUuid, id))).status();
  } catch {
    return null;
  }
  const createdAt = new Date(Math.floor(Number(id) / 1000)).toISOString();
  const result = s.output && typeof s.output === "object" ? (s.output as Partial<ImportJobResult>) : null;
  switch (s.status) {
    case "queued":
      return { id: Number(id), status: "queued", exitCode: null, output: null, createdAt, finishedAt: null };
    case "complete":
      return { id: Number(id), status: result?.status ?? "finished", exitCode: result?.exitCode ?? null, output: result?.output ?? "", createdAt, finishedAt: result?.finishedAt ?? null };
    case "errored":
      return { id: Number(id), status: "error", exitCode: null, output: typeof s.error === "object" && s.error && "message" in s.error ? String((s.error as { message: unknown }).message) : null, createdAt, finishedAt: null };
    case "terminated":
      return { id: Number(id), status: "killed", exitCode: null, output: null, createdAt, finishedAt: null };
    case "unknown":
      return null;
    default:
      return { id: Number(id), status: "in_progress", exitCode: null, output: null, createdAt, finishedAt: null };
  }
}
