// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/RefreshCandidates.php (store, dailyScansLeft,
// reserveDailyScan, the scan's sbom relation), app/Services/ImageScan/ScanNotifications.php (locked, stateQuery,
// createState, the state's update, isPreview) and app/Models/ImageScanNotificationState.php (Apache-2.0), modified.
//
// DP-215: what the version check and the scan notifications read and write. Every function takes the transaction of
// withOrg(); the state row is locked FOR UPDATE inside it, as Coolify's lockForUpdate() in a transaction, so an alert and
// a later check never overwrite each other. The tables are 500's (image_scan_notification_states, server_settings'
// image_candidate_scans_today/date) with 660's unique index; no migration.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DATABASE_TABLES } from "./databases.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

// ── the scan of a check ─────────────────────────────────────────────────────

export interface ImageScanCheckTargetRow extends SqlRow {
  id: string;
  uuid: string;
  server_id: string;
  resource_type: string;
  /** The page resource: application, service or database, with its uuid (a service's part names its service). */
  page_type: "application" | "service" | "database" | null;
  page_uuid: string | null;
  /** $scan->sbom?->platform */
  platform: string | null;
}

/** The scan of a version check or a notification, with the resource whose page shows it and its SBOM's platform. */
export async function findImageScanCheckTarget(tx: SqlExecutor, scanId: number): Promise<ImageScanCheckTargetRow | null> {
  const databases = Object.values(DATABASE_TABLES)
    .map((t) => `WHEN '${t.morphClass.replace(/'/g, "''")}' THEN (SELECT d.uuid FROM deploy.${t.table} d WHERE d.id = s.resource_id AND d.deleted_at IS NULL)`)
    .join(" ");
  const databaseTypes = Object.values(DATABASE_TABLES)
    .map((t) => `'${t.morphClass.replace(/'/g, "''")}'`)
    .join(", ");
  const r = await tx.execute<ImageScanCheckTargetRow>(
    `SELECT s.id::text AS id, s.uuid, s.server_id::text AS server_id, s.resource_type, sb.platform,
            CASE WHEN s.resource_type = 'App\\Models\\Application' THEN 'application'
                 WHEN s.resource_type IN ('App\\Models\\ServiceApplication', 'App\\Models\\ServiceDatabase') THEN 'service'
                 WHEN s.resource_type IN (${databaseTypes}) THEN 'database' END AS page_type,
            CASE s.resource_type
              WHEN 'App\\Models\\Application' THEN (SELECT a.uuid FROM deploy.applications a WHERE a.id = s.resource_id AND a.deleted_at IS NULL)
              WHEN 'App\\Models\\ServiceApplication' THEN (SELECT v.uuid FROM deploy.service_applications p JOIN deploy.services v ON v.id = p.service_id AND v.deleted_at IS NULL WHERE p.id = s.resource_id AND p.deleted_at IS NULL)
              WHEN 'App\\Models\\ServiceDatabase' THEN (SELECT v.uuid FROM deploy.service_databases p JOIN deploy.services v ON v.id = p.service_id AND v.deleted_at IS NULL WHERE p.id = s.resource_id AND p.deleted_at IS NULL)
              ${databases} END AS page_uuid
       FROM deploy.image_scans s LEFT JOIN deploy.image_sboms sb ON sb.id = s.image_sbom_id
      WHERE s.id = $1`,
    [scanId],
  );
  return r.rows[0] ?? null;
}

/** RefreshCandidates::store(): `candidates` of the row. */
export async function saveImageScanCandidates(tx: SqlExecutor, scanId: number, candidatesJson: string): Promise<boolean> {
  const r = await tx.execute(`UPDATE deploy.image_scans SET candidates = $2::jsonb, updated_at = ${NOW} WHERE id = $1 RETURNING id`, [scanId, candidatesJson]);
  return r.rows.length > 0;
}

// ── the daily limit of registry scans ───────────────────────────────────────

/** dailyScansLeft(): today's count of the server's registry scans (0 on another day or without a settings row). */
export async function candidateScansToday(tx: SqlExecutor, serverId: string | number): Promise<number> {
  const r = await tx.execute<{ today: number | null }>(
    "SELECT CASE WHEN image_candidate_scans_date = (timezone('UTC', now()))::date THEN image_candidate_scans_today ELSE 0 END AS today FROM deploy.server_settings WHERE server_id = $1",
    [serverId],
  );
  return Number(r.rows[0]?.today ?? 0);
}

