// Derived from coollabsio/coolify@91b7e3e:app/Support/DatabaseOperationReservation.php (key, acquire, isHeldByOther,
// renew, release) and app/Console/Commands/CleanupDatabaseImportUploads.php (Apache-2.0), modified.
//
// DP-196: deploy.database_operation_cache (820) — Coolify's cache entries of a database's operations as rows: the
// reservation database-operation-pending:{uuid} (a lease: an owner token and an expiry) and the import uploads staged
// on a server (database-import-upload:{db uuid}/{upload id}: the server and when it was last written). Each function
// takes the transaction of withOrg(), except listExpiredImportUploads(), read as the platform operator.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

type Id = string | number;

/** DatabaseOperationReservation::key() */
export const databaseOperationKey = (databaseUuid: string): string => `database-operation-pending:${databaseUuid}`;
/** The key of an upload staged on the server for an import. */
export const importUploadKey = (databaseUuid: string, uploadId: string): string => `database-import-upload:${databaseUuid}/${uploadId}`;

/**
 * DatabaseOperationReservation::acquire()'s Cache::add(): true when the reservation was free (no row, or an expired
 * one) and now holds `token` for `ttlSeconds`.
 */
export async function acquireDatabaseOperation(tx: SqlExecutor, orgId: string, databaseUuid: string, token: string, ttlSeconds: number): Promise<boolean> {
  const r = await tx.execute(
    `INSERT INTO deploy.database_operation_cache (org_id, key, value, expires_at) VALUES ($1, $2, jsonb_build_object('token', $3::text), now() + make_interval(secs => $4))
     ON CONFLICT (key) DO UPDATE SET org_id = EXCLUDED.org_id, value = EXCLUDED.value, expires_at = EXCLUDED.expires_at WHERE deploy.database_operation_cache.expires_at <= now()
     RETURNING key`,
    [orgId, databaseOperationKey(databaseUuid), token, ttlSeconds],
  );
  return r.rows.length > 0;
}

/** DatabaseOperationReservation::isHeldByOther(): a live reservation whose token is not `token`. */
export async function databaseOperationHeldByOther(tx: SqlExecutor, databaseUuid: string, token: string | null = null): Promise<boolean> {
  const r = await tx.execute<{ token: string | null }>("SELECT value ->> 'token' AS token FROM deploy.database_operation_cache WHERE key = $1 AND expires_at > now()", [databaseOperationKey(databaseUuid)]);
  const holder = r.rows[0];
  return holder !== undefined && holder.token !== token;
}

/** DatabaseOperationReservation::renew(): false when the reservation expired or another token holds it; else extended. */
export async function renewDatabaseOperation(tx: SqlExecutor, databaseUuid: string, token: string, ttlSeconds: number): Promise<boolean> {
  const r = await tx.execute(
    "UPDATE deploy.database_operation_cache SET expires_at = now() + make_interval(secs => $3) WHERE key = $1 AND value ->> 'token' = $2 AND expires_at > now() RETURNING key",
    [databaseOperationKey(databaseUuid), token, ttlSeconds],
  );
  return r.rows.length > 0;
}

/** DatabaseOperationReservation::release(): only the token's own reservation. */
export async function releaseDatabaseOperation(tx: SqlExecutor, databaseUuid: string, token: string): Promise<void> {
  await tx.execute("DELETE FROM deploy.database_operation_cache WHERE key = $1 AND value ->> 'token' = $2", [databaseOperationKey(databaseUuid), token]);
}

/** An upload written to the server: its row (re)written with the server and a life of `maxAgeSeconds` from now. */
export async function recordImportUpload(tx: SqlExecutor, orgId: string, databaseUuid: string, uploadId: string, serverId: Id, maxAgeSeconds: number): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.database_operation_cache (org_id, key, value, expires_at) VALUES ($1, $2, jsonb_build_object('serverId', $3::text, 'database', $4::text, 'upload', $5::text), now() + make_interval(secs => $6))
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
    [orgId, importUploadKey(databaseUuid, uploadId), String(serverId), databaseUuid, uploadId, maxAgeSeconds],
  );
}

// ── DP-220: a cache lock by its key (Cache::lock(), WithoutOverlapping) ─────

/** VolumeBackupJob::lockKey(): the key of WithoutOverlapping('volume-backup-<id>')->shared() and DeleteScheduledVolumeBackup's lock. */
export const volumeBackupLockKey = (backupId: string | number): string => `laravel-queue-overlap:volume-backup-${backupId}`;

/** Cache::lock($key, $ttl)->get(): true when the key was free (no row, or an expired one) and now holds `token`. */
export async function acquireCacheLock(tx: SqlExecutor, orgId: string, key: string, token: string, ttlSeconds: number): Promise<boolean> {
  const r = await tx.execute(
    `INSERT INTO deploy.database_operation_cache (org_id, key, value, expires_at) VALUES ($1, $2, jsonb_build_object('token', $3::text), now() + make_interval(secs => $4))
     ON CONFLICT (key) DO UPDATE SET org_id = EXCLUDED.org_id, value = EXCLUDED.value, expires_at = EXCLUDED.expires_at WHERE deploy.database_operation_cache.expires_at <= now()
     RETURNING key`,
    [orgId, key, token, ttlSeconds],
  );
  return r.rows.length > 0;
}

/** $lock->release(): only the token's own lock. */
export async function releaseCacheLock(tx: SqlExecutor, key: string, token: string): Promise<void> {
  await tx.execute("DELETE FROM deploy.database_operation_cache WHERE key = $1 AND value ->> 'token' = $2", [key, token]);
}

/** An upload imported (moved off its staging folder) or cleaned up: its row removed. */
export async function forgetImportUpload(tx: SqlExecutor, databaseUuid: string, uploadId: string): Promise<void> {
  await tx.execute("DELETE FROM deploy.database_operation_cache WHERE key = $1", [importUploadKey(databaseUuid, uploadId)]);
}

/** A staged upload not written to within its life. */
export interface ExpiredImportUploadRow extends SqlRow {
  org_id: string;
  server_id: string;
  database_uuid: string;
  upload_id: string;
}

/** CleanupDatabaseImportUploads' `lastModified() < cutoff`: the staged uploads whose row expired. As the platform operator. */
export async function listExpiredImportUploads(tx: SqlExecutor, limit = 200): Promise<ExpiredImportUploadRow[]> {
  const r = await tx.execute<ExpiredImportUploadRow>(
    `SELECT org_id::text AS org_id, value ->> 'serverId' AS server_id, value ->> 'database' AS database_uuid, value ->> 'upload' AS upload_id
       FROM deploy.database_operation_cache
      WHERE key LIKE 'database-import-upload:%' AND expires_at <= now()
      ORDER BY expires_at, key
      LIMIT $1`,
    [limit],
  );
  return r.rows;
}
