// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/DeploymentImageScan.php (hasEarlierFinishedDeployment,
// blockedImageIds, rollbackCommitRanBefore, gateBypassedBy, pinBypassedImage, applyGate, linkReusedScans) and
// app/Jobs/ScanResourceImagesJob.php (deployment, server) (Apache-2.0), modified.
//
// DP-219: what the image scan gate of an application deployment reads and writes beside the scans themselves (those are
// image-scan-run.ts's and image-scans.ts'). Every function takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

/** A finished deployment of the application that is not a preview, other than this one, ran before. */
export async function hasEarlierFinishedDeployment(tx: SqlExecutor, applicationId: string | number, exceptDeploymentId: string | number): Promise<boolean> {
  const r = await tx.execute(
    "SELECT 1 FROM deploy.application_deployment_queues WHERE application_id = $1 AND pull_request_id = 0 AND status = 'finished' AND id <> $2 LIMIT 1",
    [String(applicationId), exceptDeploymentId],
  );
  return r.rows.length > 0;
}

/** rollbackCommitRanBefore(): a finished deployment of the application ran this commit, for the same pull request. */
export async function finishedDeploymentOfCommit(tx: SqlExecutor, applicationId: string | number, commit: string, pullRequestId: number): Promise<boolean> {
  const r = await tx.execute(
    "SELECT 1 FROM deploy.application_deployment_queues WHERE application_id = $1 AND status = 'finished' AND commit = $2 AND pull_request_id = $3 LIMIT 1",
    [String(applicationId), commit, pullRequestId],
  );
  return r.rows.length > 0;
}

export interface BlockedGateDeploymentRow extends SqlRow {
  id: string;
  /** scan_gate_result->>'image_id' */
  image_id: string | null;
}

/** The other deployments of the application, not previews, that the gate blocked (`scan_gate_result->blocked` is true). */
export async function listBlockedGateDeployments(tx: SqlExecutor, applicationId: string | number, exceptDeploymentId: string | number): Promise<BlockedGateDeploymentRow[]> {
  const r = await tx.execute<BlockedGateDeploymentRow>(
    `SELECT id::text AS id, scan_gate_result->>'image_id' AS image_id FROM deploy.application_deployment_queues
      WHERE application_id = $1 AND pull_request_id = 0 AND id <> $2 AND scan_gate_result->'blocked' = 'true'::jsonb ORDER BY id`,
    [String(applicationId), exceptDeploymentId],
  );
  return r.rows;
}

export interface DeploymentGateRow extends SqlRow {
  scan_gate_result: unknown;
  scan_gate_bypassed_by: string | null;
  parent_deployment_uuid: string | null;
  /** The deployment that queued this one (by parent_deployment_uuid, of the same application): its result and bypass. */
  parent_scan_gate_result: unknown;
  parent_scan_gate_bypassed_by: string | null;
}

/** The gate's columns of a deployment and of the deployment that queued it ("Deploy anyway" of the main deployment). */
export async function findDeploymentGate(tx: SqlExecutor, deploymentId: string | number): Promise<DeploymentGateRow | null> {
  const r = await tx.execute<DeploymentGateRow>(
    `SELECT d.scan_gate_result, d.scan_gate_bypassed_by::text AS scan_gate_bypassed_by, d.parent_deployment_uuid,
            p.scan_gate_result AS parent_scan_gate_result, p.scan_gate_bypassed_by::text AS parent_scan_gate_bypassed_by
       FROM deploy.application_deployment_queues d
       LEFT JOIN LATERAL (
         SELECT q.scan_gate_result, q.scan_gate_bypassed_by FROM deploy.application_deployment_queues q
          WHERE d.parent_deployment_uuid IS NOT NULL AND d.parent_deployment_uuid <> '' AND q.deployment_uuid = d.parent_deployment_uuid AND q.application_id = d.application_id
          ORDER BY q.id LIMIT 1
       ) p ON true
      WHERE d.id = $1`,
    [deploymentId],
  );
  return r.rows[0] ?? null;
}

/** $deployment->update(['scan_gate_result' => …]) */
export async function saveDeploymentGateResult(tx: SqlExecutor, deploymentId: string | number, resultJson: string): Promise<void> {
  await tx.execute(`UPDATE deploy.application_deployment_queues SET scan_gate_result = $2::jsonb, updated_at = ${NOW} WHERE id = $1`, [deploymentId, resultJson]);
}

