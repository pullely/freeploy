// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (standaloneDockers, services,
// dockerComposeBasedApplications, dockerComposeBasedPreviewDeployments, isFunctional, isSwarm, isBuildServer,
// dockerVersion, isTrafficAnalyticsEnabled), app/Models/{Application,ApplicationPreview,Service}.php (isRunning)
// (Apache-2.0), modified.
//
// The rows behind servers/proxy.ts (DP-129): one server of one org, through row-level security, and the executor of
// its SshSession. A request reads and writes in its own transaction; the Workflow's proxy steps each run their
// statements as their own transactions (perStatement), as the installation does.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { apiRows, type ApiRow, type ApiTable } from "@saas/db/deploy";
import { sqlServerSsh } from "./connection-sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import type { ServerSsh } from "./connection.js";
import { serviceNetworks, type NetworkSources, type ProxyAction, type ProxyDeps, type ProxyServer, type ProxyStore } from "./proxy.js";
import { applicationMaintenance, serviceMaintenance, type MaintenanceResource, type ProxyFilesDeps, type TraefikVersionStore } from "./proxy-files.js";

const STANDALONE_DOCKER = "App\\Models\\StandaloneDocker";
const SWARM_DOCKER = "App\\Models\\SwarmDocker";
/** Server::PLACEHOLDER_IPS */
const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];
const rowValue = (row: ApiRow, column: string): unknown => row.find(([k]) => k === column)?.[1];
const NOW = "date_trunc('second', timezone('UTC', now()))";

/** One proxy Workflow instance's parameters (servers/install-workflow.ts). */
export interface ServerProxyParams {
  kind: "proxy";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  action: ProxyAction;
}

const proxyObject = (raw: unknown): Record<string, unknown> => {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      v = null;
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};
};

