// Derived from coollabsio/coolify@91b7e3e:app/Support/DatabaseOperationReservation.php, app/Support/
// ResourceStartActivity.php (DATABASE_OPERATION_IN_PROGRESS_MESSAGE, QUEUED_STALE_AFTER_SECONDS,
// DATABASE_START_LOCK_SECONDS, IMPORT_MIN_STALE_AFTER_SECONDS), app/Actions/Database/{StartDatabase,RestartDatabase,
// StartDatabaseImport}.php (reserveOperation, dispatchReserved, operationInProgressError, expiredReservationError),
// app/Jobs/DatabaseBackupJob.php (databaseOperationInProgress, recordSkippedBackup's message) and
// app/Console/Commands/CleanupDatabaseImportUploads.php (Apache-2.0), modified.
//
// DP-196: one start, restart or import of a database at a time, and no backup meanwhile. Coolify reserves the database
// in its cache (database-operation-pending:{uuid}, Cache::add) between the request and the moment the queued action
// has created its activity, and the running activity blocks after that. Here the reservation is a row of
// deploy.database_operation_cache (820) taken by the request (or the Workflow run when nothing reserved it), extended
// when the run begins to the length an operation may take, and released when the run ends — so the row stands for
// Coolify's reservation and its live activity both; its expiry frees a run that died holding it.
//
// And CleanupDatabaseImportUploads: an upload staged on the server for an import, and not imported within a day, is
// deleted there by the hourly cron unless an operation holds the database (Coolify: unless it gets the import lock).
import {
  acquireDatabaseOperation,
  asPlatformAdmin,
  databaseOperationHeldByOther,
  forgetImportUpload,
  listExpiredImportUploads,
  recordImportUpload,
  releaseDatabaseOperation,
  renewDatabaseOperation,
  withOrg,
  type ExpiredImportUploadRow,
} from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor, type TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { escapeshellarg } from "../deployments/php.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { execBatch, type ExecutorConn, type ExecutorFetch } from "../executor.js";

export const RESERVATION_MESSAGES = {
  /** ResourceStartActivity::DATABASE_OPERATION_IN_PROGRESS_MESSAGE */
  inProgress: "Another start, restart or import of this database is already in progress.",
  /** DatabaseOperationReservation::EXPIRED_MESSAGE */
  expired: "The queued start or restart waited too long in the queue and was not run. Start the database again.",
  /** DatabaseBackupJob::handle()'s recordSkippedBackup() */
  backupSkipped: "Skipped: a start, restart or import of this database was in progress. A backup taken now could contain a partly restored database.",
} as const;

/** DatabaseOperationReservation::TTL_SECONDS (ResourceStartActivity::QUEUED_STALE_AFTER_SECONDS): a request's reservation. */
export const RESERVATION_TTL_SECONDS = 600;
/** ResourceStartActivity::DATABASE_START_LOCK_SECONDS: a start or restart that runs. */
export const START_OPERATION_SECONDS = 900;
/** ResourceStartActivity::IMPORT_MIN_STALE_AFTER_SECONDS: an import that runs. */
export const IMPORT_OPERATION_SECONDS = 7200;
/** CleanupDatabaseImportUploads::MAX_AGE_HOURS */
export const IMPORT_UPLOAD_MAX_AGE_SECONDS = 24 * 60 * 60;

export type OrgTx = <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

/** A database's reservation, over the org's transactions. */
export interface OperationReservations {
  /** acquire(): the new token, or null when another operation holds the database. */
  acquire(databaseUuid: string, ttlSeconds: number): Promise<string | null>;
  /** renew(): false when the token no longer holds the reservation. */
  renew(databaseUuid: string, token: string, ttlSeconds: number): Promise<boolean>;
  release(databaseUuid: string, token: string): Promise<void>;
  /** isHeldByOther() */
  heldByOther(databaseUuid: string, token?: string | null): Promise<boolean>;
}

export function sqlReservations(run: OrgTx, orgId: string): OperationReservations {
  return {
    acquire: async (uuid, ttl) => {
      const token = crypto.randomUUID();
      return (await run((tx) => acquireDatabaseOperation(tx, orgId, uuid, token, ttl))) ? token : null;
    },
    renew: (uuid, token, ttl) => run((tx) => renewDatabaseOperation(tx, uuid, token, ttl)),
    release: (uuid, token) => run((tx) => releaseDatabaseOperation(tx, uuid, token)),
    heldByOther: (uuid, token = null) => run((tx) => databaseOperationHeldByOther(tx, uuid, token)),
  };
}

/**
 * The run of a queued start or restart: the request's reservation renewed for the run (an expired or taken one stops
 * it, as StartDatabase::expiredReservationError() does), or — queued without one — a reservation taken now.
 * Answers the token that holds the database, or the reason the run must not go on.
 */
