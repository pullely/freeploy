// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Database/{Import,ImportForm}.php,
// app/Http/Controllers/UploadController.php (the chunked upload of the import form) and
// resources/views/livewire/project/database/import-form.blade.php (Apache-2.0), modified.
//
// /v1/organizations/{org}/deploy/databases/{uuid}/import — the "Import backup" dialog of a standalone database's
// Backups page (DP-148), dispatched here by handleDatabases (databases.ts):
//
//   GET    /databases/{uuid}/import             Import::mount + ImportForm::mount: supported, the status, the SQLite
//                                               files, the usable S3 storages
//   POST   /databases/{uuid}/import/command     refreshRestoreCommandText(): the restore script for the options
//   POST   /databases/{uuid}/import/check       checkFile { path }: the path's checks, then `ls -l` on the server
//   POST   /databases/{uuid}/import/check-s3    checkS3File { s3StorageUuid, path }: the storage, the key, its size
//   POST   /databases/{uuid}/import/uploads     the upload form (multipart: file, upload_id; Dropzone's dz* chunk
//                                               fields): the chunk written to the server
//   POST   /databases/{uuid}/import             runImport / restoreFromS3 { source, uploadId | path | s3StorageUuid,
//                                               dumpAll, replaceExisting, keepOwners, restoreMysqlUsers, sqliteDatabase }
//   GET    /databases/{uuid}/import/{id}        the activity monitor: the import's status and output
//
// DP-198: and a service's database — the Import backup dialog of a service database's backups (Coolify's
// project.database.import with a ServiceDatabase: the container <name>-<service uuid> on the service's server) — at
// /v1/organizations/{org}/deploy/services/{uuid}/databases/{stack_service_uuid}/import[/…], dispatched by handleServices
// (services.ts) with the same routes.
//
// Coolify's policy: view, update (write). Here: deploy.resource.read and deploy.resource.write; a denial answers 404.
// Everything that runs on the server needs SSH_SESSION and DEPLOYMENT_WORKFLOW; without them those routes answer 501.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { canRunResourceJobs } from "../deployments/resource-jobs.js";
import { needsExecutor } from "../applications/resources.js";
import { orgPublicId } from "../ids.js";
import { s3Fetch, type S3Http } from "../s3-storages/connection.js";
import { s3ObjectSize } from "../s3-storages/objects.js";
import { loadServerConnection } from "../deployments/sql.js";
import { findImportStorage, findImportTarget, uploadChunkOf } from "../api-v1/database-imports.js";
import { orgRcloneServer, rcloneStorageFileSize } from "../s3-storages/rclone-storage.js";
import { buildRestoreCommand } from "../databases/import-commands.js";
import { importServerAccess } from "../databases/import-server.js";
import { forgetUpload, noteImportUpload, sqlReservations } from "../databases/operation-reservation.js";
import {
  DATABASE_IMPORT_MESSAGES,
  DatabaseImportError,
  allowsSourcePath,
  dispatchImportJob,
  importFailure,
  importStatus,
  newImportId,
  planImport,
  prepareImport,
  serverFileExists,
  stageUploadChunk,
  withImportReservation,
  validS3Key,
  validServerPath,
  type ImportRequest,
  type ImportTarget,
} from "../databases/imports.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

export const IMPORT_CONSOLE_MESSAGES = {
  ...DATABASE_IMPORT_MESSAGES,
  /** Freeploy's: the SSH executor and the Workflow are not bound. */
  unavailable: needsExecutor("Importing a backup"),
  selectFile: "Please select a file to import.",
  selectStorage: "Please select a storage.",
  providePath: "Please provide a file path.",
  storageAndPath: "Please select a storage and provide a path first.",
} as const;

/** ImportForm's resourceDbType of a standalone database: its type(). */
const resourceDbType = (engine: string): string => `standalone-${engine}`;

