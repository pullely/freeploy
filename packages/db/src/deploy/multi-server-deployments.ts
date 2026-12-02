// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (__construct: $this->destination,
// $this->server, $this->is_this_additional_server; handleSuccessfulDeployment, sendMultiServerDeploymentNotification)
// (Apache-2.0), modified.
//
// DP-207: a deployment to one of an application's additional servers. Its row names that server and its network
// (queue_application_deployment(server:, destination:)); the job deploys there, and the application's own server is
// only where its labels and its Compose parse come from. findDeploymentServer() reads the server a deployment runs on
// with the columns the deployment reads of the application's server (SELECT_DEPLOYMENT_APPLICATION's), so the engine
// can deploy to it. The cache entries of a deployment to several servers are rows of deploy.multi_server_deployments
// (migration 860). Every function takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

/** The server a deployment runs on, with the columns of DeployDeploymentApplicationRow that are its server's, and its network. */
export interface DeployDeploymentServerRow extends SqlRow {
  server_id: number;
  server_uuid: string;
  server_name: string;
  server_ip: string;
  server_user: string | null;
  server_port: number | null;
  server_proxy: unknown;
  server_is_swarm_manager: boolean | null;
  server_is_swarm_worker: boolean | null;
  server_is_reachable: boolean | null;
  server_is_usable: boolean | null;
  server_force_disabled: boolean | null;
  server_docker_version: string | null;
  server_timezone: string | null;
  server_generate_exact_labels: boolean | null;
  server_wildcard_domain: string | null;
  server_traefik_certificate_resolver: string | null;
  server_is_traffic_analytics_enabled: boolean | null;
  is_logdrain_newrelic_enabled: boolean | null;
  is_logdrain_axiom_enabled: boolean | null;
  is_logdrain_custom_enabled: boolean | null;
  is_logdrain_cloudwatch_enabled: boolean | null;
  logdrain_cloudwatch_region: string | null;
  logdrain_cloudwatch_group: string | null;
  logdrain_cloudwatch_stream_prefix: string | null;
  /** ServerSetting::effectiveServerRole(): "deployment", "build" or "both". */
  server_role: string | null;
  /** $this->server->destinations()->where('id', $destination_id)->first(): a standalone network first, then a Swarm one. */
  destination_id: number | null;
  destination_network: string | null;
}

/**
 * Server::find($deployment->server_id) and its destination of that id: the columns a deployment reads of its server.
 * Null when the server is gone.
 */
