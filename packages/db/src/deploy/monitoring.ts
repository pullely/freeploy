// Derived from coollabsio/coolify@91b7e3e:app/Jobs/{ServerManagerJob,ServerConnectionCheckJob,ServerCheckJob,
// NotifyResourceStoppedJob}.php, app/Actions/Docker/GetContainersStatus.php, app/Models/{Server,NotificationThrottle}.php
// (applications(), databases(), services(), markResourcesAsExited, claim, release, wasSent) and
// app/Services/RestartCountTracker.php (Apache-2.0), modified.
//
// DP-142: the rows of the scheduled status check. listServersToCheck() is the cron's only cross-org read: run as the
// platform operator (asPlatformAdmin), it answers each server's id, uuid and org — nothing else — so the cron can
// start one check per server. Every other function runs in withOrg() for that server's org: the server's state, the
// resources on it (applications and databases through its destinations, services by server_id), their status
// changes, and deploy.notification_throttles, which holds when a notification was last sent (Coolify's
// NotificationThrottle; the table has no unique index, so a claim is an INSERT … WHERE NOT EXISTS).
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DATABASE_TABLES, type DatabaseEngine } from "./databases.js";
import { DESTINATION_MORPH_CLASS } from "./destinations.js";

type Id = string | number;

/** Laravel's timestamps are UTC wall-clock times in TIMESTAMP(0) WITHOUT TIME ZONE columns. */
const NOW = "date_trunc('second', timezone('UTC', now()))";

/** Server::PLACEHOLDER_IP: a server whose machine does not exist yet (Hostinger) is never checked. */
const PLACEHOLDER_IP = "1.2.3.4";

/** The standalone databases that run a container (SQLite is a file). */
export const MONITORED_DATABASE_ENGINES = ["postgresql", "redis", "mongodb", "mysql", "mariadb", "keydb", "dragonfly", "clickhouse"] as const satisfies readonly DatabaseEngine[];

/** A server the cron starts a check for. */
export interface ServerToCheckRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  unreachable_count: number;
}

/**
 * ServerManagerJob::getServerIds() and dispatchConnectionChecks(): every server that is not deleted, has a real IP, is
 * not force-disabled, is not a Swarm worker and is not being validated — and that was reachable once (reachable now,
 * or counting failed checks), so a server that never passed a validation is left to its validation. Run as the
 * platform operator; answers only what the dispatch needs.
 */
export async function listServersToCheck(tx: SqlExecutor): Promise<ServerToCheckRow[]> {
  const r = await tx.execute<ServerToCheckRow>(
    `SELECT s.id::text AS id, s.uuid, s.org_id::text AS org_id, s.unreachable_count
       FROM deploy.servers s
       JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.deleted_at IS NULL AND s.ip <> $1 AND NOT s.is_validating
        AND NOT st.force_disabled AND NOT st.is_swarm_worker
        AND (st.is_reachable OR s.unreachable_count > 0)
      ORDER BY s.id`,
    [PLACEHOLDER_IP],
  );
  return r.rows;
}

/** What a check reads of its server. */
export interface MonitoredServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  ip: string;
  unreachable_count: number;
  is_reachable: boolean;
  is_usable: boolean;
  force_disabled: boolean;
  is_build_server: boolean;
  is_swarm_worker: boolean;
  /** DP-183: a Swarm manager's containers are its services (Server::getContainers()). */
  is_swarm_manager: boolean;
}

