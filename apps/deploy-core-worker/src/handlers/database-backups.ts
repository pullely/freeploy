// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Database/{ScheduledBackups,CreateScheduledBackup,BackupEdit}.php,
// app/Livewire/Project/Database/Backup/{Index,ExecutionHistory}.php and app/Policies/DatabasePolicy.php (Apache-2.0), modified.
//
// /v1/organizations/{org}/deploy/databases/{uuid}/backups — a standalone database's backup schedules,
// dispatched here by handleDatabases (databases.ts):
//
//   GET    /databases/{uuid}/backups              Backup\Index + ScheduledBackups + ExecutionHistory: the schedules, the
//                                                 counts and the executions (read only: nothing runs a schedule yet)
//   POST   /databases/{uuid}/backups              CreateScheduledBackup::submit { frequency }
//   GET    /databases/{uuid}/backups/{backup}     BackupEdit: the schedule's settings and the storages it may use
//   PATCH  /databases/{uuid}/backups/{backup}     BackupEdit::submit (or instantSave), or — named by `action` —
//                                                 "toggleEnabled", "toggleS3"; storages as s3StorageUuids
//   POST   /databases/{uuid}/backups/{backup}     backupNow: queues DatabaseBackupJob (DP-145) where the SSH executor
//                                                 and the deployment Workflow are bound; else 501
//   DELETE /databases/{uuid}/backups/{backup}?delete_associated_backups_locally=…&delete_associated_backups_s3=…
//                                                 BackupEdit::delete (DeleteScheduledDatabaseBackup)
//
// DP-221: the same BackupEdit for a service's database, opened from the service's Backups page (VolumeBackup\Index's
// schedule modal: <livewire:project.database.backup-edit>), dispatched by handleServices:
//
//   GET|PATCH|POST|DELETE /services/{uuid}/databases/{stack_service_uuid}/backups/{backup}
//
// DP-314: and a new schedule of a service's database (CreateScheduledBackup with :service, the service's Backups page):
//
//   POST   /services/{uuid}/databases/{stack_service_uuid}/backups   { frequency }
//
// Coolify's policy: view, manageBackups (write), delete (write). Here:
// deploy.resource.read and deploy.resource.write; a denial answers 404.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  withOrg,
  findDatabaseByUuid,
  listDatabaseBackups,
  findDatabaseBackup,
  insertDatabaseBackup,
  updateDatabaseBackup,
  setDatabaseBackupEnabled,
  availableBackupS3Storages,
  databaseBackupStorages,
  databaseBackupStorageIds,
  syncScheduleS3Storages,
  listDatabaseBackupExecutions,
  databaseBackupFiles,
  deleteDatabaseBackup,
  serverTimezone,
  findServiceDatabaseForBackupEdit,
  SERVICE_DATABASE_MORPH_CLASS,
  DATABASE_TABLES,
  findBackupExecutionFile,
  localBackupFilenames,
  backupExecutionsWithLiveS3Copies,
  databaseBackupExecutionLiveS3Copies,
} from "@saas/db/deploy";
import { loadServerConnection } from "../deployments/sql.js";
import { BACKUP_FILES_MESSAGES, deleteExecutionS3Copies, deleteExecutionWithFiles, deleteLocalBackupFiles } from "../databases/backup-files.js";
import { orgRcloneServer } from "../s3-storages/rclone-storage.js";
import { importServerAccess } from "../databases/import-server.js";
import { downloadBackup, type BackupDownloadDeps } from "../databases/backup-download.js";
import { orgFileDownloadStorage, prepareBackupDownloadLink } from "../s3-storages/file-downloads.js";
import { downloadFile, instantRemoteProcess } from "../executor.js";
import { contentDisposition } from "../s3-storages/curl-transfer.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { canRunResourceJobs } from "../deployments/resource-jobs.js";
import { dispatchBackupJob, serviceBackupEngine, serviceDatabaseType } from "../databases/backup-job.js";
import type { DeployDatabaseRow } from "@saas/db/deploy";
import { BACKUP_MESSAGES, BackupError, backupNow, backupSolutionAvailable, createBackup, createServiceDatabaseBackup, deleteBackup, listBackups, saveBackup, showBackup, toggleBackup, type DatabaseBackupStore } from "../databases/backups.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

export type DatabaseBackupRunner = <T>(env: Env, orgId: string, fn: (store: DatabaseBackupStore) => Promise<T>, serviceUuid?: string) => Promise<T>;

/**
 * DP-221: a service's database as BackupEdit reads it — the engine its databaseType() dumps (none: no backup solution),
 * the ServiceDatabase morph class, the service's server, and $isServiceSqlDatabase.
 */