export async function findDeploymentServer(tx: SqlExecutor, serverId: string | number, destinationId: string | number | null): Promise<DeployDeploymentServerRow | null> {
  if (!/^\d+$/.test(String(serverId))) return null;
  const destination = destinationId !== null && /^\d+$/.test(String(destinationId)) ? String(destinationId) : null;
  const r = await tx.execute<DeployDeploymentServerRow>(
    `SELECT s.id AS server_id, s.uuid AS server_uuid, s.name AS server_name, s.ip AS server_ip, s."user" AS server_user, s.port AS server_port,
            s.proxy AS server_proxy,
            ss.is_swarm_manager AS server_is_swarm_manager, ss.is_swarm_worker AS server_is_swarm_worker,
            ss.is_reachable AS server_is_reachable, ss.is_usable AS server_is_usable, ss.force_disabled AS server_force_disabled,
            ss.docker_version AS server_docker_version, ss.server_timezone AS server_timezone,
            ss.generate_exact_labels AS server_generate_exact_labels, ss.wildcard_domain AS server_wildcard_domain,
            ss.traefik_certificate_resolver AS server_traefik_certificate_resolver,
            ss.is_traffic_analytics_enabled AS server_is_traffic_analytics_enabled,
            ss.is_logdrain_newrelic_enabled, ss.is_logdrain_axiom_enabled, ss.is_logdrain_custom_enabled, ss.is_logdrain_cloudwatch_enabled,
            ss.logdrain_cloudwatch_region, ss.logdrain_cloudwatch_group, ss.logdrain_cloudwatch_stream_prefix,
            COALESCE(ss.server_role, CASE WHEN ss.is_build_server THEN 'build' ELSE 'both' END) AS server_role,
            d.id AS destination_id, d.network AS destination_network
       FROM deploy.servers s
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
       LEFT JOIN LATERAL (
         SELECT x.id, x.network FROM (
           SELECT sd.id, sd.network, 0 AS o FROM deploy.standalone_dockers sd WHERE sd.server_id = s.id AND sd.id = $2::bigint
           UNION ALL
           SELECT wd.id, wd.network, 1 AS o FROM deploy.swarm_dockers wd WHERE wd.server_id = s.id AND wd.id = $2::bigint
         ) x ORDER BY x.o LIMIT 1
       ) d ON true
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId, destination],
  );
  const row = r.rows[0];
  return row ? { ...row, server_id: Number(row.server_id), destination_id: row.destination_id === null ? null : Number(row.destination_id) } : null;
}

/** $application->additional_servers()->wherePivot('server_id', $serverId)->count() > 0 */
export async function isAdditionalServerOf(tx: SqlExecutor, applicationId: string | number, serverId: string | number): Promise<boolean> {
  const r = await tx.execute("SELECT 1 FROM deploy.additional_destinations WHERE application_id = $1 AND server_id = $2 LIMIT 1", [applicationId, serverId]);
  return r.rows.length > 0;
}

/**
 * ComplexStatusCheck: $application->additional_servers()->updateExistingPivot($serverId, ['status' => $status]) — the
 * application's status on one of its additional servers (also when it has more than one network there).
 */
export async function updateAdditionalServerStatus(tx: SqlExecutor, applicationId: string | number, serverId: string | number, status: string): Promise<void> {
  await tx.execute(
    "UPDATE deploy.additional_destinations SET status = $3, updated_at = date_trunc('second', timezone('UTC', now())) WHERE application_id = $1 AND server_id = $2 AND status IS DISTINCT FROM $3",
    [applicationId, serverId, status],
  );
}

/** How long Coolify keeps the two entries: now()->addDay(). */
const ONE_DAY = "interval '1 day'";

/** Cache::put("multi-server-deployment-queued:{$uuid}", true, now()->addDay()) */
export async function putMultiServerDeploymentQueued(tx: SqlExecutor, parentDeploymentUuid: string): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.multi_server_deployments (org_id, parent_deployment_uuid, kind, expires_at)
     VALUES (deploy.current_org(), $1, 'queued', now() + ${ONE_DAY})
     ON CONFLICT (org_id, parent_deployment_uuid, kind) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
    [parentDeploymentUuid],
  );
}

/** Cache::has("multi-server-deployment-queued:{$uuid}") */
export async function multiServerDeploymentQueued(tx: SqlExecutor, parentDeploymentUuid: string): Promise<boolean> {
  const r = await tx.execute("SELECT 1 FROM deploy.multi_server_deployments WHERE parent_deployment_uuid = $1 AND kind = 'queued' AND expires_at > now()", [parentDeploymentUuid]);
  return r.rows.length > 0;
}

/** Cache::add("multi-server-deployment-notified:{$uuid}", true, now()->addDay()): true only for the first one to add it. */
export async function claimMultiServerDeploymentNotified(tx: SqlExecutor, parentDeploymentUuid: string): Promise<boolean> {
  const r = await tx.execute(
    `INSERT INTO deploy.multi_server_deployments AS m (org_id, parent_deployment_uuid, kind, expires_at)
     VALUES (deploy.current_org(), $1, 'notified', now() + ${ONE_DAY})
     ON CONFLICT (org_id, parent_deployment_uuid, kind) DO UPDATE SET expires_at = EXCLUDED.expires_at WHERE m.expires_at <= now()
     RETURNING m.parent_deployment_uuid`,
    [parentDeploymentUuid],
  );
  return r.rows.length > 0;
}

/** ApplicationDeploymentQueue::where('parent_deployment_uuid', $uuid)->get(['deployment_uuid', 'status']) */
export async function listChildDeployments(tx: SqlExecutor, parentDeploymentUuid: string): Promise<Array<{ deployment_uuid: string; status: string }>> {
  const r = await tx.execute<{ deployment_uuid: string; status: string }>(
    "SELECT deployment_uuid, status FROM deploy.application_deployment_queues WHERE parent_deployment_uuid = $1 ORDER BY id",
    [parentDeploymentUuid],
  );
  return r.rows;
}