export async function findMonitoredServer(tx: SqlExecutor, serverId: Id): Promise<MonitoredServerRow | null> {
  const r = await tx.execute<MonitoredServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s.ip, s.unreachable_count, st.is_reachable, st.is_usable, st.force_disabled, st.is_build_server, st.is_swarm_worker,
            st.is_swarm_manager
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** ServerConnectionCheckJob: a failed check — unreachable_count + 1; answers the new count. */
export async function incrementServerUnreachableCount(tx: SqlExecutor, serverId: Id): Promise<number> {
  const r = await tx.execute<{ unreachable_count: number }>(`UPDATE deploy.servers SET unreachable_count = unreachable_count + 1, updated_at = ${NOW} WHERE id = $1 RETURNING unreachable_count`, [serverId]);
  return Number(r.rows[0]?.unreachable_count ?? 0);
}

/** ServerConnectionCheckJob: the settings' is_reachable and is_usable, and the count back to 0 when the server answered. */
export async function setServerReachability(tx: SqlExecutor, serverId: Id, reachable: boolean, usable: boolean): Promise<void> {
  await tx.execute(`UPDATE deploy.server_settings SET is_reachable = $2, is_usable = $3, updated_at = ${NOW} WHERE server_id = $1 AND (is_reachable IS DISTINCT FROM $2 OR is_usable IS DISTINCT FROM $3)`, [serverId, reachable, usable]);
  if (reachable) await tx.execute(`UPDATE deploy.servers SET unreachable_count = 0 WHERE id = $1 AND unreachable_count > 0`, [serverId]);
}

/** A resource on the server, with what GetContainersStatus and the notifications read of it. */
export interface MonitoredResourceRow extends SqlRow {
  kind: "application" | "database" | "service_application" | "service_database" | "preview";
  /** The table in the deploy schema. */
  table: string;
  /** getMorphClass() */
  morph_class: string;
  id: string;
  uuid: string;
  name: string;
  status: string;
  fqdn: string | null;
  restart_count: number;
  max_restart_count: number | null;
  restart_limit_reached: boolean;
  last_restart_at: string | null;
  /** Applications: docker_compose_raw; service parts: their service's. */
  docker_compose_raw: string | null;
  git_branch: string | null;
  /** Service parts: their service. */
  service_id: string | null;
  service_uuid: string | null;
  environment_uuid: string | null;
  environment_name: string | null;
  project_uuid: string | null;
  project_name: string | null;
  /** Applications: a deployment is queued or in progress (NotifyResourceStoppedJob::isDeploying). */
  deploying: boolean;
  /** Applications on more than one server: ComplexStatusCheck's, not this check's. */
  additional_servers: boolean;
  /** DP-208: a standalone database's or a service database's is_public (its TCP proxy); false for the others. */
  is_public?: boolean;
  /** DP-143: a preview's application and pull request. */
  application_id?: string | null;
  pull_request_id?: number | null;
}

const ENVIRONMENT = `LEFT JOIN deploy.environments e ON e.id = t.environment_id LEFT JOIN deploy.projects p ON p.id = e.project_id`;
/** On the server through a destination: $1 the server, $2 and $3 the two destination morph classes. */
const ON_SERVER = `((t.destination_type = $2 AND t.destination_id IN (SELECT id FROM deploy.standalone_dockers WHERE server_id = $1))
    OR (t.destination_type = $3 AND t.destination_id IN (SELECT id FROM deploy.swarm_dockers WHERE server_id = $1)))`;
const DESTINATIONS = [DESTINATION_MORPH_CLASS.standalone, DESTINATION_MORPH_CLASS.swarm];

/** Server::applications(), databases() (but SQLite) and services()' parts, each with its environment and project. */
export async function listServerMonitoredResources(tx: SqlExecutor, serverId: Id): Promise<MonitoredResourceRow[]> {
  const out: MonitoredResourceRow[] = [];
  const apps = await tx.execute<MonitoredResourceRow>(
    `SELECT 'application' AS kind, 'applications' AS "table", $4::text AS morph_class, t.id::text AS id, t.uuid, t.name, t.status, t.fqdn,
            t.restart_count, t.max_restart_count, t.restart_limit_reached, t.last_restart_at::text AS last_restart_at, t.docker_compose_raw, t.git_branch,
            NULL::text AS service_id, NULL::text AS service_uuid, e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name,
            EXISTS (SELECT 1 FROM deploy.application_deployment_queues q WHERE q.application_id = t.id::text AND q.pull_request_id = 0 AND q.status IN ('queued', 'in_progress')) AS deploying,
            EXISTS (SELECT 1 FROM deploy.additional_destinations ad WHERE ad.application_id = t.id) AS additional_servers, false AS is_public
       FROM deploy.applications t ${ENVIRONMENT}
      WHERE t.deleted_at IS NULL AND ${ON_SERVER}
      ORDER BY t.id`,
    [serverId, ...DESTINATIONS, "App\\Models\\Application"],
  );
  out.push(...apps.rows);
  for (const engine of MONITORED_DATABASE_ENGINES) {
    const d = DATABASE_TABLES[engine];
    const rows = await tx.execute<MonitoredResourceRow>(
      `SELECT 'database' AS kind, $4::text AS "table", $5::text AS morph_class, t.id::text AS id, t.uuid, t.name, t.status, NULL::text AS fqdn,
              t.restart_count, NULL::int AS max_restart_count, false AS restart_limit_reached, t.last_restart_at::text AS last_restart_at, NULL::text AS docker_compose_raw, NULL::text AS git_branch,
              NULL::text AS service_id, NULL::text AS service_uuid, e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name,
              false AS deploying, false AS additional_servers, COALESCE(t.is_public, false) AS is_public
         FROM deploy.${d.table} t ${ENVIRONMENT}
        WHERE t.deleted_at IS NULL AND ${ON_SERVER}
        ORDER BY t.id`,
      [serverId, ...DESTINATIONS, d.table, d.morphClass],
    );
    out.push(...rows.rows);
  }
  for (const [kind, table, morph] of [
    ["service_application", "service_applications", "App\\Models\\ServiceApplication"],
    ["service_database", "service_databases", "App\\Models\\ServiceDatabase"],
  ] as const) {
    const parts = await tx.execute<MonitoredResourceRow>(
      `SELECT $2::text AS kind, $3::text AS "table", $4::text AS morph_class, x.id::text AS id, x.uuid, x.name, x.status, ${kind === "service_application" ? "x.fqdn" : "NULL::text"} AS fqdn,
              ${kind === "service_application" ? "x.restart_count, x.max_restart_count, x.restart_limit_reached, x.last_restart_at::text" : "0 AS restart_count, NULL::int AS max_restart_count, false AS restart_limit_reached, NULL::text"} AS last_restart_at,
              t.docker_compose_raw, NULL::text AS git_branch, t.id::text AS service_id, t.uuid AS service_uuid,
              e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name, false AS deploying, false AS additional_servers,
              ${kind === "service_database" ? "COALESCE(x.is_public, false)" : "false"} AS is_public
         FROM deploy.${table} x JOIN deploy.services t ON t.id = x.service_id AND t.deleted_at IS NULL ${ENVIRONMENT}
        WHERE x.deleted_at IS NULL AND t.server_id = $1
        ORDER BY t.id, x.id`,
      [serverId, kind, table, morph],
    );
    out.push(...parts.rows);
  }
  // DP-143: Server::previews(): the previews of the server's applications.
  const previews = await tx.execute<MonitoredResourceRow>(
    `SELECT 'preview' AS kind, 'application_previews' AS "table", $4::text AS morph_class, x.id::text AS id, x.uuid, t.name, x.status, x.fqdn,
            x.restart_count, x.max_restart_count, x.restart_limit_reached, x.last_restart_at::text AS last_restart_at, NULL::text AS docker_compose_raw, t.git_branch,
            NULL::text AS service_id, NULL::text AS service_uuid, e.uuid AS environment_uuid, e.name AS environment_name, p.uuid AS project_uuid, p.name AS project_name,
            false AS deploying, false AS additional_servers, false AS is_public, t.id::text AS application_id, x.pull_request_id
       FROM deploy.application_previews x JOIN deploy.applications t ON t.id = x.application_id AND t.deleted_at IS NULL ${ENVIRONMENT}
      WHERE x.deleted_at IS NULL AND ${ON_SERVER}
      ORDER BY x.id`,
    [serverId, ...DESTINATIONS, "App\\Models\\ApplicationPreview"],
  );
  out.push(...previews.rows);
  return out;
}

/** What GetContainersStatus changes on a resource; `seen` sets last_online_at. */
export interface MonitoredResourceChanges {
  status?: string;
  seen?: boolean;
  restart_count?: number;
  /** "now" or null */
  last_restart_at?: "now" | null;
  last_restart_type?: "crash" | null;
  restart_limit_reached?: boolean;
  container_present?: boolean;
}

/** The columns each kind of row has, beyond status and last_online_at. */
const COLUMNS: Record<MonitoredResourceRow["kind"], readonly (keyof MonitoredResourceChanges)[]> = {
  application: ["restart_count", "last_restart_at", "last_restart_type", "restart_limit_reached", "container_present"],
  database: ["restart_count", "last_restart_at"],
  service_application: ["restart_count", "last_restart_at", "last_restart_type", "restart_limit_reached"],
  service_database: [],
  preview: [],
};

const TABLES = new Set(["applications", "service_applications", "service_databases", "application_previews", ...MONITORED_DATABASE_ENGINES.map((e) => DATABASE_TABLES[e].table)]);

/** $resource->update([...]) of the check, on one row of the server's org. */
export async function updateMonitoredResource(tx: SqlExecutor, kind: MonitoredResourceRow["kind"], table: string, id: Id, changes: MonitoredResourceChanges): Promise<boolean> {
  if (!TABLES.has(table)) throw new Error(`Not a monitored table: ${table}`);
  const sets: string[] = [];
  const params: unknown[] = [id];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (changes.status !== undefined) sets.push(`status = ${bind(changes.status)}::varchar`);
  if (changes.seen) sets.push(`last_online_at = ${NOW}`);
  for (const column of COLUMNS[kind]) {
    const value = changes[column];
    if (value === undefined) continue;
    if (column === "last_restart_at") sets.push(`last_restart_at = ${value === "now" ? NOW : "NULL"}`);
    else sets.push(`"${column}" = ${bind(value)}`);
  }
  if (sets.length === 0) return true;
  const r = await tx.execute(`UPDATE deploy.${table} SET ${[...sets, `updated_at = ${NOW}`].join(", ")} WHERE id = $1 AND deleted_at IS NULL RETURNING id`, params);
  return r.rows.length > 0;
}

/**
 * DP-147: GetContainersStatus's / HasRestartLimit::trackRestartCount()'s claim of the restart limit — `restart_limit_reached`
 * set where it was not; true when this call set it (only the claiming check stops the resource and tells its team).
 */
export async function claimRestartLimit(tx: SqlExecutor, table: "applications" | "service_applications", id: Id): Promise<boolean> {
  const r = await tx.execute(`UPDATE deploy.${table} SET restart_limit_reached = true, updated_at = ${NOW} WHERE id = $1 AND deleted_at IS NULL AND NOT restart_limit_reached RETURNING id`, [id]);
  return r.rows.length > 0;
}

/** Server::markResourcesAsExited(): every application, database and service part on the server. */
export async function markServerResourcesExited(tx: SqlExecutor, serverId: Id): Promise<void> {
  for (const row of await listServerMonitoredResources(tx, serverId)) {
    if (row.kind === "preview") continue;
    if (row.status !== "exited") await updateMonitoredResource(tx, row.kind, row.table, row.id, { status: "exited" });
  }
}

/** One resource again, for the confirmation after the delay (NotifyResourceStoppedJob::handle()). */
export async function findMonitoredResource(tx: SqlExecutor, serverId: Id, kind: MonitoredResourceRow["kind"], id: Id): Promise<MonitoredResourceRow | null> {
  return (await listServerMonitoredResources(tx, serverId)).find((r) => r.kind === kind && r.id === String(id)) ?? null;
}

/**
 * NotificationThrottle::claim(): true when the notification was never sent for the notifiable, or (with
 * `sentBeforeMinutes`) last sent longer ago than that — the row then holds the time of this send.
 */
export async function claimNotificationThrottle(tx: SqlExecutor, orgId: string, notifiable: { type: string; id: Id }, notification: string, sentBeforeMinutes: number | null = null): Promise<boolean> {
  if (sentBeforeMinutes !== null) {
    const renewed = await tx.execute(
      `UPDATE deploy.notification_throttles SET sent_at = now() WHERE notifiable_type = $1 AND notifiable_id = $2 AND notification = $3 AND sent_at < now() - make_interval(mins => $4::int) RETURNING id`,
      [notifiable.type, notifiable.id, notification, sentBeforeMinutes],
    );
    if (renewed.rows.length > 0) return true;
  }
  const r = await tx.execute(
    `INSERT INTO deploy.notification_throttles (notifiable_type, notifiable_id, notification, sent_at, org_id)
     SELECT $1::varchar, $2::bigint, $3::varchar, now(), $4::uuid
      WHERE NOT EXISTS (SELECT 1 FROM deploy.notification_throttles WHERE notifiable_type = $1::varchar AND notifiable_id = $2::bigint AND notification = $3::varchar)
     RETURNING id`,
    [notifiable.type, notifiable.id, notification, orgId],
  );
  return r.rows.length > 0;
}

/** NotificationThrottle::release(): true when a row was removed. */
export async function releaseNotificationThrottle(tx: SqlExecutor, notifiable: { type: string; id: Id }, notification: string): Promise<boolean> {
  const r = await tx.execute(`DELETE FROM deploy.notification_throttles WHERE notifiable_type = $1 AND notifiable_id = $2 AND notification = $3 RETURNING id`, [notifiable.type, notifiable.id, notification]);
  return r.rows.length > 0;
}

/** NotificationThrottle::wasSent() */
export async function notificationThrottleSent(tx: SqlExecutor, notifiable: { type: string; id: Id }, notification: string): Promise<boolean> {
  const r = await tx.execute(`SELECT 1 FROM deploy.notification_throttles WHERE notifiable_type = $1 AND notifiable_id = $2 AND notification = $3 LIMIT 1`, [notifiable.type, notifiable.id, notification]);
  return r.rows.length > 0;
}
