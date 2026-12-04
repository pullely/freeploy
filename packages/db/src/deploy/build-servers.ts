// Derived from coollabsio/coolify@91b7e3e:app/Models/Application.php (mustBuildOnBuildServer, supportsBuildServer,
// isBuildServerEnabled, buildServerCandidates), app/Models/Server.php (buildServers, whereServerRole),
// app/Models/ServerSetting.php (effectiveServerRole) and bootstrap/helpers/applications.php (next_queuable,
// least_busy_build_server) (Apache-2.0), modified.
//
// DP-156: the build servers a deployment can build on. A deployment builds on a build server of its org when its
// application has "Use a Build Server" on, or when its server is set to deployments only — never for a Docker image
// application (nothing to build) or a Docker Compose one (Compose does not use build servers), and never on an
// additional server that pulls the image the main server pushed. Each deployment holds one build slot of the server
// that builds it: admission reserves the least busy build server with a free slot in build_server_id, and the job
// takes that one, or the least busy one again when the reservation is gone. Every function takes the transaction
// of withOrg(): row-level security confines each query to the org, as Coolify's whereTeamId() does.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

/** Laravel's timestamps are UTC wall-clock times in TIMESTAMP(0) WITHOUT TIME ZONE columns. */
const NOW = "date_trunc('second', timezone('UTC', now()))";

/** A build server of the org, as a deployment picks it: no credentials, only what the job names and counts. */
export interface DeployBuildServerRow extends SqlRow {
  id: number;
  uuid: string;
  name: string;
  user: string;
  /** server_settings.concurrent_builds: the builds it runs at once. */
  concurrent_builds: number;
  /** active_builds_on_server(): the running deployments it builds. */
  active_builds: number;
  /** server_settings.docker_version: what `docker stop` is written for until the job asks the server again. */
  docker_version: string | null;
}

/** What decides whether a deployment of an application on a server builds on a build server. */
export interface DeployBuildServerNeed extends SqlRow {
  build_pack: string;
  docker_registry_image_name: string | null;
  is_build_server_enabled: boolean;
  /** ServerSetting::effectiveServerRole() of the deployment's server. */
  server_role: string;
  /** The server is one of the application's additional servers. */
  is_additional_server: boolean;
}

const filled = (value: string | null | undefined): boolean => typeof value === "string" && value.trim() !== "";

/** Application::supportsBuildServer(): Docker image applications build nothing, Compose ones do not use build servers. */
export const supportsBuildServer = (buildPack: string): boolean => buildPack !== "dockerimage" && buildPack !== "dockercompose";

/** Application::mustBuildOnBuildServer($server): a deployments-only server cannot build this application. */
export const mustBuildOnBuildServer = (need: Pick<DeployBuildServerNeed, "build_pack" | "server_role">): boolean => need.server_role === "deployment" && supportsBuildServer(need.build_pack);

/** Application::isBuildServerEnabled(): the setting stays saved when the build pack changes, so it counts only where it applies. */
export const isBuildServerEnabled = (need: Pick<DeployBuildServerNeed, "build_pack" | "is_build_server_enabled">): boolean => supportsBuildServer(need.build_pack) && Boolean(need.is_build_server_enabled);

/** What buildServerCandidates() reads of an application and a server; null when either is gone. */
export async function findBuildServerNeed(tx: SqlExecutor, applicationId: string | number, serverId: string | number): Promise<DeployBuildServerNeed | null> {
  if (!/^\d+$/.test(String(applicationId))) return null;
  const r = await tx.execute<DeployBuildServerNeed>(
    `SELECT a.build_pack, a.docker_registry_image_name, COALESCE(st.is_build_server_enabled, false) AS is_build_server_enabled,
            COALESCE(ss.server_role, CASE WHEN ss.is_build_server THEN 'build' ELSE 'both' END) AS server_role,
            EXISTS (SELECT 1 FROM deploy.additional_destinations p WHERE p.application_id = a.id AND p.server_id = s.id) AS is_additional_server
       FROM deploy.applications a
       LEFT JOIN deploy.application_settings st ON st.application_id = a.id
       JOIN deploy.servers s ON s.id = $2 AND s.deleted_at IS NULL
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [applicationId, serverId],
  );
  return r.rows[0] ?? null;
}

/**
 * Application::buildServerCandidates($server): Server::buildServers($teamId)->whereKeyNot($server->id) — the org's
 * reachable, usable, enabled build-only servers that are no Swarm worker and not dedicated to GitHub Actions runners
 * (DP-320) — with
 * their running builds. Empty when the deployment builds on its own server, or pulls the image on an additional one.
 */
export async function listBuildServerCandidates(tx: SqlExecutor, applicationId: string | number, serverId: string | number): Promise<DeployBuildServerRow[]> {
  const need = await findBuildServerNeed(tx, applicationId, serverId);
  if (!need) return [];
  if (filled(need.docker_registry_image_name) && need.is_additional_server) return [];
  if (!mustBuildOnBuildServer(need) && !isBuildServerEnabled(need)) return [];
  const r = await tx.execute<DeployBuildServerRow>(
    `SELECT s.id, s.uuid, s.name, s."user", COALESCE(ss.concurrent_builds, 2) AS concurrent_builds, ss.docker_version,
            (SELECT count(*) FROM deploy.application_deployment_queues q
              WHERE q.status = 'in_progress' AND (q.build_server_id = s.id OR (q.server_id = s.id AND q.build_server_id IS NULL)))::int AS active_builds
       FROM deploy.servers s
       JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.id <> $1 AND s.deleted_at IS NULL
        AND ss.is_reachable AND ss.is_usable AND NOT ss.is_swarm_worker AND NOT ss.force_disabled
        AND NOT EXISTS (SELECT 1 FROM deploy.github_runner_configs g WHERE g.server_id = s.id AND g.is_enabled AND g.is_dedicated)
        AND (ss.server_role = 'build' OR (ss.server_role IS NULL AND ss.is_build_server))
      ORDER BY s.id`,
    [serverId],
  );
  return r.rows.map((row) => ({ ...row, id: Number(row.id), concurrent_builds: Number(row.concurrent_builds), active_builds: Number(row.active_builds) }));
}

/** Server::query()->whereKey($ids)->orderBy('id')->lockForUpdate(): deployments of other servers take the same build slots. */
export async function lockBuildServers(tx: SqlExecutor, ids: number[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute("SELECT id FROM deploy.servers WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE", [ids]);
}

/**
 * least_busy_build_server(): the build server with the fewest running builds, at random among equals. With
 * `onlyWithFreeSlot`, a server that runs as many builds as its "Concurrent builds" allows is skipped (null: all are full).
 */
export function leastBusyBuildServer<T extends Pick<DeployBuildServerRow, "active_builds" | "concurrent_builds">>(servers: T[], onlyWithFreeSlot = true, random: () => number = Math.random): T | null {
  const free = servers.filter((s) => !onlyWithFreeSlot || s.active_builds < s.concurrent_builds);
  // ->shuffle()->sortBy('builds')->first(): a stable sort of a shuffled list.
  const shuffled = [...free];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return shuffled.sort((a, b) => a.active_builds - b.active_builds)[0] ?? null;
}

/** "$this->application_deployment_queue->update(['build_server_id' => …])": saved when the job picks it, for the cancel. */
export async function setDeploymentBuildServer(tx: SqlExecutor, deploymentId: string | number, buildServerId: number): Promise<void> {
  await tx.execute(`UPDATE deploy.application_deployment_queues SET build_server_id = $2, updated_at = ${NOW} WHERE id = $1`, [deploymentId, buildServerId]);
}