async function findServiceBackupDatabase(tx: SqlExecutor, serviceUuid: string, uuid: string): Promise<DeployDatabaseRow | null> {
  const d = await findServiceDatabaseForBackupEdit(tx, serviceUuid, uuid);
  if (!d) return null;
  const type = serviceDatabaseType(d.image, d.custom_type);
  const engine = serviceBackupEngine(type);
  if (!engine) return null;
  return {
    engine,
    id: d.id,
    uuid: d.uuid,
    name: d.human_name || d.name,
    status: d.status,
    server_id: d.server_id,
    environment_uuid: d.environment_uuid,
    project_uuid: d.project_uuid,
    backup_morph_class: SERVICE_DATABASE_MORPH_CLASS,
    service_sql_database: ["postgres", "mysql", "mariadb"].some((t) => type.includes(t)),
    service_type: d.service_type ?? null,
  } as unknown as DeployDatabaseRow;
}

/** The database a route names: a standalone database, or a service's (DP-221). */
const findBackupDatabase = (tx: SqlExecutor, uuid: string, serviceUuid?: string): Promise<DeployDatabaseRow | null> => (serviceUuid ? findServiceBackupDatabase(tx, serviceUuid, uuid) : findDatabaseByUuid(tx, uuid));
const backupMorphOf = (db: DeployDatabaseRow): string => (db as { backup_morph_class?: string }).backup_morph_class ?? DATABASE_TABLES[db.engine].morphClass;

/** DP-221: …/services/{uuid}/databases/{stack_service_uuid}/backups/{backup}; DP-314: …/backups (a new schedule). */
export const isServiceDatabaseBackupRoute = (segments: readonly string[]): boolean => (segments.length === 5 || segments.length === 4) && segments[1] === "databases" && segments[3] === "backups";

/** The store of a transaction of withOrg() (exported for tests). */
export function sqlStore(tx: SqlExecutor, orgId: string, serviceUuid?: string): DatabaseBackupStore {
  return {
    findDatabase: (uuid) => findBackupDatabase(tx, uuid, serviceUuid),
    list: (type, id) => listDatabaseBackups(tx, type, id),
    find: (type, id, uuid) => findDatabaseBackup(tx, type, id, uuid),
    insert: (b) => insertDatabaseBackup(tx, { ...b, orgId }),
    update: (id, changes) => updateDatabaseBackup(tx, id, changes),
    setEnabled: (id, enabled) => setDatabaseBackupEnabled(tx, id, enabled),
    availableStorages: (ids) => availableBackupS3Storages(tx, ids),
    storagesOf: (ids) => databaseBackupStorages(tx, ids),
    storageIds: (id) => databaseBackupStorageIds(tx, id),
    syncStorages: (id, ids) => syncScheduleS3Storages(tx, "database", id, ids, orgId),
    executions: (type, id, limit) => listDatabaseBackupExecutions(tx, type, id, limit),
    files: (id) => databaseBackupFiles(tx, id),
    delete: (id) => deleteDatabaseBackup(tx, id),
    timezone: (serverId) => serverTimezone(tx, serverId),
  };
}

export const runDatabaseBackupsInOrg: DatabaseBackupRunner = async (env, orgId, fn, serviceUuid) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn(sqlStore(tx, orgId, serviceUuid)));
  } finally {
    await db.dispose();
  }
};

interface Op {
  write: boolean;
  status?: number;
  run: (store: DatabaseBackupStore, canWrite: boolean, body: Record<string, unknown>) => Promise<object | null>;
}

const flag = (v: string | null): boolean => v === "1" || v === "true";

/**
 * segments: what follows /databases, from the database's uuid on ([uuid, "backups", …]); for a service's database
 * (DP-221) what follows /services ([service uuid, "databases", stack_service_uuid, "backups", backup]).
 */
