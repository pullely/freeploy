// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ImageRescanJob.php (targets' previews, applyRetention, rollbackList,
// existingPreviews, deleteUnusedSboms, refreshCountsAfterEndedIgnores), app/Models/Server.php (applications: the
// additional destinations) and app/Jobs/ServerManagerJob.php (the servers whose daily rescan the cron reads) (Apache-2.0),
// modified.
//
// DP-216: what the daily rescan reads and writes besides the scan itself. Every function but listServersToRescan takes
// the transaction of withOrg(); that one is read as the platform operator. Times are given by the caller (the job's
// clock), as UTC without a zone, the way Laravel stores them. No migration: 500's tables.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const PLACEHOLDER_IP = "1.2.3.4";

/** A Date as a `timestamp(0) without time zone` parameter (UTC). */
const utc = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");

// ── the cron ────────────────────────────────────────────────────────────────

export interface ServerToRescanRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  server_timezone: string | null;
  /** ImageRescanJob::canRunOn(): scanning on, not transferred away, functional. */
  can_run: boolean;
}

/** ServerManagerJob: the servers with an address and scanning on (the cron reads the rest). */
export async function listServersToRescan(tx: SqlExecutor): Promise<ServerToRescanRow[]> {
  const r = await tx.execute<ServerToRescanRow>(
    `SELECT s.id::text AS id, s.uuid, s.org_id::text AS org_id, st.server_timezone,
            (st.is_reachable AND st.is_usable AND NOT st.force_disabled
              AND coalesce(s.server_metadata::jsonb #>> '{transfer,status}', '') <> 'transferred') AS can_run
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.deleted_at IS NULL AND s.ip IS NOT NULL AND s.ip <> '' AND s.ip <> $1 AND st.is_image_scan_enabled
      ORDER BY s.id`,
    [PLACEHOLDER_IP],
  );
  return r.rows;
}

// ── the owners of the running containers ────────────────────────────────────

/** DB::table('additional_destinations')->where('server_id', …)->pluck('application_id') */
export async function listAdditionalDestinationApplicationIds(tx: SqlExecutor, serverId: string | number): Promise<number[]> {
  const r = await tx.execute<{ id: number }>("SELECT application_id::float8 AS id FROM deploy.additional_destinations WHERE server_id = $1 ORDER BY id", [serverId]);
  return r.rows.map((x) => Number(x.id));
}

/** ApplicationPreview::where('application_id', …)->pluck('pull_request_id'), for each application (existingPreviews()). */
export async function listPreviewPullRequests(tx: SqlExecutor, applicationIds: readonly number[]): Promise<Array<{ application_id: number; pull_request_id: number }>> {
  if (applicationIds.length === 0) return [];
  const r = await tx.execute<{ application_id: number; pull_request_id: number }>(
    "SELECT application_id::float8 AS application_id, pull_request_id FROM deploy.application_previews WHERE deleted_at IS NULL AND application_id = ANY($1::bigint[]) ORDER BY id",
    [applicationIds],
  );
  return r.rows.map((x) => ({ application_id: Number(x.application_id), pull_request_id: Number(x.pull_request_id) }));
}

// ── retention ───────────────────────────────────────────────────────────────

export interface RetentionScanRow extends SqlRow {
  id: number;
  resource_type: string;
  resource_id: number;
  image_id: string;
  image_ref: string;
  deployment_queue_id: number | null;
  /** deploymentQueue:id,pull_request_id */
  deployment_pull_request_id: number | null;
}

/**
 * The scans of this server, grouped as applyRetention() reads them: each (resource_type, resource_id) with its rows by
 * coalesce(scanned_at, updated_at) desc, id desc.
 */
export async function listServerScansForRetention(tx: SqlExecutor, serverId: string | number): Promise<RetentionScanRow[]> {
  const r = await tx.execute<RetentionScanRow>(
    `SELECT x.id::float8 AS id, x.resource_type, x.resource_id::float8 AS resource_id, x.image_id, x.image_ref,
            x.deployment_queue_id::float8 AS deployment_queue_id, q.pull_request_id AS deployment_pull_request_id
       FROM deploy.image_scans x LEFT JOIN deploy.application_deployment_queues q ON q.id = x.deployment_queue_id
      WHERE x.server_id = $1
      ORDER BY x.resource_type, x.resource_id, coalesce(x.scanned_at, x.updated_at) DESC, x.id DESC`,
    [serverId],
  );
  return r.rows.map((x) => ({
    ...x,
    id: Number(x.id),
    resource_id: Number(x.resource_id),
    deployment_queue_id: x.deployment_queue_id === null ? null : Number(x.deployment_queue_id),
    deployment_pull_request_id: x.deployment_pull_request_id === null ? null : Number(x.deployment_pull_request_id),
  }));
}