/** formatBytes() */
export function formatBytes(bytes: number, precision = 2): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${Number((bytes / 1024 ** i).toFixed(precision))} ${units[i]}`;
}

/** The org's transaction over the platform database; replaceable in tests. */
export type ImportOrgRunner = <T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

async function inOrgOfEnv<T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const bool = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);

/** The options of the form (camelCase, as the console sends them). */
function optionsOf(body: Record<string, unknown>): ImportRequest["options"] {
  return { dumpAll: bool(body.dumpAll), replaceExisting: bool(body.replaceExisting), keepOwners: bool(body.keepOwners), restoreMysqlUsers: bool(body.restoreMysqlUsers), sqliteDatabase: text(body.sqliteDatabase) };
}

async function target(env: Env, orgId: string, uuid: string, serviceUuid: string | undefined, inOrg: ImportOrgRunner): Promise<ImportTarget | null> {
  return inOrg(env, orgId, async (tx) => (serviceUuid === undefined ? await findImportTarget(tx, "standalone", uuid, undefined) : await findImportTarget(tx, "service", serviceUuid, uuid))?.restore ?? null);
}

/** The routes of a service's database: …/services/{uuid}/databases/{stack_service_uuid}/import[/…]. */
export const isServiceDatabaseImportRoute = (segments: readonly string[]): boolean => segments.length >= 4 && segments.length <= 5 && segments[1] === "databases" && segments[3] === "import";

/**
 * segments: what follows /databases ([uuid, "import", …]); for a service's database (DP-198) what follows /services
 * ([service uuid, "databases", stack_service_uuid, "import", …]).
 */
export async function handleDatabaseImports(env: Env, requestId: string, actor: ActorContext, orgId: string, segments: string[], request: Request, s3Http: S3Http = s3Fetch, inOrg: ImportOrgRunner = inOrgOfEnv): Promise<Response> {
  if (isServiceDatabaseImportRoute(segments)) {
    if (!UUID_RE.test(segments[0]!)) return errorResponse("not_found", "Not found", 404, requestId);
    return handleImports(env, requestId, actor, orgId, [segments[2]!, ...segments.slice(3)], request, s3Http, inOrg, segments[0]);
  }
  return handleImports(env, requestId, actor, orgId, segments, request, s3Http, inOrg);
}

async function handleImports(env: Env, requestId: string, actor: ActorContext, orgId: string, segments: string[], request: Request, s3Http: S3Http, inOrg: ImportOrgRunner, serviceUuid?: string): Promise<Response> {
  const [uuid, , sub, extra] = segments;
  const method = request.method;
  if (!uuid || !UUID_RE.test(uuid) || extra !== undefined) return errorResponse("not_found", "Not found", 404, requestId);
  const route = sub === undefined ? (method === "GET" ? "show" : method === "POST" ? "start" : null) : sub === "command" || sub === "check" || sub === "check-s3" || sub === "uploads" ? (method === "POST" ? sub : null) : /^\d{1,16}$/.test(sub) ? (method === "GET" ? "status" : null) : undefined;
  if (route === undefined) return errorResponse("not_found", "Not found", 404, requestId);
  if (route === null) return methodNotAllowed(requestId);
  const write = route !== "show" && route !== "status" && route !== "command";
  const auth = await authorizeDeploy(env, requestId, actor, orgId, write);
  if (!auth.ok) return auth.response;
  const fail = (e: unknown): Response => {
    const f = importFailure(e);
    return errorResponse(f.status === 501 ? "unsupported" : f.status >= 500 ? "internal_error" : "validation_failed", f.message, f.status, requestId);
  };
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  const unavailable = () => errorResponse("unsupported", IMPORT_CONSOLE_MESSAGES.unavailable, 501, requestId);

  try {
    const t = await target(env, orgId, uuid, serviceUuid, inOrg);
    if (!t) return notFound();
    switch (route) {
      case "show": {
        const storages = await inOrg(env, orgId, async (tx) => (await tx.execute<{ uuid: string; name: string; description: string | null }>("SELECT uuid, name, description FROM deploy.s3_storages WHERE is_usable = true ORDER BY id")).rows);
        return successResponse(
          {
            supported: t.type !== "unsupported",
            status: t.status,
            running: t.status.startsWith("running"),
            resourceDbType: resourceDbType(t.type),
            sqliteFiles: t.sqliteFiles ?? [],
            availableS3Storages: storages,
            restoreCommandText: t.type === "unsupported" ? "" : buildRestoreCommand({ type: t.type, image: t.image, sqliteFiles: t.sqliteFiles ?? [] }, "<temp_backup_file>", { dumpAll: false, replaceExisting: false, keepOwners: false, restoreMysqlUsers: false, sqliteDatabase: t.sqliteFiles?.[0] ?? null }),
            canRun: canRunResourceJobs(env),
            canUpdate: auth.canWrite,
          },
          requestId,
        );
      }
      case "command": {
        const body = await readJson(request);
        let command = "";
        try {
          command = t.type === "unsupported" ? "" : buildRestoreCommand({ type: t.type, image: t.image, sqliteFiles: t.sqliteFiles ?? [] }, "<temp_backup_file>", optionsOf(body));
        } catch {
          command = "";
        }
        return successResponse({ command }, requestId);
      }
      case "status": {
        const s = await importStatus(env.DEPLOYMENT_WORKFLOW?.get ? { get: (id) => env.DEPLOYMENT_WORKFLOW!.get!(id) } : undefined, t.uuid, sub!);
        return s ? successResponse(s, requestId) : errorResponse("not_found", IMPORT_CONSOLE_MESSAGES.notFound, 404, requestId);
      }
      default:
        break;
    }
    if (!canRunResourceJobs(env)) return unavailable();
    const server = async () => {
      if (t.serverId === null) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.invalidTarget, 400);
      const c = await inOrg(env, orgId, (tx) => loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, t.serverId!));
      if (!c) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.invalidTarget, 400);
      return importServerAccess(env, { uuid: c.serverUuid, conn: c.conn });
    };

    if (route === "check") {
      // checkFile()
      const path = String((await readJson(request)).path ?? "");
      if (!validServerPath(path) || !/^[a-zA-Z0-9.\-_/\s]+$/.test(path)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.invalidFilePath);
      if (!allowsSourcePath(auth.canWrite, orgPublicId(orgId), t.directorySuffix, path)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.ownBackupsOnly, 403);
      if (!(await serverFileExists((await server()).remote, path))) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.fileMissing);
      return successResponse({ path, message: IMPORT_CONSOLE_MESSAGES.fileExists }, requestId);
    }
    if (route === "check-s3") {
      // checkS3File()
      const body = await readJson(request);
      const storageUuid = text(body.s3StorageUuid);
      if (!storageUuid) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.selectStorage);
      const raw = String(body.path ?? "").trim();
      if (raw === "") throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.providePath);
      const key = raw.replace(/^\/+/, "");
      if (!validS3Key(key) || !/^[a-zA-Z0-9.\-_/\s+@=]+$/.test(key)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.invalidS3FilePath);
      if (!allowsSourcePath(auth.canWrite, orgPublicId(orgId), t.directorySuffix, key)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.ownBackupsOnly, 403);
      const storage = await inOrg(env, orgId, (tx) => findImportStorage(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, storageUuid));
      if (!storage) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.invalidStorage);
      // DP-338: an SFTP, FTPS or WebDAV storage is read with rclone on a server of the org.
      const rcloneServer = storage.rclone ? await orgRcloneServer(env, orgId) : null;
      const size = storage.rclone
        ? rcloneServer
          ? await rcloneStorageFileSize(rcloneServer, storage.rclone, key)
          : null
        : await s3ObjectSize({ endpoint: storage.endpoint, bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.usePathStyleEndpoint }, key, s3Http);
      if (size === null) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.s3FileMissing);
      return successResponse({ path: `/${key}`, size, message: `File found in the storage. Size: ${formatBytes(size)}` }, requestId);
    }
    if (route === "uploads") {
      const form = await request.formData();
      const all: Record<string, unknown> = {};
      form.forEach((v, k) => (all[k] = v));
      const file = all.file;
      const uploadId = text(all.upload_id);
      if (!(file instanceof File) || !uploadId || !/^[\da-fA-F]{8}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{4}-[\da-fA-F]{12}$/.test(uploadId)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.uploadFailedValidation);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const access = await server();
      const answer = await stageUploadChunk(access.remote, access.upload, t.uuid, uploadId, { name: file.name, bytes }, uploadChunkOf(all, bytes.length));
      // DP-196: what CleanupDatabaseImportUploads deletes after a day without an import.
      await noteImportUpload((fn) => inOrg(env, orgId, fn), orgId, t.uuid, uploadId, t.serverId!);
      return successResponse(answer.done ? { uploadId, done: 100, filename: answer.filename, mimeType: answer.mimeType, size: answer.size } : { uploadId, done: answer.percent }, requestId, answer.done ? 201 : 200);
    }

    // runImport() / restoreFromS3()
    const body = await readJson(request);
    const source = body.source;
    if (source !== "upload" && source !== "server" && source !== "s3") throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.selectFile);
    if (source === "s3" && (!text(body.s3StorageUuid) || !text(body.path))) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.storageAndPath);
    if (source === "server" && !text(body.path)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.selectFile);
    if (source === "upload" && !text(body.uploadId)) throw new DatabaseImportError(IMPORT_CONSOLE_MESSAGES.selectFile);
    const req: ImportRequest = { source, uploadId: text(body.uploadId), path: text(body.path), s3StorageUuid: text(body.s3StorageUuid), options: optionsOf(body) };
    const prepared = await inOrg(env, orgId, (tx) => prepareImport(tx, orgId, orgPublicId(orgId), env.DEPLOY_ENCRYPTION_KEY, t, req, auth.canWrite, (x, wanted) => findImportStorage(x, orgId, env.DEPLOY_ENCRYPTION_KEY, wanted)));
    const run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => inOrg(env, orgId, fn);
    const id = newImportId();
    // DP-196: DatabaseOperationReservation for the import, released by its Workflow after the cleanup.
    await withImportReservation(sqlReservations(run, orgId), t.uuid, async (reservation) => {
      const plan = await planImport(prepared, { remote: importServerAccess(env, prepared.server).remote, s3Http, uploadImported: (uploadId) => forgetUpload(run, t.uuid, uploadId) });
      await dispatchImportJob(env, { orgId, databaseImport: { id, database: t.uuid, serverId: prepared.server.id, commands: plan.commands, cleanup: plan.cleanup, ...(reservation ? { reservation } : {}) } });
    });
    return successResponse({ id, status: "queued", message: source === "s3" ? IMPORT_CONSOLE_MESSAGES.s3Restoring : IMPORT_CONSOLE_MESSAGES.queued }, requestId, 202);
  } catch (e) {
    return fail(e);
  }
}