export async function handleDatabaseBackups(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  segments: string[],
  request: Request,
  runner: DatabaseBackupRunner = runDatabaseBackupsInOrg,
): Promise<Response> {
  let serviceUuid: string | undefined;
  if (isServiceDatabaseBackupRoute(segments)) {
    if (!UUID_RE.test(segments[0]!)) return errorResponse("not_found", "Not found", 404, requestId);
    serviceUuid = segments[0]!;
    segments = segments.length === 5 ? [segments[2]!, "backups", segments[4]!] : [segments[2]!, "backups"];
  }
  const [uuid, , backup] = segments;
  const method = request.method;
  const afterCommit: Array<() => Promise<void>> = [];
  const query = new URL(request.url).searchParams;
  const on = (methods: Record<string, Op>): Op | null => methods[method] ?? null;
  let op: Op | null | undefined;
  if (!uuid || !UUID_RE.test(uuid)) op = undefined;
  else if (segments.length === 2 && !serviceUuid) {
    op = on({
      GET: { write: false, run: async (s, canWrite) => ((r) => r && { ...r, canUpdate: canWrite, canManageBackups: canWrite, canDelete: canWrite })(await listBackups(s, uuid)) },
      POST: { write: true, status: 201, run: (s, _w, body) => createBackup(s, uuid, body) },
    });
  } else if (segments.length === 2 && serviceUuid) {
    // DP-314: CreateScheduledBackup with :service — a schedule of one of the service's databases.
    op = on({ POST: { write: true, status: 201, run: (s, _w, body) => createServiceDatabaseBackup(s, uuid, body) } });
  } else if (segments.length === 3 && UUID_RE.test(backup!)) {
    op = on({
      GET: { write: false, run: async (s, canWrite) => ((b) => b && { backup: b, canManageBackups: canWrite, canDelete: canWrite })(await showBackup(s, uuid, backup!)) },
      PATCH: {
        write: true,
        run: (s, _w, body) => {
          const { action, ...fields } = body;
          if (action === "toggleEnabled") return toggleBackup(s, uuid, backup!);
          if (action === "toggleS3") return saveBackup(s, uuid, backup!, fields, true);
          if (action === undefined || action === null || action === "submit" || action === "instantSave") return saveBackup(s, uuid, backup!, fields);
          throw new BackupError("The selected action is invalid.", 422, { action: ["The selected action is invalid."] });
        },
      },
      POST: {
        write: true,
        // DP-145: DatabaseBackupJob::dispatch() once the transaction is done.
        run: async (s) => {
          const queued = await backupNow(s, uuid, backup!, canRunResourceJobs(env));
          if (queued) afterCommit.push(() => dispatchBackupJob(env, { orgId, backup: queued.queue.backup, trigger: "manual" }));
          return queued && { message: queued.message };
        },
      },
      DELETE: { write: true, run: (s) => deleteBackup(s, uuid, backup!, { local: flag(query.get("delete_associated_backups_locally")), s3: flag(query.get("delete_associated_backups_s3")) }) },
    });
    const options = { local: flag(query.get("delete_associated_backups_locally")), s3: flag(query.get("delete_associated_backups_s3")) };
    // DP-148: DeleteScheduledDatabaseBackup with the files, where the SSH executor and the Workflow are bound.
    if (method === "DELETE" && canRunResourceJobs(env) && (options.local || options.s3)) {
      const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
      if (!auth.ok) return auth.response;
      return backupFilesResponse(requestId, () => deleteScheduleWithFiles(env, orgId, uuid, backup!, options, serviceUuid));
    }
  } else if (serviceUuid) {
    op = undefined;
  } else if (segments.length === 6 && UUID_RE.test(backup!) && segments[3] === "executions" && UUID_RE.test(segments[4]!) && segments[5] === "download") {
    // DP-195: download.backup — the local file streamed from the server, else a link to an S3 copy.
    if (method !== "GET") return methodNotAllowed(requestId);
    const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
    if (!auth.ok) return auth.response;
    if (!env.SSH_SESSION || !env.PLATFORM_DB) return errorResponse("unsupported", BACKUP_DOWNLOAD_UNAVAILABLE, 501, requestId);
    return backupDownloadResponse(env, requestId, orgId, uuid!, backup!, segments[4]!);
  } else if (segments.length === 5 && UUID_RE.test(backup!) && segments[3] === "executions" && UUID_RE.test(segments[4]!)) {
    // DP-148: BackupExecutions::deleteBackup()
    if (method !== "DELETE") return methodNotAllowed(requestId);
    const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
    if (!auth.ok) return auth.response;
    return backupFilesResponse(requestId, () => deleteExecution(env, orgId, uuid!, backup!, segments[4]!, flag(query.get("delete_s3"))));
  }
  if (op === undefined) return errorResponse("not_found", "Not found", 404, requestId);
  if (op === null) return methodNotAllowed(requestId);

  const auth = await authorizeDeploy(env, requestId, actor, orgId, op.write);
  if (!auth.ok) return auth.response;
  const run = op.run;
  try {
    const body = method === "POST" || method === "PATCH" ? await readJson(request) : {};
    const data = await runner(env, orgId, (s) => run(s, auth.canWrite, body), serviceUuid);
    for (const job of afterCommit) await job();
    return data ? successResponse(data, requestId, op.status ?? 200) : errorResponse("not_found", "Not found", 404, requestId);
  } catch (e) {
    if (e instanceof BackupError) {
      return errorResponse(e.status === 501 ? "unsupported" : "validation_failed", e.message, e.status, requestId, e.fields ? { fields: e.fields } : undefined);
    }
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}

// ── DP-195: downloading a backup ────────────────────────────────────────────

export const BACKUP_DOWNLOAD_UNAVAILABLE = "Downloading a backup needs the SSH executor, which is not available here.";

/**
 * download.backup's answer: the file (application/octet-stream, as an attachment), or — for an S3 copy — the presigned
 * link as `{ redirect }` (the console opens it: a fetch with the session's bearer token cannot follow a redirect to
 * the storage), or Coolify's message with its status.
 */
export async function backupDownloadResponse(env: Env, requestId: string, orgId: string, uuid: string, backupUuid: string, executionUuid: string, deps?: Partial<BackupDownloadDeps>): Promise<Response> {
  const found = await orgTx(env, orgId, async (tx) => {
    const db = await findDatabaseByUuid(tx, uuid);
    if (!db || !backupSolutionAvailable(db.engine)) return null;
    const backup = await findDatabaseBackup(tx, DATABASE_TABLES[db.engine].morphClass, db.id, backupUuid);
    return backup ? { serverId: db.server_id, backup } : null;
  });
  if (!found) return errorResponse("not_found", "Not found", 404, requestId);
  const result = await downloadBackup(
    {
      orgId,
      secret: env.DEPLOY_ENCRYPTION_KEY,
      inOrg: (fn) => orgTx(env, orgId, fn),
      server: async () => {
        if (found.serverId === null) return null;
        const c = await orgTx(env, orgId, (tx) => loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, found.serverId!));
        return c ? { uuid: c.serverUuid, conn: c.conn } : null;
      },
      download: (server, path) => downloadFile(sessionFetch(env.SSH_SESSION!, server.uuid), server.conn, path),
      // DP-338: the server copies an SFTP, FTPS or WebDAV copy with rclone before it streams it.
      remote: (server) => (commands, throwError, timeout) => instantRemoteProcess(sessionFetch(env.SSH_SESSION!, server.uuid), server.conn, commands, timeout === undefined ? { throwError } : { throwError, timeout }),
      // DP-326: the org's download storage, when it has one.
      downloadStorageLink: async (server, path) => {
        const storage = await orgTx(env, orgId, (tx) => orgFileDownloadStorage(tx, orgId, env.DEPLOY_ENCRYPTION_KEY));
        if (!storage) return null;
        const fetcher = sessionFetch(env.SSH_SESSION!, server.uuid);
        return prepareBackupDownloadLink(storage, (commands, throwError, timeout) => instantRemoteProcess(fetcher, server.conn, commands, timeout === undefined ? { throwError } : { throwError, timeout }), path);
      },
      ...deps,
    },
    { id: String(found.backup.id), s3_storage_id: found.backup.s3_storage_id, save_s3: found.backup.save_s3, disable_local_backup: found.backup.disable_local_backup },
    executionUuid,
  );
  if (result.kind === "file") {
    // Coolify's header; a name a header cannot carry as it is takes FileDownloadStorageService::contentDisposition().
    const plain = /^[\x20-\x7e]*$/.test(result.filename) && !result.filename.includes('"');
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-disposition": plain ? `attachment; filename="${result.filename}"` : contentDisposition(result.filename),
      "x-request-id": requestId,
    };
    if (result.size > 0) headers["content-length"] = String(result.size);
    return new Response(result.body, { status: 200, headers });
  }
  if (result.kind === "redirect") return successResponse({ redirect: result.url }, requestId);
  return errorResponse(result.status === 404 ? "not_found" : "internal_error", result.message, result.status, requestId);
}