export async function holdForRun(reservations: OperationReservations, databaseUuid: string, token: string | undefined, ttlSeconds: number): Promise<{ token: string } | { refused: string }> {
  if (token !== undefined) {
    if (await reservations.renew(databaseUuid, token, ttlSeconds)) return { token };
    return { refused: (await reservations.heldByOther(databaseUuid, token)) ? RESERVATION_MESSAGES.inProgress : RESERVATION_MESSAGES.expired };
  }
  const held = await reservations.acquire(databaseUuid, ttlSeconds);
  return held === null ? { refused: RESERVATION_MESSAGES.inProgress } : { token: held };
}

// ── CleanupDatabaseImportUploads ────────────────────────────────────────────

/** An upload's chunk written to the server: the upload is (again) a day from its cleanup. */
export const noteImportUpload = (run: OrgTx, orgId: string, databaseUuid: string, uploadId: string, serverId: string | number): Promise<void> =>
  run((tx) => recordImportUpload(tx, orgId, databaseUuid, uploadId, serverId, IMPORT_UPLOAD_MAX_AGE_SECONDS));

/** An upload moved into an import: nothing is left to clean up. */
export const forgetUpload = (run: OrgTx, databaseUuid: string, uploadId: string): Promise<void> => run((tx) => forgetImportUpload(tx, databaseUuid, uploadId));

/** deleteDirectory() of the upload and deleteIfEmpty() of its database's folder, on the server. */
export function importUploadCleanupCommands(databaseUuid: string, uploadId: string): string[] {
  const database = `/tmp/database-import-uploads/${databaseUuid}`;
  return [`rm -rf -- ${escapeshellarg(`${database}/${uploadId}`)}`, `rmdir -- ${escapeshellarg(database)} 2>/dev/null || true`];
}

export interface UploadCleanupDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  secret: string | undefined;
  executorFetch(serverUuid: string): ExecutorFetch;
}

export interface UploadCleanupSummary {
  deleted: number;
  /** An operation holds the database, the server is gone, or its commands failed: kept for the next hour. */
  kept: number;
}

/** CleanupDatabaseImportUploads::handle() over the uploads Freeploy staged on the servers. */
export async function cleanupDatabaseImportUploads(deps: UploadCleanupDeps): Promise<UploadCleanupSummary> {
  const run = async <T>(fn: (db: TransactionalSqlExecutor) => Promise<T>): Promise<T> => {
    const db = deps.db();
    try {
      return await fn(db);
    } finally {
      await db.dispose();
    }
  };
  const expired = await run((db) => asPlatformAdmin(db, (tx) => listExpiredImportUploads(tx)));
  const summary: UploadCleanupSummary = { deleted: 0, kept: 0 };
  for (const u of expired) {
    const inOrg: OrgTx = (fn) => run((db) => withOrg(db, u.org_id, fn));
    try {
      if (await deleteUnlessImporting(deps, inOrg, u)) summary.deleted++;
      else summary.kept++;
    } catch {
      summary.kept++;
    }
  }
  return summary;
}

/** deleteUnlessImporting(): nothing while an operation holds the database; the row goes with the folder. */
async function deleteUnlessImporting(deps: UploadCleanupDeps, inOrg: OrgTx, u: ExpiredImportUploadRow): Promise<boolean> {
  if (await inOrg((tx) => databaseOperationHeldByOther(tx, u.database_uuid))) return false;
  const server = await inOrg((tx) => loadServerConnection(tx, u.org_id, deps.secret, u.server_id));
  if (!server) {
    // The server is gone, and the upload with it.
    await inOrg((tx) => forgetImportUpload(tx, u.database_uuid, u.upload_id));
    return true;
  }
  const r = await execBatch(deps.executorFetch(server.serverUuid), server.conn as ExecutorConn, importUploadCleanupCommands(u.database_uuid, u.upload_id));
  if (r.error || r.exitCode !== 0) return false;
  await inOrg((tx) => forgetImportUpload(tx, u.database_uuid, u.upload_id));
  return true;
}

/** ->hourly(): the cron's first tick of each hour, where the executor and the database are bound. */
export async function runImportUploadCleanupCron(env: Pick<Env, "SSH_SESSION" | "PLATFORM_DB" | "DEPLOY_ENCRYPTION_KEY">, at: Date): Promise<UploadCleanupSummary | null> {
  if (!env.SSH_SESSION || !env.PLATFORM_DB || at.getUTCMinutes() >= 2) return null;
  const platformDb = env.PLATFORM_DB;
  const sessions = env.SSH_SESSION;
  return cleanupDatabaseImportUploads({ db: () => createSqlExecutor(platformDb), secret: env.DEPLOY_ENCRYPTION_KEY, executorFetch: (uuid) => sessionFetch(sessions, uuid) });
}