/** $server->settings?->disable_application_image_retention */
export async function serverImageRetentionDisabled(tx: SqlExecutor, serverId: string | number): Promise<boolean> {
  const r = await tx.execute<{ disabled: boolean | null }>("SELECT disable_application_image_retention AS disabled FROM deploy.server_settings WHERE server_id = $1 ORDER BY id LIMIT 1", [serverId]);
  return r.rows[0]?.disabled === true;
}

export interface RetentionApplicationRow extends SqlRow {
  id: number;
  uuid: string;
  docker_registry_image_name: string | null;
  /** application_settings.docker_images_to_keep; null without a settings row. */
  docker_images_to_keep: number | null;
}

/** Application::withTrashed()->with('settings')->find($id) */
export async function findRetentionApplication(tx: SqlExecutor, applicationId: number): Promise<RetentionApplicationRow | null> {
  const r = await tx.execute<RetentionApplicationRow>(
    `SELECT a.id::float8 AS id, a.uuid, a.docker_registry_image_name,
            (SELECT x.docker_images_to_keep FROM deploy.application_settings x WHERE x.application_id = a.id ORDER BY x.id LIMIT 1) AS docker_images_to_keep
       FROM deploy.applications a WHERE a.id = $1`,
    [applicationId],
  );
  const row = r.rows[0];
  return row === undefined ? null : { ...row, id: Number(row.id) };
}

/** rollbackList()'s deployments: the application's finished deployments that are not previews, newest first. */
export async function listFinishedDeploymentCommits(tx: SqlExecutor, applicationId: number): Promise<Array<{ id: number; commit: string | null }>> {
  const r = await tx.execute<{ id: number; commit: string | null }>(
    `SELECT id::float8 AS id, "commit" FROM deploy.application_deployment_queues
      WHERE application_id = $1 AND pull_request_id = 0 AND status = 'finished'
      ORDER BY created_at DESC, id DESC`,
    [String(applicationId)],
  );
  return r.rows.map((x) => ({ id: Number(x.id), commit: x.commit }));
}

/** ImageScan::where('server_id', …)->whereKey($ids)->delete() */
export async function deleteServerScans(tx: SqlExecutor, serverId: string | number, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await tx.execute("DELETE FROM deploy.image_scans WHERE server_id = $1 AND id = ANY($2::bigint[]) RETURNING id", [serverId, ids]);
  return r.rows.length;
}

// ── unused SBOMs ────────────────────────────────────────────────────────────

/** deleteUnusedSboms(): the SBOMs of this server that no scan uses and that were not used since `before`. */
export async function listUnusedSboms(tx: SqlExecutor, serverId: string | number, before: Date, limit: number): Promise<Array<{ id: number; image_id: string }>> {
  const r = await tx.execute<{ id: number; image_id: string }>(
    `SELECT b.id::float8 AS id, b.image_id FROM deploy.image_sboms b
      WHERE b.server_id = $1 AND b.last_used_at < $2::timestamp
        AND NOT EXISTS (SELECT 1 FROM deploy.image_scans x WHERE x.image_sbom_id = b.id)
      ORDER BY b.id LIMIT $3`,
    [serverId, utc(before), limit],
  );
  return r.rows.map((x) => ({ id: Number(x.id), image_id: x.image_id }));
}

/** The rows of the deleted files, unless a scan took one meanwhile. */
export async function deleteUnusedSboms(tx: SqlExecutor, serverId: string | number, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  const r = await tx.execute(
    `DELETE FROM deploy.image_sboms b WHERE b.server_id = $1 AND b.id = ANY($2::bigint[])
        AND NOT EXISTS (SELECT 1 FROM deploy.image_scans x WHERE x.image_sbom_id = b.id) RETURNING id`,
    [serverId, ids],
  );
  return r.rows.length;
}

// ── ended ignores ───────────────────────────────────────────────────────────

/**
 * refreshCountsAfterEndedIgnores(): the org's ignores that ended in the two days before `now` — by their end date, or by
 * the `signalDays` after which an ignore no longer covers a problem with an exploit signal.
 */
export async function listEndedImageScanIgnores(tx: SqlExecutor, now: Date, signalDays: number): Promise<Array<{ id: number; resource_type: string | null; resource_id: number | null }>> {
  const day = 86_400_000;
  const signalLimit = new Date(now.getTime() - signalDays * day);
  const r = await tx.execute<{ id: number; resource_type: string | null; resource_id: number | null }>(
    `SELECT id::float8 AS id, resource_type, resource_id::float8 AS resource_id FROM deploy.image_scan_ignores
      WHERE (expires_at IS NOT NULL AND expires_at <= $1::timestamp AND expires_at > $2::timestamp)
         OR (created_at <= $3::timestamp AND created_at > $4::timestamp AND (expires_at IS NULL OR expires_at > $2::timestamp))
      ORDER BY id`,
    [utc(now), utc(new Date(now.getTime() - 2 * day)), utc(signalLimit), utc(new Date(signalLimit.getTime() - 2 * day))],
  );
  return r.rows.map((x) => ({ id: Number(x.id), resource_type: x.resource_type, resource_id: x.resource_id === null ? null : Number(x.resource_id) }));
}