// ── DP-148: deleting backup files ───────────────────────────────────────────

async function orgTx<T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** A delete's answer: null for 404, or Coolify's message; a failure is "Failed to delete backup: …". */
async function backupFilesResponse(requestId: string, run: () => Promise<{ deleted: true; message: string } | null>): Promise<Response> {
  try {
    const data = await run();
    return data ? successResponse(data, requestId) : errorResponse("not_found", "Not found", 404, requestId);
  } catch (e) {
    if (e instanceof BackupError) return errorResponse(e.status === 501 ? "unsupported" : "validation_failed", e.message, e.status, requestId);
    return errorResponse("validation_failed", `${BACKUP_FILE_MESSAGES.failed}${e instanceof Error ? e.message : String(e)}`, 422, requestId);
  }
}

export const BACKUP_FILE_MESSAGES = {
  /** BackupExecutions::deleteBackup() and BackupEdit::delete() */
  failed: "Failed to delete backup: ",
  executionNotFound: "Backup execution not found.",
  executionDeleted: "Backup deleted.",
} as const;

/** The database, its schedule and the server's connection (when `needServer`), in one transaction. */
async function loadForDelete(env: Env, orgId: string, uuid: string, backupUuid: string, read: (tx: SqlExecutor, backupId: string) => Promise<{ needServer: boolean }>, serviceUuid?: string) {
  return orgTx(env, orgId, async (tx) => {
    const db = await findBackupDatabase(tx, uuid, serviceUuid);
    if (!db || !backupSolutionAvailable(db.engine)) return null;
    const backup = await findDatabaseBackup(tx, backupMorphOf(db), db.id, backupUuid);
    if (!backup) return null;
    const { needServer } = await read(tx, String(backup.id));
    const connection = needServer && db.server_id !== null ? await loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, db.server_id) : null;
    return { backupId: String(backup.id), server: connection ? { uuid: connection.serverUuid, conn: connection.conn } : null };
  });
}

