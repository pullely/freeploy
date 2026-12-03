// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/SentinelController.php (Server::where('uuid', …)),
// app/Actions/Server/{StartSentinel,StopSentinel}.php and app/Models/Server.php (sentinelHeartbeat) (Apache-2.0),
// modified.
//
// DP-178: what Sentinel reads and writes of a server. findSentinelServerOrg() is the push endpoint's one read across
// orgs (under asPlatformAdmin(): only the org and the row id); everything else takes the transaction of withOrg(). The
// encrypted columns (sentinel_token, geoip_maxmind_license_key) hold fp1 ciphertexts; these functions never decrypt.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

type Id = string | number;

/** Laravel's timestamps are UTC wall-clock times in TIMESTAMP(0) WITHOUT TIME ZONE columns. */
const NOW = "date_trunc('second', timezone('UTC', now()))";

// ── DP-233: the pushed disk usage (PushServerUpdateJob's storage-check:{id} and storage-high:{id}) ──────────────────────

/** Cache::get("storage-check:{id}"): the percentage the storage check last ran for, null when none or expired. */
export async function lastServerStorageCheck(tx: SqlExecutor, serverId: Id): Promise<string | null> {
  const r = await tx.execute<{ last_percentage: string | null }>(
    "SELECT last_percentage FROM deploy.server_storage_checks WHERE server_id = $1 AND last_percentage_expires_at > now()",
    [serverId],
  );
  return r.rows[0]?.last_percentage ?? null;
}

/** Cache::put("storage-check:{id}", $percentage, 600) and Cache::forever("storage-high:{id}", true). */
export async function putServerStorageCheck(tx: SqlExecutor, orgId: string, serverId: Id, percentage: string, ttlSeconds = 600): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.server_storage_checks (org_id, server_id, last_percentage, last_percentage_expires_at, high_usage)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4), true)
     ON CONFLICT (org_id, server_id) DO UPDATE SET last_percentage = EXCLUDED.last_percentage, last_percentage_expires_at = EXCLUDED.last_percentage_expires_at, high_usage = true`,
    [orgId, serverId, percentage, ttlSeconds],
  );
}

/** Cache::forget("storage-check:{id}") */
export async function forgetServerStorageCheck(tx: SqlExecutor, serverId: Id): Promise<void> {
  await tx.execute("UPDATE deploy.server_storage_checks SET last_percentage = NULL, last_percentage_expires_at = NULL WHERE server_id = $1", [serverId]);
}

/** Cache::pull("storage-high:{id}"): whether it was set; it is cleared. */
export async function pullServerStorageHigh(tx: SqlExecutor, serverId: Id): Promise<boolean> {
  const r = await tx.execute("UPDATE deploy.server_storage_checks SET high_usage = false WHERE server_id = $1 AND high_usage RETURNING server_id", [serverId]);
  return r.rows.length > 0;
}

/** updateProxyStatus(): $server->proxy->set('status', 'running'); $server->save(). */
export async function setServerProxyRunning(tx: SqlExecutor, serverId: Id): Promise<void> {
  await tx.execute(
    `UPDATE deploy.servers SET proxy = (COALESCE(NULLIF(proxy::text, 'null'), '{}')::jsonb || '{"status":"running"}'::jsonb)::json, updated_at = ${NOW} WHERE id = $1`,
    [serverId],
  );
}

/** SentinelController::push(): Server::where('uuid', $server_uuid)->first() across orgs — its org and id only. */
export async function findSentinelServerOrg(admin: SqlExecutor, uuid: string): Promise<{ org_id: string; id: string } | null> {
  const r = await admin.execute<{ org_id: string; id: string }>(`SELECT org_id::text AS org_id, id::text AS id FROM deploy.servers WHERE uuid = $1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [uuid]);
  return r.rows[0] ?? null;
}

/** The server and the settings StartSentinel, the push and the metrics read. */
export interface SentinelServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  ip: string;
  user: string;
  proxy: unknown;
  server_metadata: unknown;
  sentinel_updated_at: string | null;
  sentinel_waiting_since: string | null;
  is_reachable: boolean;
  is_usable: boolean;
  force_disabled: boolean;
  is_build_server: boolean;
  server_role: string | null;
  is_swarm_manager: boolean;
  is_swarm_worker: boolean;
  is_sentinel_enabled: boolean;
  is_metrics_enabled: boolean;
  is_sentinel_debug_enabled: boolean;
  sentinel_token: string | null;
  sentinel_custom_url: string | null;
  sentinel_metrics_refresh_rate_seconds: number;
  sentinel_metrics_history_days: number;
  sentinel_push_interval_seconds: number;
  is_traffic_analytics_enabled: boolean;
  traffic_topn: number | null;
  traffic_sample_threshold: number | null;
  traffic_retention_1h_days: number | null;
  traffic_retention_1d_days: number | null;
  is_geoip_enabled: boolean;
  geoip_refresh_days: number | null;
  geoip_maxmind_license_key: string | null;
  traffic_ip_mode: string | null;
  /** DP-233: the push's storage check and log drain check. */
  server_disk_usage_notification_threshold: number | null;
  server_disk_usage_notification_interval_hours: number | null;
  is_logdrain_newrelic_enabled: boolean;
  is_logdrain_axiom_enabled: boolean;
  is_logdrain_custom_enabled: boolean;
}

