// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/ScanImage.php (serverLock, progress, rememberError,
// createSbom, complete, upsert, firstOrCreateScan, failAfterInspect, deploymentLink), app/Jobs/ScanResourceImagesJob.php
// (imageRefsFor) and app/Jobs/PrepareImageScannerJob.php (its cache entries) (Apache-2.0), modified.
//
// DP-181: what a scan writes. The scanner's cache entries (deploy.image_scan_cache, 790: Coolify's cache keys with their
// expiry, the per-server lock a lease), the SBOM rows of a server's images and the scan rows of a resource's images.
// Every function takes the transaction of withOrg(); expiry is the database's clock, so every Workflow instance reads the
// same lease.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

// ── the cache ───────────────────────────────────────────────────────────────

/** Cache::get($key): the entry, or null when there is none or it expired. */
export async function getImageScanCache(tx: SqlExecutor, key: string): Promise<unknown> {
  const r = await tx.execute<{ value: unknown }>("SELECT value FROM deploy.image_scan_cache WHERE key = $1 AND expires_at > now()", [key]);
  return r.rows[0]?.value ?? null;
}

/** Cache::get() of several keys: the live entries by key. */
export async function getImageScanCacheMany(tx: SqlExecutor, keys: readonly string[]): Promise<Map<string, unknown>> {
  if (keys.length === 0) return new Map();
  const r = await tx.execute<{ key: string; value: unknown }>("SELECT key, value FROM deploy.image_scan_cache WHERE key = ANY($1::text[]) AND expires_at > now()", [keys]);
  return new Map(r.rows.map((row) => [row.key, row.value]));
}

/** Cache::put($key, $value, $seconds). */
export async function putImageScanCache(tx: SqlExecutor, orgId: string, key: string, value: unknown, seconds: number): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, $3::jsonb, now() + make_interval(secs => $4))
     ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
    [orgId, key, JSON.stringify(value), seconds],
  );
}

/** Cache::add($key, $value, $seconds) / Lock::get(): true when no live entry held the key and this one is stored. */
export async function addImageScanCache(tx: SqlExecutor, orgId: string, key: string, value: unknown, seconds: number): Promise<boolean> {
  const r = await tx.execute(
    `INSERT INTO deploy.image_scan_cache (org_id, key, value, expires_at) VALUES ($1, $2, $3::jsonb, now() + make_interval(secs => $4))
     ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at WHERE deploy.image_scan_cache.expires_at <= now()
     RETURNING key`,
    [orgId, key, JSON.stringify(value), seconds],
  );
  return r.rows.length > 0;
}

/** Cache::forget($key). */
export async function forgetImageScanCache(tx: SqlExecutor, key: string): Promise<void> {
  await tx.execute("DELETE FROM deploy.image_scan_cache WHERE key = $1", [key]);
}

/** Cache::forget($key) only while the entry's `field` is `expected` (Lock::release() of its owner; a run's own progress). */
export async function forgetImageScanCacheIf(tx: SqlExecutor, key: string, field: string, expected: string): Promise<boolean> {
  const r = await tx.execute("DELETE FROM deploy.image_scan_cache WHERE key = $1 AND value ->> $2 = $3 RETURNING key", [key, field, expected]);
  return r.rows.length > 0;
}

// ── the server ──────────────────────────────────────────────────────────────

export interface ImageScanRunServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  user: string;
  server_metadata: unknown;
  is_image_scan_enabled: boolean | null;
  image_scan_memory_mb: number | null;
  image_scan_syft_timeout: number | null;
  image_scan_grype_timeout: number | null;
  image_scan_cpus: string | null;
  /** DP-215: what Server::isFunctional() reads. */
  ip?: string | null;
  is_reachable?: boolean | null;
  is_usable?: boolean | null;
  force_disabled?: boolean | null;
}

