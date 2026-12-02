// Derived from coollabsio/coolify@91b7e3e:app/Jobs/DockerCleanupJob.php (the execution rows, failInterruptedExecutions),
// app/Actions/Server/CleanupDocker.php (activeDeployment, cleanupApplicationImages' queries), app/Models/Server.php
// (applications, primaryApplications) and app/Jobs/ScheduledJobManager.php (getServersForCleanupQuery) (Apache-2.0),
// modified.
//
// DP-146: what a Docker cleanup reads and writes — the server's settings and applications, the deployments that keep
// the build cache, and the executions (docker_cleanup_executions) — and what the cron reads to find the servers whose
// cleanup is due. Every function but the two the cron calls takes the transaction of withOrg(); those are read as the
// platform operator.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";
const PLACEHOLDER_IP = "1.2.3.4";
const STANDALONE = "App\\\\Models\\\\StandaloneDocker";
const SWARM = "App\\\\Models\\\\SwarmDocker";

type Id = string | number;

/** A server the cron may clean: what the due check needs. */
export interface ServerToCleanRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  docker_cleanup_frequency: string | null;
  server_timezone: string | null;
  delete_unused_volumes: boolean;
  delete_unused_networks: boolean;
  /** Server::isFunctional(): getDockerCleanupSkipReason()'s server_not_functional when false. */
  server_functional: boolean;
}

/** getServersForCleanupQuery(): servers with an address, not deleted, with what the due and skip checks read. */
export async function listServersToClean(tx: SqlExecutor): Promise<ServerToCleanRow[]> {
  const r = await tx.execute<ServerToCleanRow>(
    `SELECT s.id::text AS id, s.uuid, s.org_id::text AS org_id, st.docker_cleanup_frequency, st.server_timezone, st.delete_unused_volumes, st.delete_unused_networks,
            (st.is_reachable AND st.is_usable AND NOT st.force_disabled) AS server_functional
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.deleted_at IS NULL AND s.ip IS NOT NULL AND s.ip <> '' AND s.ip <> $1
      ORDER BY s.id`,
    [PLACEHOLDER_IP],
  );
  return r.rows;
}

/** failInterruptedExecutions(): running executions older than the lock, failed; answers each with its server and org. */
export async function failInterruptedDockerCleanups(tx: SqlExecutor, olderThanSeconds: number, message: string): Promise<Array<{ org_id: string; server_id: string; server_uuid: string; server_name: string }>> {
  const r = await tx.execute<{ org_id: string; server_id: string; server_uuid: string; server_name: string }>(
    `UPDATE deploy.docker_cleanup_executions x SET status = 'failed', message = $2, finished_at = ${NOW}, updated_at = ${NOW}
       FROM deploy.servers s
      WHERE s.id = x.server_id AND x.status = 'running' AND x.finished_at IS NULL AND x.created_at < ${NOW} - make_interval(secs => $1::int)
      RETURNING x.org_id::text AS org_id, s.id::text AS server_id, s.uuid AS server_uuid, s.name AS server_name`,
    [olderThanSeconds, message],
  );
  return r.rows;
}

/** What a cleanup reads of its server. */
export interface CleanupServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  ip: string;
  is_reachable: boolean;
  is_usable: boolean;
  force_disabled: boolean;
  force_docker_cleanup: boolean;
  docker_cleanup_threshold: number;
  delete_unused_volumes: boolean;
  delete_unused_networks: boolean;
  disable_application_image_retention: boolean;
  dynamic_timeout: number | null;
}