const SETTINGS = [
  "is_reachable", "is_usable", "force_disabled", "is_build_server", "server_role", "is_swarm_manager", "is_swarm_worker", "is_sentinel_enabled",
  "is_metrics_enabled", "is_sentinel_debug_enabled", "sentinel_token", "sentinel_custom_url", "sentinel_metrics_refresh_rate_seconds",
  "sentinel_metrics_history_days", "sentinel_push_interval_seconds", "is_traffic_analytics_enabled", "traffic_topn", "traffic_sample_threshold",
  "traffic_retention_1h_days", "traffic_retention_1d_days", "is_geoip_enabled", "geoip_refresh_days", "geoip_maxmind_license_key", "traffic_ip_mode",
  "server_disk_usage_notification_threshold", "server_disk_usage_notification_interval_hours", "is_logdrain_newrelic_enabled", "is_logdrain_axiom_enabled",
  "is_logdrain_custom_enabled",
].map((c) => `st."${c}"`);

/** $server->refresh() with its settings; null when it is gone. */
export async function findSentinelServer(tx: SqlExecutor, serverId: Id): Promise<SentinelServerRow | null> {
  const r = await tx.execute<SentinelServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s.ip, s."user", s.proxy, s.server_metadata,
            s.sentinel_updated_at::text AS sentinel_updated_at, s.sentinel_waiting_since::text AS sentinel_waiting_since, ${SETTINGS.join(", ")}
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** ensureValidSentinelToken()'s save: the new (sealed) token. */
export async function setSentinelToken(tx: SqlExecutor, serverId: Id, sealed: string): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET sentinel_token = $2, updated_at = ${NOW} WHERE server_id = $1`, [serverId, sealed]);
}

/** generateSentinelUrl()'s save. */
export async function setSentinelCustomUrl(tx: SqlExecutor, serverId: Id, url: string | null): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET sentinel_custom_url = $2, updated_at = ${NOW} WHERE server_id = $1`, [serverId, url]);
}

/**
 * StartSentinel before its batch: sentinelHeartbeat(isReset: true) — sentinel_updated_at 6000 minutes ago — and
 * sentinel_waiting_since now. StopSentinel: the heartbeat reset only (`waiting` false).
 */
export async function resetSentinelHeartbeat(tx: SqlExecutor, serverId: Id, waiting: boolean): Promise<void> {
  await tx.execute(
    `UPDATE deploy.servers SET sentinel_updated_at = ${NOW} - interval '6000 minutes'${waiting ? `, sentinel_waiting_since = ${NOW}` : ""}, updated_at = ${NOW} WHERE id = $1`,
    [serverId],
  );
}

/** StartSentinel after its batch: is_sentinel_enabled true, and sentinel_waiting_since now again while it is set. */
export async function markSentinelStarted(tx: SqlExecutor, serverId: Id): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET is_sentinel_enabled = true, updated_at = ${NOW} WHERE server_id = $1 AND is_sentinel_enabled IS DISTINCT FROM true`, [serverId]);
  await tx.execute(`UPDATE deploy.servers SET sentinel_waiting_since = ${NOW} WHERE id = $1 AND sentinel_waiting_since IS NOT NULL`, [serverId]);
}

/** Show::… / the role change: is_sentinel_enabled false (StopSentinel follows). */
export async function markSentinelDisabled(tx: SqlExecutor, serverId: Id): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET is_sentinel_enabled = false, updated_at = ${NOW} WHERE server_id = $1`, [serverId]);
}

/**
 * SentinelController::push(): sentinel_waiting_since null and sentinelHeartbeat() — sentinel_updated_at now. Answers
 * whether Sentinel was live before (isSentinelLive(): a heartbeat within `liveSeconds`).
 */
export async function recordSentinelPush(tx: SqlExecutor, serverId: Id, liveSeconds: number): Promise<{ wasLive: boolean }> {
  const r = await tx.execute<{ was_live: boolean }>(
    `UPDATE deploy.servers s SET sentinel_waiting_since = NULL, sentinel_updated_at = ${NOW}, updated_at = ${NOW}
       FROM (SELECT id, sentinel_updated_at AS before FROM deploy.servers WHERE id = $1) b
      WHERE s.id = b.id
      RETURNING (b.before IS NOT NULL AND b.before > ${NOW} - make_interval(secs => $2::int)) AS was_live`,
    [serverId, liveSeconds],
  );
  return { wasLive: r.rows[0]?.was_live === true };
}

/** Charts::saveMetricsSettings() and toggleMetrics(). */
export async function updateSentinelMetricsSettings(
  tx: SqlExecutor,
  serverId: Id,
  changes: Partial<Record<"is_metrics_enabled" | "sentinel_metrics_refresh_rate_seconds" | "sentinel_metrics_history_days" | "sentinel_push_interval_seconds", number | boolean>>,
): Promise<void> {
  const entries = Object.entries(changes).filter(([, v]) => v !== undefined);
  if (!entries.length) return;
  const sets = entries.map(([c], i) => `"${c}" = $${i + 2}`).join(", ");
  await tx.execute(`UPDATE deploy.server_settings SET ${sets}, updated_at = ${NOW} WHERE server_id = $1`, [serverId, ...entries.map(([, v]) => v)]);
}