/** reserveDailyScan(): the count reset on a new day, then raised while under the limit; false when the limit is reached. */
export async function reserveCandidateScan(tx: SqlExecutor, serverId: string | number, limit: number): Promise<boolean> {
  await tx.execute(
    `UPDATE deploy.server_settings SET image_candidate_scans_today = 0, image_candidate_scans_date = (timezone('UTC', now()))::date, updated_at = ${NOW}
      WHERE server_id = $1 AND (image_candidate_scans_date IS NULL OR image_candidate_scans_date < (timezone('UTC', now()))::date)`,
    [serverId],
  );
  const r = await tx.execute(
    `UPDATE deploy.server_settings SET image_candidate_scans_today = image_candidate_scans_today + 1, updated_at = ${NOW}
      WHERE server_id = $1 AND image_candidate_scans_today < $2 RETURNING server_id`,
    [serverId, limit],
  );
  return r.rows.length > 0;
}

// ── the notification state ──────────────────────────────────────────────────

export interface ImageScanNotificationStateRow extends SqlRow {
  id: string;
  notified_ids: unknown;
  digest_ids: unknown;
  notified_candidates: unknown;
  is_baseline: boolean;
  baseline_deployment_queue_id: string | null;
  created_at: string | null;
}

/** stateQuery()->lockForUpdate()->first(): the owner's row, locked until the transaction ends. */
export async function lockImageScanNotificationState(tx: SqlExecutor, resourceType: string, resourceId: number): Promise<ImageScanNotificationStateRow | null> {
  const r = await tx.execute<ImageScanNotificationStateRow>(
    `SELECT id::text AS id, notified_ids, digest_ids, notified_candidates, is_baseline, baseline_deployment_queue_id::text AS baseline_deployment_queue_id,
            to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at
       FROM deploy.image_scan_notification_states WHERE resource_type = $1 AND resource_id = $2 FOR UPDATE`,
    [resourceType, resourceId],
  );
  return r.rows[0] ?? null;
}

/** createState(): the baseline row; a row that another run created at the same time wins (insertOrIgnore). */
export async function insertImageScanNotificationState(
  tx: SqlExecutor,
  orgId: string,
  row: { resourceType: string; resourceId: number; notifiedIds: string[]; digestIds: string[]; notifiedCandidates: string[]; baselineDeploymentQueueId: number | null },
): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.image_scan_notification_states (org_id, resource_type, resource_id, notified_ids, digest_ids, notified_candidates, is_baseline, baseline_deployment_queue_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, true, $7, ${NOW}, ${NOW})
     ON CONFLICT (resource_type, resource_id) DO NOTHING`,
    [orgId, row.resourceType, row.resourceId, JSON.stringify(row.notifiedIds), JSON.stringify(row.digestIds), JSON.stringify(row.notifiedCandidates), row.baselineDeploymentQueueId],
  );
}

/** $state->update([...]): the IDs, and the candidates and the end of the baseline when given. */
export async function updateImageScanNotificationState(tx: SqlExecutor, id: number, row: { notifiedIds: string[]; digestIds: string[]; notifiedCandidates?: string[]; isBaseline?: boolean }): Promise<void> {
  await tx.execute(
    `UPDATE deploy.image_scan_notification_states
        SET notified_ids = $2::jsonb, digest_ids = $3::jsonb, notified_candidates = COALESCE($4::jsonb, notified_candidates), is_baseline = COALESCE($5, is_baseline), updated_at = ${NOW}
      WHERE id = $1`,
    [id, JSON.stringify(row.notifiedIds), JSON.stringify(row.digestIds), row.notifiedCandidates === undefined ? null : JSON.stringify(row.notifiedCandidates), row.isBaseline ?? null],
  );
}

/** isPreview(): the deployment is a pull request preview's. */
export async function isPreviewDeployment(tx: SqlExecutor, deploymentId: number): Promise<boolean> {
  const r = await tx.execute<{ pull_request_id: number | null }>("SELECT pull_request_id FROM deploy.application_deployment_queues WHERE id = $1", [deploymentId]);
  return Number(r.rows[0]?.pull_request_id ?? 0) !== 0;
}