export async function findCleanupServer(tx: SqlExecutor, serverId: Id): Promise<CleanupServerRow | null> {
  const r = await tx.execute<CleanupServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s.ip, st.is_reachable, st.is_usable, st.force_disabled, st.force_docker_cleanup, st.docker_cleanup_threshold,
            st.delete_unused_volumes, st.delete_unused_networks, st.disable_application_image_retention, st.dynamic_timeout
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** An application of the server, as cleanupApplicationImages() reads it. */
export interface CleanupApplicationRow extends SqlRow {
  id: string;
  uuid: string;
  docker_registry_image_name: string | null;
  docker_images_to_keep: number | null;
}

/** Server::applications(): those whose destination is on the server, then those it is an additional server of. */
export async function cleanupServerApplications(tx: SqlExecutor, serverId: Id): Promise<CleanupApplicationRow[]> {
  const r = await tx.execute<CleanupApplicationRow>(
    `SELECT a.id::text AS id, a.uuid, a.docker_registry_image_name, st.docker_images_to_keep, 0 AS ord
       FROM deploy.applications a
       LEFT JOIN deploy.application_settings st ON st.application_id = a.id
       LEFT JOIN deploy.standalone_dockers sd ON sd.id = a.destination_id AND a.destination_type = E'${STANDALONE}'
       LEFT JOIN deploy.swarm_dockers wd ON wd.id = a.destination_id AND a.destination_type = E'${SWARM}'
      WHERE a.deleted_at IS NULL AND COALESCE(sd.server_id, wd.server_id) = $1
     UNION ALL
     SELECT a.id::text AS id, a.uuid, a.docker_registry_image_name, st.docker_images_to_keep, 1 AS ord
       FROM deploy.additional_destinations ad JOIN deploy.applications a ON a.id = ad.application_id
       LEFT JOIN deploy.application_settings st ON st.application_id = a.id
      WHERE ad.server_id = $1 AND a.deleted_at IS NULL
     ORDER BY ord, id`,
    [serverId],
  );
  return r.rows.map(({ ord: _ord, ...row }) => row as CleanupApplicationRow);
}

/** CleanupDocker::activeDeployment(): a deployment queued or running on the server (target or build server), not stuck. */
export async function activeServerDeployment(tx: SqlExecutor, serverId: Id, timeoutSeconds: number): Promise<{ deployment_uuid: string } | null> {
  const r = await tx.execute<{ deployment_uuid: string }>(
    `SELECT deployment_uuid FROM deploy.application_deployment_queues
      WHERE (server_id = $1 OR build_server_id = $1) AND status IN ('queued', 'in_progress') AND updated_at >= ${NOW} - make_interval(secs => $2::int)
      ORDER BY id LIMIT 1`,
    [serverId, timeoutSeconds],
  );
  return r.rows[0] ?? null;
}

/** cleanupApplicationImages(): the applications with a deployment queued or running. */
export async function deployingApplicationIds(tx: SqlExecutor, applicationIds: Id[], timeoutSeconds: number): Promise<string[]> {
  if (applicationIds.length === 0) return [];
  const r = await tx.execute<{ application_id: string }>(
    `SELECT DISTINCT application_id FROM deploy.application_deployment_queues
      WHERE application_id = ANY($1::text[]) AND status IN ('queued', 'in_progress') AND updated_at >= ${NOW} - make_interval(secs => $2::int)`,
    [applicationIds.map(String), timeoutSeconds],
  );
  return r.rows.map((x) => x.application_id);
}

/** DockerCleanupExecution::create(['server_id' => …]): running. */
export async function insertDockerCleanupExecution(tx: SqlExecutor, e: { orgId: string; serverId: Id; uuid: string }): Promise<{ id: string; uuid: string }> {
  const r = await tx.execute<{ id: string; uuid: string }>(
    `INSERT INTO deploy.docker_cleanup_executions (uuid, status, server_id, org_id, created_at, updated_at) VALUES ($1, 'running', $2, $3, ${NOW}, ${NOW}) RETURNING id::text AS id, uuid`,
    [e.uuid, e.serverId, e.orgId],
  );
  return r.rows[0]!;
}

/** $execution_log->update([...]): the status, the message, the cleanup log (JSON), finished. Only a running row changes when `onlyRunning`. */
export async function updateDockerCleanupExecution(
  tx: SqlExecutor,
  id: Id,
  c: { status?: "success" | "failed"; message?: string; cleanupLog?: Array<{ command: string; output: string }>; finished?: boolean; onlyRunning?: boolean },
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [id];
  const set = (column: string, value: unknown, cast = "") => {
    params.push(value);
    sets.push(`${column} = $${params.length}${cast}`);
  };
  if (c.status !== undefined) set("status", c.status);
  if (c.message !== undefined) set("message", c.message);
  if (c.cleanupLog !== undefined) set("cleanup_log", JSON.stringify(c.cleanupLog), "::json");
  if (c.finished) sets.push(`finished_at = ${NOW}`);
  sets.push(`updated_at = ${NOW}`);
  const r = await tx.execute(`UPDATE deploy.docker_cleanup_executions SET ${sets.join(", ")} WHERE id = $1${c.onlyRunning ? " AND status = 'running' AND finished_at IS NULL" : ""} RETURNING id`, params);
  return r.rows.length > 0;
}

/** CleanupDocker::lastRunCacheKey(): whether a cleanup finished on the server in the last `seconds`. */
export async function dockerCleanupFinishedWithin(tx: SqlExecutor, serverId: Id, seconds: number): Promise<boolean> {
  const r = await tx.execute(
    `SELECT 1 FROM deploy.docker_cleanup_executions WHERE server_id = $1 AND status = 'success' AND finished_at >= ${NOW} - make_interval(secs => $2::int) LIMIT 1`,
    [serverId, seconds],
  );
  return r.rows.length > 0;
}

/** The server's latest executions (DockerCleanupExecutions, newest first), for the console. */
export async function listDockerCleanupExecutions(
  tx: SqlExecutor,
  serverId: Id,
  limit = 20,
): Promise<Array<{ uuid: string; status: string; message: string | null; cleanup_log: unknown; created_at: string | Date | null; finished_at: string | Date | null }>> {
  const r = await tx.execute<{ uuid: string; status: string; message: string | null; cleanup_log: unknown; created_at: string | Date | null; finished_at: string | Date | null }>(
    "SELECT uuid, status, message, cleanup_log, created_at, finished_at FROM deploy.docker_cleanup_executions WHERE server_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2",
    [serverId, limit],
  );
  return r.rows;
}
