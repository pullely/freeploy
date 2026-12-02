// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/ScanHostPackages.php (complete, recordFailure) and
// app/Models/ServerHostScan.php (Apache-2.0), modified.
//
// DP-217: a server's host package scan written — ServerHostScan::updateOrCreate(['server_id' => …], …), one row per
// server (500's table with its unique index). Takes the transaction of withOrg(). No migration.
import type { SqlExecutor } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

export interface HostScanResult {
  eolJson: string | null;
  summaryJson: string;
  findingsJson: string;
  findingsTruncated: boolean;
  grypeDbBuiltAt: Date;
}

/** complete(): the result of a scan, its error forgotten. */
export async function saveServerHostScan(tx: SqlExecutor, orgId: string, serverId: string | number, r: HostScanResult): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.server_host_scans (server_id, error_code, error_context, eol, summary, findings, findings_truncated, grype_db_built_at, scanned_at, created_at, updated_at, org_id)
     VALUES ($1, NULL, NULL, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6::timestamp, ${NOW}, ${NOW}, ${NOW}, $7)
     ON CONFLICT (server_id) DO UPDATE SET error_code = NULL, error_context = NULL, eol = EXCLUDED.eol, summary = EXCLUDED.summary, findings = EXCLUDED.findings,
       findings_truncated = EXCLUDED.findings_truncated, grype_db_built_at = EXCLUDED.grype_db_built_at, scanned_at = EXCLUDED.scanned_at, updated_at = EXCLUDED.updated_at`,
    [serverId, r.eolJson, r.summaryJson, r.findingsJson, r.findingsTruncated, r.grypeDbBuiltAt.toISOString().slice(0, 19).replace("T", " "), orgId],
  );
}

/** recordFailure(): the error of a scan; the findings of the last completed scan stay. */
export async function recordServerHostScanFailure(tx: SqlExecutor, orgId: string, serverId: string | number, errorCode: string, errorContextJson: string | null): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.server_host_scans (server_id, error_code, error_context, created_at, updated_at, org_id) VALUES ($1, $2, $3::jsonb, ${NOW}, ${NOW}, $4)
     ON CONFLICT (server_id) DO UPDATE SET error_code = EXCLUDED.error_code, error_context = EXCLUDED.error_context, updated_at = EXCLUDED.updated_at`,
    [serverId, errorCode, errorContextJson, orgId],
  );
}
