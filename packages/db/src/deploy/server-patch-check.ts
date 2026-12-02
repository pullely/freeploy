// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ServerPatchCheckJob.php (saveResult) (Apache-2.0), modified.
//
// DP-237: a server's patch check written — server_settings.patch_check_result, patch_check_error and patch_checked_at
// (500's columns), as ServerPatchCheckJob::saveResult() forceFills them. Takes the transaction of withOrg(). No migration.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";

export interface ServerPatchStateRow extends SqlRow {
  patch_check_result: unknown;
  patch_check_error: string | null;
}

/** The stored check of a server; null when the server (or its settings) is gone. */
export async function findServerPatchState(tx: SqlExecutor, serverId: string | number): Promise<ServerPatchStateRow | null> {
  const r = await tx.execute<ServerPatchStateRow>(
    `SELECT ss.patch_check_result, ss.patch_check_error
       FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** saveResult(): the result (JSON text, as the `array` cast writes it), the error, and the time of the check. */
export async function saveServerPatchCheck(tx: SqlExecutor, serverId: string | number, resultJson: string, error: string | null): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET patch_check_result = $2::json, patch_check_error = $3, patch_checked_at = ${NOW}, updated_at = ${NOW} WHERE server_id = $1`, [serverId, resultJson, error]);
}
