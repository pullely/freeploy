// Derived from coollabsio/coolify@91b7e3e:app/Jobs/NotifyResourceStoppedJob.php (expectStop, stopIsExpected,
// EXPECTED_STOP_SECONDS) (Apache-2.0), modified.
//
// DP-202: Coolify's cache entry "resource-stop-expected:{morph class}:{id}" as a row of
// deploy.resource_stop_expectations (migration 810): put before Freeploy stops or recreates a resource's containers,
// read by the status check before it sends StatusChanged. Inside withOrg(), confined to the org.
import type { SqlExecutor } from "../hyperdrive/executor.js";

/** NotifyResourceStoppedJob::EXPECTED_STOP_SECONDS */
export const EXPECTED_STOP_SECONDS = 300;

/** expectStop($resource, $stopTimeoutSeconds = 30): Cache::put(key, true, now()->addSeconds(timeout + 300)). */
export async function expectResourceStop(tx: SqlExecutor, resource: { type: string; id: string | number }, stopTimeoutSeconds = 30): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.resource_stop_expectations (org_id, resource_type, resource_id, expires_at)
     VALUES (deploy.current_org(), $1, $2, now() + make_interval(secs => $3::int))
     ON CONFLICT (org_id, resource_type, resource_id) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [resource.type, resource.id, Math.max(0, Math.trunc(stopTimeoutSeconds)) + EXPECTED_STOP_SECONDS],
  );
}

/** stopIsExpected($resource): Cache::has(key) — a row that has not expired. */
export async function resourceStopExpected(tx: SqlExecutor, resource: { type: string; id: string | number }): Promise<boolean> {
  const r = await tx.execute(`SELECT 1 FROM deploy.resource_stop_expectations WHERE resource_type = $1 AND resource_id = $2 AND expires_at > now()`, [resource.type, resource.id]);
  return r.rows.length > 0;
}