/**
 * linkReusedScans(): the stored scans the gate reused join the deployment, once it finished (the caller checks), unless
 * they are linked to it already.
 */
export async function linkImageScansToDeployment(tx: SqlExecutor, resourceType: string, resourceId: number, scanIds: readonly number[], deploymentId: string | number): Promise<void> {
  if (scanIds.length === 0) return;
  await tx.execute(
    `UPDATE deploy.image_scans SET deployment_queue_id = $4, updated_at = ${NOW}
      WHERE resource_type = $1 AND resource_id = $2 AND id = ANY($3::bigint[]) AND (deployment_queue_id IS NULL OR deployment_queue_id <> $4)`,
    [resourceType, resourceId, scanIds.map(String), deploymentId],
  );
}

export interface DeploymentScanServerRow extends SqlRow {
  server_id: string;
  is_image_scan_enabled: boolean | null;
}

/** ScanResourceImagesJob::server($deployment): the server of the application's deployment, with its scan setting. */
export async function findDeploymentScanServer(tx: SqlExecutor, deploymentId: number, applicationId: number): Promise<{ serverId: number; isImageScanEnabled: boolean | null } | null> {
  const r = await tx.execute<DeploymentScanServerRow>(
    `SELECT d.server_id::text AS server_id, ss.is_image_scan_enabled FROM deploy.application_deployment_queues d
       JOIN deploy.servers s ON s.id = d.server_id LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE d.id = $1 AND d.application_id = $2`,
    [deploymentId, String(applicationId)],
  );
  const row = r.rows[0];
  return row ? { serverId: Number(row.server_id), isImageScanEnabled: row.is_image_scan_enabled } : null;
}

// ── DP-229: "Deploy anyway" (Deployment\Show::deployAnyway()) ──────────────────────────────────────────────────────────

/**
 * ApplicationDeploymentQueue::query()->where('application_id', …)->where('pull_request_id', …)->where('status', '!=',
 * 'skipped')->max('id'): the newest deployment of the application for that pull request that was not skipped.
 */
export async function latestUnskippedDeploymentId(tx: SqlExecutor, applicationId: string | number, pullRequestId: number): Promise<string | null> {
  const r = await tx.execute<{ id: string | null }>(
    "SELECT max(id)::text AS id FROM deploy.application_deployment_queues WHERE application_id = $1 AND pull_request_id = $2 AND status <> 'skipped'",
    [String(applicationId), pullRequestId],
  );
  return r.rows[0]?.id ?? null;
}

export interface DeployAnywayTargetRow extends SqlRow {
  server_id: string;
  server_name: string;
  /** StandaloneDocker::query()->whereKey($deployment->destination_id)->where('server_id', $server->id): null when it is not one. */
  destination_id: string | null;
}

/**
 * $application->deploymentServer($deployment): the deployment's server when it is the application's own (its destination's)
 * or one of its additional servers, with the deployment's standalone network on that server. Null when the server is
 * neither (or gone): the new deployment then goes to the application's own server.
 */
export async function findDeployAnywayTarget(
  tx: SqlExecutor,
  applicationId: string | number,
  applicationServerId: string | number | null,
  serverId: string | number | null,
  destinationId: string | null,
): Promise<DeployAnywayTargetRow | null> {
  if (serverId === null || !/^\d+$/.test(String(applicationId))) return null;
  const r = await tx.execute<DeployAnywayTargetRow>(
    `SELECT s.id::text AS server_id, s.name AS server_name,
            (SELECT d.id::text FROM deploy.standalone_dockers d WHERE $4::text ~ '^[0-9]+$' AND d.id = (CASE WHEN $4::text ~ '^[0-9]+$' THEN $4::text::bigint END) AND d.server_id = s.id) AS destination_id
       FROM deploy.servers s
      WHERE s.id = $1 AND s.deleted_at IS NULL
        AND (s.id = $2::bigint OR EXISTS (SELECT 1 FROM deploy.additional_destinations a WHERE a.application_id = $3::bigint AND a.server_id = s.id))`,
    [serverId, applicationServerId === null ? null : String(applicationServerId), String(applicationId), destinationId ?? ""],
  );
  return r.rows[0] ?? null;
}
