// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ImageScanDigestJob.php (endingIgnores, failingServers),
// app/Services/ImageScan/ScanNotifications.php (digestPlan's stateQuery()->first(), applyDigest, isDeploying) and
// app/Jobs/ServerManagerJob.php (dispatchImageScanDigests) (Apache-2.0), modified.
//
// DP-218: what the daily image security digest reads and writes. Every function but listOrgsToDigest takes the
// transaction of withOrg(); that one is read as the platform operator. 500's tables with 660's unique index; no migration.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";
const utc = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");

export interface DigestStateRow extends SqlRow {
  id: string;
  notified_ids: unknown;
  digest_ids: unknown;
  notified_candidates: unknown;
  is_baseline: boolean;
  check_reported: boolean;
  held_digests: number;
}

const STATE_COLUMNS = "id::text AS id, notified_ids, digest_ids, notified_candidates, is_baseline, check_reported, held_digests";

/** stateQuery()->first(), or lockForUpdate()->first() in applyDigest(). */
export async function findDigestState(tx: SqlExecutor, resourceType: string, resourceId: number, lock = false): Promise<DigestStateRow | null> {
  const r = await tx.execute<DigestStateRow>(
    `SELECT ${STATE_COLUMNS} FROM deploy.image_scan_notification_states WHERE resource_type = $1 AND resource_id = $2${lock ? " FOR UPDATE" : ""}`,
    [resourceType, resourceId],
  );
  const row = r.rows[0];
  return row === undefined ? null : { ...row, held_digests: Number(row.held_digests) };
}

export interface DigestStateValues {
  notifiedIds: string[];
  digestIds: string[];
  notifiedCandidates: string[];
  checkReported: boolean;
  heldDigests: number;
}

/** applyDigest()'s insertOrIgnore() of an owner without a row: not a baseline. */
export async function insertDigestState(tx: SqlExecutor, orgId: string, resourceType: string, resourceId: number, v: DigestStateValues): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.image_scan_notification_states (org_id, resource_type, resource_id, notified_ids, digest_ids, notified_candidates, check_reported, held_digests, is_baseline, created_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, false, ${NOW}, ${NOW})
     ON CONFLICT (resource_type, resource_id) DO NOTHING`,
    [orgId, resourceType, resourceId, JSON.stringify(v.notifiedIds), JSON.stringify(v.digestIds), JSON.stringify(v.notifiedCandidates), v.checkReported, v.heldDigests],
  );
}

/** applyDigest()'s $state->update(): what the digest covered, the baseline ended. */
export async function updateDigestState(tx: SqlExecutor, id: number, v: DigestStateValues): Promise<void> {
  await tx.execute(
    `UPDATE deploy.image_scan_notification_states
        SET is_baseline = false, notified_ids = $2::jsonb, digest_ids = $3::jsonb, notified_candidates = $4::jsonb, check_reported = $5, held_digests = $6, updated_at = ${NOW}
      WHERE id = $1`,
    [id, JSON.stringify(v.notifiedIds), JSON.stringify(v.digestIds), JSON.stringify(v.notifiedCandidates), v.checkReported, v.heldDigests],
  );
}

/** isDeploying(): a deployment of the application (not a preview) is queued or running. */
export async function isApplicationDeploying(tx: SqlExecutor, applicationId: number): Promise<boolean> {
  const r = await tx.execute(
    "SELECT 1 FROM deploy.application_deployment_queues WHERE application_id = $1 AND pull_request_id = 0 AND status IN ('queued', 'in_progress') LIMIT 1",
    [String(applicationId)],
  );
  return r.rows.length > 0;
}

export interface EndingIgnoreRow extends SqlRow {
  id: number;
  resource_type: string | null;
  resource_id: number | null;
  vulnerability_id: string | null;
  package: string | null;
  expires_at: string;
}

/** endingIgnores(): the org's ignores that end within `days` after `now`, by their end. */
export async function listEndingImageScanIgnores(tx: SqlExecutor, now: Date, days: number): Promise<EndingIgnoreRow[]> {
  const r = await tx.execute<EndingIgnoreRow>(
    `SELECT id::float8 AS id, resource_type, resource_id::float8 AS resource_id, vulnerability_id, package, to_char(expires_at, 'YYYY-MM-DD HH24:MI:SS') AS expires_at
       FROM deploy.image_scan_ignores
      WHERE expires_at IS NOT NULL AND expires_at > $1::timestamp AND expires_at <= $2::timestamp
      ORDER BY expires_at, id`,
    [utc(now), utc(new Date(now.getTime() + days * 86_400_000))],
  );
  return r.rows.map((x) => ({ ...x, id: Number(x.id), resource_id: x.resource_id === null ? null : Number(x.resource_id) }));
}

export interface DigestServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  transferred: boolean;
}

/** failingServers()' candidates: the org's servers that scan images (the rescan's failure count decides). */
export async function listImageScanningServers(tx: SqlExecutor): Promise<DigestServerRow[]> {
  const r = await tx.execute<DigestServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, coalesce(s.server_metadata::jsonb #>> '{transfer,status}', '') = 'transferred' AS transferred
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.deleted_at IS NULL AND st.is_image_scan_enabled
      ORDER BY s.id`,
  );
  return r.rows;
}

/** dispatchImageScanDigests(): the orgs with a server that scans images and is not transferred away (as the operator). */
export async function listOrgsToDigest(tx: SqlExecutor): Promise<string[]> {
  const r = await tx.execute<{ org_id: string }>(
    `SELECT DISTINCT s.org_id::text AS org_id FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.deleted_at IS NULL AND st.is_image_scan_enabled AND s.ip IS NOT NULL AND s.ip <> '' AND s.ip <> '1.2.3.4'
        AND coalesce(s.server_metadata::jsonb #>> '{transfer,status}', '') <> 'transferred'
      ORDER BY 1`,
  );
  return r.rows.map((x) => x.org_id);
}