/** Server::with('settings'): what ScannerCommands and the scan read of a server of the org. */
export async function findImageScanRunServer(tx: SqlExecutor, serverId: string | number): Promise<ImageScanRunServerRow | null> {
  const r = await tx.execute<ImageScanRunServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s."user", s.server_metadata, ss.is_image_scan_enabled, ss.image_scan_memory_mb, ss.image_scan_syft_timeout,
            ss.image_scan_grype_timeout, ss.image_scan_cpus::text AS image_scan_cpus,
            s.ip, ss.is_reachable, ss.is_usable, ss.force_disabled
       FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** $server->settings()->value('is_image_scan_enabled') */
export async function serverImageScanEnabled(tx: SqlExecutor, serverId: string | number): Promise<boolean> {
  const r = await tx.execute<{ enabled: boolean | null }>("SELECT is_image_scan_enabled AS enabled FROM deploy.server_settings WHERE server_id = $1", [serverId]);
  return r.rows[0]?.enabled === true;
}

// ── SBOMs ───────────────────────────────────────────────────────────────────

/** ImageSbom::where('server_id', …)->where('image_id', …)->first(): its id. */
export async function findImageSbomId(tx: SqlExecutor, serverId: string | number, imageId: string): Promise<number | null> {
  const r = await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.image_sboms WHERE server_id = $1 AND image_id = $2", [serverId, imageId]);
  return r.rows[0] ? Number(r.rows[0].id) : null;
}

/** $sbom->forceFill(['last_used_at' => now()])->save() */
export async function touchImageSbom(tx: SqlExecutor, id: number): Promise<void> {
  await tx.execute(`UPDATE deploy.image_sboms SET last_used_at = ${NOW} WHERE id = $1`, [id]);
}

/** createSbom(): the row of the image on the server created, or written again in place; its id. */
export async function saveImageSbom(tx: SqlExecutor, orgId: string, row: { serverId: string | number; imageId: string; platform: string; packagesJson: string; packagesTruncated: boolean }): Promise<number> {
  const r = await tx.execute<{ id: string }>(
    `INSERT INTO deploy.image_sboms (server_id, image_id, platform, packages, packages_truncated, last_used_at, org_id)
     VALUES ($1, $2, $3, $4::jsonb, $5, ${NOW}, $6)
     ON CONFLICT (server_id, image_id) DO UPDATE SET platform = EXCLUDED.platform, packages = EXCLUDED.packages, packages_truncated = EXCLUDED.packages_truncated, last_used_at = EXCLUDED.last_used_at
     RETURNING id::text AS id`,
    [row.serverId, row.imageId, row.platform, row.packagesJson, row.packagesTruncated, orgId],
  );
  return Number(r.rows[0]!.id);
}

// ── scans ───────────────────────────────────────────────────────────────────

/** Whether the resource has a completed scan (a scan without one is its baseline). */
export async function hasCompletedImageScan(tx: SqlExecutor, resourceType: string, resourceId: number): Promise<boolean> {
  const r = await tx.execute("SELECT 1 FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND status = 'completed' LIMIT 1", [resourceType, resourceId]);
  return r.rows.length > 0;
}

export interface ImageScanLinkRow extends SqlRow {
  id: string;
  uuid: string;
  deployment_queue_id: string | null;
  linked_pull_request_id: string | null;
}

/** The resource's row of an image ID, with the pull request of the deployment it is linked to. */
export async function findImageScanOf(tx: SqlExecutor, resourceType: string, resourceId: number, imageId: string): Promise<ImageScanLinkRow | null> {
  const r = await tx.execute<ImageScanLinkRow>(
    `SELECT s.id::text AS id, s.uuid, s.deployment_queue_id::text AS deployment_queue_id, q.pull_request_id::text AS linked_pull_request_id
       FROM deploy.image_scans s LEFT JOIN deploy.application_deployment_queues q ON q.id = s.deployment_queue_id
      WHERE s.resource_type = $1 AND s.resource_id = $2 AND s.image_id = $3`,
    [resourceType, resourceId, imageId],
  );
  return r.rows[0] ?? null;
}

/** The latest finished deployment of the application that is not a preview (deploymentLink()). */
export async function latestFinishedDeploymentId(tx: SqlExecutor, applicationId: number): Promise<number | null> {
  const r = await tx.execute<{ id: string | null }>(
    "SELECT max(id)::text AS id FROM deploy.application_deployment_queues WHERE application_id = $1 AND pull_request_id = 0 AND status = 'finished'",
    [String(applicationId)],
  );
  return r.rows[0]?.id ? Number(r.rows[0].id) : null;
}

/** The columns a scan writes; undefined leaves a column as it is. */
export interface ImageScanValues {
  serverId: string | number;
  imageSbomId?: number | null;
  repoDigest: string | null;
  imageRef: string;
  deploymentQueueId?: number | null;
  baseImageRef?: string | null;
  status: "completed" | "failed";
  errorCode: string | null;
  errorContextJson: string | null;
  summaryJson?: string | null;
  findingsJson?: string | null;
  buildsImage: boolean;
  isBaseline?: boolean;
  grypeDbBuiltAt?: Date | null;
  scanned?: boolean;
}

const COLUMNS: Array<[keyof ImageScanValues, string, string]> = [
  ["serverId", "server_id", ""],
  ["imageSbomId", "image_sbom_id", ""],
  ["repoDigest", "repo_digest", ""],
  ["imageRef", "image_ref", ""],
  ["deploymentQueueId", "deployment_queue_id", ""],
  ["baseImageRef", "base_image_ref", ""],
  ["status", "status", ""],
  ["errorCode", "error_code", ""],
  ["errorContextJson", "error_context", "::jsonb"],
  ["summaryJson", "summary", "::jsonb"],
  ["findingsJson", "findings", "::jsonb"],
  ["buildsImage", "builds_image", ""],
  ["isBaseline", "is_baseline", ""],
  ["grypeDbBuiltAt", "grype_db_built_at", "::timestamptz AT TIME ZONE 'UTC'"],
];

function assignments(values: ImageScanValues, from: number): { columns: string[]; casts: string[]; params: unknown[] } {
  const columns: string[] = [];
  const casts: string[] = [];
  const params: unknown[] = [];
  for (const [prop, column, cast] of COLUMNS) {
    const value = values[prop];
    if (value === undefined) continue;
    columns.push(column);
    params.push(value instanceof Date ? value.toISOString() : value);
    casts.push(`$${from + params.length - 1}${cast}`);
  }
  return { columns, casts, params };
}

/**
 * firstOrCreate() of the (resource, image ID) row with these values: [id, uuid, created]. A row that exists is left as
 * it is (the caller decides whether to write it again).
 */
export async function firstOrCreateImageScan(tx: SqlExecutor, orgId: string, uuid: string, resourceType: string, resourceId: number, imageId: string, values: ImageScanValues): Promise<{ id: number; uuid: string; created: boolean }> {
  const a = assignments(values, 6);
  const scanned = values.scanned ? `, ${NOW}` : "";
  const r = await tx.execute<{ id: string; uuid: string }>(
    `INSERT INTO deploy.image_scans (org_id, uuid, resource_type, resource_id, image_id, ${a.columns.join(", ")}${values.scanned ? ", scanned_at" : ""}, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, ${a.casts.join(", ")}${scanned}, ${NOW}, ${NOW})
     ON CONFLICT (resource_type, resource_id, image_id) DO NOTHING RETURNING id::text AS id, uuid`,
    [orgId, uuid, resourceType, resourceId, imageId, ...a.params],
  );
  if (r.rows[0]) return { id: Number(r.rows[0].id), uuid: r.rows[0].uuid, created: true };
  const existing = await findImageScanOf(tx, resourceType, resourceId, imageId);
  if (existing === null) throw new Error(`could not save the scan row of image ${imageId}`);
  return { id: Number(existing.id), uuid: existing.uuid, created: false };
}

/** $scan->forceFill($values)->save() */
export async function updateImageScan(tx: SqlExecutor, id: number, values: ImageScanValues): Promise<void> {
  const a = assignments(values, 2);
  const sets = a.columns.map((column, i) => `${column} = ${a.casts[i]}`);
  if (values.scanned) sets.push(`scanned_at = ${NOW}`);
  await tx.execute(`UPDATE deploy.image_scans SET ${sets.join(", ")}, updated_at = ${NOW} WHERE id = $1`, [id, ...a.params]);
}

/** ScanResourceImagesJob::imageRefsFor() of an application: the images of its latest completed scans, at most $limit. */
export async function completedImageRefs(tx: SqlExecutor, resourceType: string, resourceId: number, limit: number): Promise<string[]> {
  const r = await tx.execute<{ image_ref: string }>(
    "SELECT image_ref FROM deploy.image_scans WHERE resource_type = $1 AND resource_id = $2 AND status = 'completed' ORDER BY scanned_at DESC, id DESC",
    [resourceType, resourceId],
  );
  return [...new Set(r.rows.map((x) => x.image_ref))].slice(0, limit);
}