const fileDeps = (env: Env, orgId: string) => ({ orgId, secret: env.DEPLOY_ENCRYPTION_KEY, inOrg: <T>(fn: (tx: SqlExecutor) => Promise<T>) => orgTx(env, orgId, fn), rcloneServer: () => orgRcloneServer(env, orgId) });

/** BackupEdit::delete() → DeleteScheduledDatabaseBackup: the local files (the server must exist), the S3 copies, then the rows. */
async function deleteScheduleWithFiles(env: Env, orgId: string, uuid: string, backupUuid: string, options: { local: boolean; s3: boolean }, serviceUuid?: string): Promise<{ deleted: true; message: string } | null> {
  let filenames: string[] = [];
  let s3Executions: string[] = [];
  const found = await loadForDelete(env, orgId, uuid, backupUuid, async (tx, backupId) => {
    filenames = options.local ? await localBackupFilenames(tx, backupId) : [];
    s3Executions = options.s3 ? await backupExecutionsWithLiveS3Copies(tx, backupId) : [];
    return { needServer: filenames.length > 0 };
  }, serviceUuid);
  if (!found) return null;
  if (filenames.length > 0) {
    if (!found.server) throw new Error(BACKUP_FILES_MESSAGES.serverUnavailable);
    await deleteLocalBackupFiles(importServerAccess(env, found.server).remote, filenames);
  }
  if (s3Executions.length > 0) await deleteExecutionS3Copies(fileDeps(env, orgId), s3Executions);
  await orgTx(env, orgId, (tx) => deleteDatabaseBackup(tx, found.backupId));
  return { deleted: true, message: BACKUP_MESSAGES.deleted };
}

/**
 * BackupExecutions::deleteBackup(): the local file (the server must exist), the S3 copies when asked, then the row.
 * Without the SSH executor and the Workflow, a file left on the server or on S3 answers 501, as a schedule's delete does.
 */
async function deleteExecution(env: Env, orgId: string, uuid: string, backupUuid: string, executionUuid: string, deleteS3: boolean): Promise<{ deleted: true; message: string } | null> {
  let x: Awaited<ReturnType<typeof findBackupExecutionFile>> = null;
  let liveCopies = 0;
  const found = await loadForDelete(env, orgId, uuid, backupUuid, async (tx, backupId) => {
    x = await findBackupExecutionFile(tx, backupId, executionUuid);
    liveCopies = x ? await databaseBackupExecutionLiveS3Copies(tx, x.id) : 0;
    return { needServer: !!x && !!x.filename && !x.local_storage_deleted };
  });
  if (!found) return null;
  const execution = x as Awaited<ReturnType<typeof findBackupExecutionFile>>;
  if (!execution) throw new BackupError(BACKUP_FILE_MESSAGES.executionNotFound, 404);
  const hasLocal = !!execution.filename && !execution.local_storage_deleted;
  if (!canRunResourceJobs(env)) {
    if (hasLocal) throw new BackupError(BACKUP_MESSAGES.deleteLocal, 501);
    if (deleteS3 && liveCopies > 0) throw new BackupError(BACKUP_MESSAGES.deleteS3, 501);
  }
  if (hasLocal && !found.server) throw new Error(BACKUP_FILES_MESSAGES.backupServerUnavailable);
  await deleteExecutionWithFiles(fileDeps(env, orgId), hasLocal ? importServerAccess(env, found.server!).remote : null, execution, deleteS3);
  return { deleted: true, message: BACKUP_FILE_MESSAGES.executionDeleted };
}