/** The proxy's store over one org's rows. */
export function sqlProxyStore(tx: SqlExecutor, serverId: string | number): ProxyStore {
  const rows = (table: ApiTable, where: string, params: unknown[]) => apiRows(tx, table, where, params, "id");
  return {
    load: async (): Promise<ProxyServer | null> => {
      const server = (await rows("servers", "t.deleted_at IS NULL AND t.id = $1", [serverId]))[0];
      if (!server) return null;
      const settings = (await rows("server_settings", "t.server_id = $1", [serverId]))[0];
      if (!settings) return null;
      const s = (k: string) => rowValue(settings, k);
      const swarm = s("is_swarm_manager") === true || s("is_swarm_worker") === true;
      const role = s("server_role");
      // collectDockerNetworksByServer(): a swarm's SwarmDocker networks (DP-183), else the standalone ones.
      const destinations = await rows(swarm ? "swarm_dockers" : "standalone_dockers", "t.server_id = $1", [serverId]);
      return {
        id: rowValue(server, "id") as string | number,
        uuid: String(rowValue(server, "uuid")),
        user: String(rowValue(server, "user") ?? "root"),
        proxy: proxyObject(rowValue(server, "proxy")),
        // Server::isFunctional()
        functional: Boolean(s("is_reachable")) && Boolean(s("is_usable")) && s("force_disabled") === false && !PLACEHOLDER_IPS.includes(String(rowValue(server, "ip") ?? "")),
        swarm,
        swarmManager: s("is_swarm_manager") === true,
        buildServer: role === "build" || (role !== "deployment" && role !== "both" && s("is_build_server") === true),
        cloudflareTunnel: s("is_cloudflare_tunnel") === true,
        trafficAnalytics: s("is_traffic_analytics_enabled") === true,
        dockerVersion: (s("docker_version") as string | null) ?? null,
        destinationNetworks: destinations.map((d) => String(rowValue(d, "network"))),
        proxyErrorPage: (rowValue(server, "proxy_error_page") as string | null) ?? null,
        traefikCertificateResolver: (s("traefik_certificate_resolver") as string | null) ?? null,
      };
    },
    saveProxy: async (proxy) => {
      await tx.execute(`UPDATE deploy.servers SET proxy = $2::json, updated_at = ${NOW} WHERE id = $1`, [serverId, JSON.stringify(proxy)]);
    },
    networkSources: async (): Promise<NetworkSources> => {
      // The status accessors of the API (loaded on use: those modules load the API's whole graph).
      const { applicationStatus } = await import("../api-v1/applications.js");
      const { serviceStatusOf } = await import("../api-v1/services.js");
      const apiRowsOf = (await import("../api-v1/context.js")).rowsOf(tx);
      const ids = (await rows("standalone_dockers", "t.server_id = $1", [serverId])).map((d) => rowValue(d, "id"));
      const primary = ids.length ? await rows("applications", "t.deleted_at IS NULL AND t.destination_type = $1 AND t.destination_id = ANY($2)", [STANDALONE_DOCKER, ids]) : [];
      const pivots = await rows("additional_destinations", "t.server_id = $1", [serverId]);
      const extraIds = pivots.map((p) => rowValue(p, "application_id"));
      const additional = extraIds.length ? await rows("applications", "t.deleted_at IS NULL AND t.id = ANY($1)", [extraIds]) : [];
      const compose = [...primary, ...additional].filter((a) => rowValue(a, "build_pack") === "dockercompose");
      const composeApplications: NetworkSources["composeApplications"] = [];
      for (const app of compose) composeApplications.push({ uuid: String(rowValue(app, "uuid")), running: (await applicationStatus(apiRowsOf, app)).startsWith("running") });
      // previews(): the previews of the server's destinations' applications.
      const primaryCompose = primary.filter((a) => rowValue(a, "build_pack") === "dockercompose");
      const previewRows = primaryCompose.length ? await rows("application_previews", "t.application_id = ANY($1)", [primaryCompose.map((a) => rowValue(a, "id"))]) : [];
      const composePreviews = previewRows.map((p) => {
        const app = primaryCompose.find((a) => rowValue(a, "id") === rowValue(p, "application_id"));
        return { network: `${String(rowValue(app!, "uuid"))}-${String(rowValue(p, "pull_request_id"))}`, running: String(rowValue(p, "status") ?? "").startsWith("running") };
      });
      const services: NetworkSources["services"] = [];
      for (const service of await rows("services", "t.deleted_at IS NULL AND t.server_id = $1", [serverId])) {
        const networks = serviceNetworks(String(rowValue(service, "uuid")), (rowValue(service, "docker_compose_raw") as string | null) ?? null);
        services.push({ networks, running: (await serviceStatusOf(apiRowsOf, rowValue(service, "id"))).includes("running") });
      }
      return { services, composeApplications, composePreviews };
    },
  };
}

/**
 * DP-209: Server::maintenanceResources() before its proxy checks — the server's applications (its destinations', then
 * those it is an additional destination of) in maintenance mode, then its services in maintenance mode.
 */
export async function sqlMaintenanceResources(tx: SqlExecutor, serverId: string | number): Promise<MaintenanceResource[]> {
  const rows = (table: ApiTable, where: string, params: unknown[]) => apiRows(tx, table, where, params, "id");
  const standalone = (await rows("standalone_dockers", "t.server_id = $1", [serverId])).map((d) => rowValue(d, "id"));
  const swarm = (await rows("swarm_dockers", "t.server_id = $1", [serverId])).map((d) => rowValue(d, "id"));
  const primary = await rows(
    "applications",
    "t.deleted_at IS NULL AND ((t.destination_type = $1 AND t.destination_id = ANY($2)) OR (t.destination_type = $3 AND t.destination_id = ANY($4)))",
    [STANDALONE_DOCKER, standalone, SWARM_DOCKER, swarm],
  );
  const extraIds = (await rows("additional_destinations", "t.server_id = $1", [serverId])).map((p) => rowValue(p, "application_id"));
  const additional = extraIds.length ? await rows("applications", "t.deleted_at IS NULL AND t.id = ANY($1)", [extraIds]) : [];
  const out: MaintenanceResource[] = [];
  for (const app of [...primary, ...additional]) {
    if (rowValue(app, "is_maintenance_enabled") !== true) continue;
    const settings = (await rows("application_settings", "t.application_id = $1", [rowValue(app, "id")]))[0] ?? [];
    const v = (k: string) => (rowValue(app, k) as string | null | undefined) ?? null;
    out.push(
      applicationMaintenance({
        uuid: String(rowValue(app, "uuid")),
        build_pack: v("build_pack"),
        fqdn: v("fqdn"),
        docker_compose_domains: v("docker_compose_domains"),
        custom_labels: v("custom_labels"),
        maintenance_page: v("maintenance_page"),
        // data_get($this, 'settings.is_force_https_enabled', false)
        is_force_https_enabled: rowValue(settings, "is_force_https_enabled") === true,
        is_container_label_readonly_enabled: (rowValue(settings, "is_container_label_readonly_enabled") as boolean | undefined) ?? null,
      }),
    );
  }
  for (const service of await rows("services", "t.deleted_at IS NULL AND t.server_id = $1 AND t.is_maintenance_enabled", [serverId])) {
    const parts = await rows("service_applications", "t.deleted_at IS NULL AND t.service_id = $1", [rowValue(service, "id")]);
    out.push(
      serviceMaintenance(
        { uuid: String(rowValue(service, "uuid")), maintenance_page: (rowValue(service, "maintenance_page") as string | null) ?? null },
        parts.map((p) => ({ fqdn: (rowValue(p, "fqdn") as string | null) ?? null, is_force_https_enabled: rowValue(p, "is_force_https_enabled") === true })),
      ),
    );
  }
  return out;
}

/** DP-209: the server's detected_traefik_version and traefik_outdated_info. */
export function sqlTraefikVersionStore(tx: SqlExecutor, serverId: string | number): TraefikVersionStore {
  return {
    load: async () => {
      const server = (await apiRows(tx, "servers", "t.deleted_at IS NULL AND t.id = $1", [serverId]))[0];
      if (!server) return null;
      const raw = rowValue(server, "traefik_outdated_info");
      return {
        uuid: String(rowValue(server, "uuid")),
        name: String(rowValue(server, "name") ?? ""),
        detected: (rowValue(server, "detected_traefik_version") as string | null) ?? null,
        outdated: raw === null || raw === undefined ? null : proxyObject(raw),
      };
    },
    save: async (changes) => {
      const sets: string[] = [];
      const params: unknown[] = [serverId];
      if ("detected_traefik_version" in changes) {
        params.push(changes.detected_traefik_version ?? null);
        sets.push("detected_traefik_version = $" + params.length);
      }
      if ("traefik_outdated_info" in changes) {
        params.push(changes.traefik_outdated_info ? JSON.stringify(changes.traefik_outdated_info) : null);
        sets.push("traefik_outdated_info = $" + params.length + "::json");
      }
      if (sets.length) await tx.execute(`UPDATE deploy.servers SET ${sets.join(", ")}, updated_at = ${NOW} WHERE id = $1`, params);
    },
  };
}

/** DP-209: ProxyDeps with the server's maintenance resources. */
export function proxyFilesDepsOf(deps: ProxyDeps, tx: SqlExecutor, serverId: string | number): ProxyFilesDeps {
  return { ...deps, maintenanceResources: () => sqlMaintenanceResources(tx, serverId) };
}

/** The proxy's steps on a server of the org's transaction, reached through its SshSession; null when it is not the org's. */
export function sqlProxyDeps(tx: SqlExecutor, orgId: string, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">, serverId: string | number): Promise<ProxyDeps | null> {
  const namespace = env.SSH_SESSION;
  if (!namespace) return Promise.resolve(null);
  return proxyDepsOf(sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, (uuid) => sessionFetch(namespace, uuid))(serverId), tx, serverId);
}

/** ProxyDeps from a server's ServerSsh. */
export async function proxyDepsOf(ssh: Promise<ServerSsh | null> | ServerSsh | null, tx: SqlExecutor, serverId: string | number): Promise<ProxyDeps | null> {
  const resolved = await ssh;
  return resolved ? { ssh: resolved, store: sqlProxyStore(tx, serverId) } : null;
}
