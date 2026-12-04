// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Analytics.php (teamResources, mount's servers),
// app/Services/TrafficResource.php and app/Actions/Server/ConfigureTrafficAnalytics.php
// (regenerateReadonlyApplicationLabels) (Apache-2.0), modified.
//
// DP-323: what the traffic analytics views read of one org (its transaction confines every query to the org, and to
// a limited member's access grants): the servers with their traffic settings, and the applications and services whose
// Sentinel keys the views name.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { DESTINATION_MORPH_CLASS } from "@saas/db/deploy";
import { isFunctional } from "./service.js";
import { ipModeOf, type TrafficIpMode, type TrafficResourceModel } from "./traffic.js";

/** A server as the analytics views read it. */
export interface TrafficServer {
  id: string | number;
  uuid: string;
  name: string;
  /** Server::isTrafficAnalyticsEnabled() */
  enabled: boolean;
  ipMode: TrafficIpMode;
  swarm: boolean;
  buildServer: boolean;
  /** Server::isFunctional() */
  functional: boolean;
  /** Server::proxyType() */
  proxyType: string | null;
}

const proxyTypeOf = (raw: unknown): string | null => {
  let v = raw;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v) as unknown;
    } catch {
      v = null;
    }
  }
  const type = v && typeof v === "object" ? (v as Record<string, unknown>).type : null;
  return typeof type === "string" && type !== "" ? type.toUpperCase() : null;
};

/** Server::ownedByCurrentTeamCached(): the org's servers, with what the views read of their settings. */
export async function listTrafficServers(tx: SqlExecutor): Promise<TrafficServer[]> {
  const r = await tx.execute(
    `SELECT s.id, s.uuid, s.name, s.ip, s.proxy, ss.is_reachable, ss.is_usable, ss.force_disabled, ss.is_swarm_manager,
            ss.is_swarm_worker, ss.server_role, ss.is_build_server, ss.is_traffic_analytics_enabled, ss.traffic_ip_mode
       FROM deploy.servers s
       JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.deleted_at IS NULL
      ORDER BY s.id`,
  );
  return r.rows.map((s) => {
    const role = s.server_role;
    return {
      id: s.id as string | number,
      uuid: String(s.uuid),
      name: String(s.name ?? ""),
      enabled: s.is_traffic_analytics_enabled === true,
      ipMode: ipModeOf(s.traffic_ip_mode),
      swarm: s.is_swarm_manager === true || s.is_swarm_worker === true,
      buildServer: role === "build" || (role !== "deployment" && role !== "both" && s.is_build_server === true),
      functional: isFunctional({ is_reachable: s.is_reachable as boolean | null, is_usable: s.is_usable as boolean | null, force_disabled: s.force_disabled as boolean | null, ip: String(s.ip ?? "") }),
      proxyType: proxyTypeOf(s.proxy),
    };
  });
}

const STANDALONE = DESTINATION_MORPH_CLASS.standalone;
const SWARM = DESTINATION_MORPH_CLASS.swarm;
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/**
 * Analytics::teamResources(): every application (with its previews) and service (with its applications) of the org,
 * with its project, environment and server.
 */
export async function listTrafficResources(tx: SqlExecutor): Promise<TrafficResourceModel[]> {
  const apps = await tx.execute(
    `SELECT a.id, a.uuid, a.name, a.fqdn, a.docker_compose_domains, e.uuid AS environment_uuid, p.uuid AS project_uuid,
            p.name AS project_name, s.uuid AS server_uuid
       FROM deploy.applications a
       LEFT JOIN deploy.environments e ON e.id = a.environment_id
       LEFT JOIN deploy.projects p ON p.id = e.project_id
       LEFT JOIN deploy.standalone_dockers sd ON sd.id = a.destination_id AND a.destination_type = $1
       LEFT JOIN deploy.swarm_dockers wd ON wd.id = a.destination_id AND a.destination_type = $2
       LEFT JOIN deploy.servers s ON s.id = COALESCE(sd.server_id, wd.server_id) AND s.deleted_at IS NULL
      WHERE a.deleted_at IS NULL
      ORDER BY a.id`,
    [STANDALONE, SWARM],
  );
  const appIds = apps.rows.map((a) => a.id);
  const previews = appIds.length
    ? (await tx.execute("SELECT application_id, pull_request_id, fqdn, docker_compose_domains FROM deploy.application_previews WHERE application_id = ANY($1) AND deleted_at IS NULL ORDER BY id", [appIds])).rows
    : [];
  const services = await tx.execute(
    `SELECT v.id, v.uuid, v.name, e.uuid AS environment_uuid, p.uuid AS project_uuid, p.name AS project_name, s.uuid AS server_uuid
       FROM deploy.services v
       LEFT JOIN deploy.environments e ON e.id = v.environment_id
       LEFT JOIN deploy.projects p ON p.id = e.project_id
       LEFT JOIN deploy.servers s ON s.id = v.server_id AND s.deleted_at IS NULL
      WHERE v.deleted_at IS NULL
      ORDER BY v.id`,
  );
  const serviceIds = services.rows.map((v) => v.id);
  const serviceApps = serviceIds.length
    ? (await tx.execute("SELECT service_id, name, fqdn FROM deploy.service_applications WHERE service_id = ANY($1) AND deleted_at IS NULL ORDER BY id", [serviceIds])).rows
    : [];
  const base = (row: Record<string, unknown>) => ({
    uuid: String(row.uuid),
    name: String(row.name ?? ""),
    serverUuid: text(row.server_uuid),
    projectUuid: text(row.project_uuid),
    projectName: text(row.project_name),
    environmentUuid: text(row.environment_uuid),
  });
  return [
    ...apps.rows.map(
      (a): TrafficResourceModel => ({
        kind: "application",
        ...base(a),
        fqdn: text(a.fqdn),
        dockerComposeDomains: text(a.docker_compose_domains),
        previews: previews.filter((p) => String(p.application_id) === String(a.id)).map((p) => ({ pullRequestId: Number(p.pull_request_id), fqdn: text(p.fqdn), dockerComposeDomains: text(p.docker_compose_domains) })),
        serviceApplications: [],
      }),
    ),
    ...services.rows.map(
      (v): TrafficResourceModel => ({
        kind: "service",
        ...base(v),
        fqdn: null,
        dockerComposeDomains: null,
        previews: [],
        serviceApplications: serviceApps.filter((x) => String(x.service_id) === String(v.id)).map((x) => ({ name: String(x.name ?? ""), fqdn: text(x.fqdn) })),
      }),
    ),
  ];
}

/**
 * ConfigureTrafficAnalytics::regenerateReadonlyApplicationLabels(): the applications on the server's destinations
 * whose labels Freeploy manages (read-only labels).
 */
export async function readonlyLabelApplicationsOn(tx: SqlExecutor, serverId: string | number): Promise<string[]> {
  const r = await tx.execute(
    `SELECT a.uuid
       FROM deploy.applications a
       JOIN deploy.application_settings st ON st.application_id = a.id
       JOIN deploy.standalone_dockers sd ON sd.id = a.destination_id AND a.destination_type = $1
      WHERE a.deleted_at IS NULL AND sd.server_id = $2 AND st.is_container_label_readonly_enabled IS TRUE
      ORDER BY a.id`,
    [STANDALONE, serverId],
  );
  return r.rows.map((a) => String(a.uuid));
}
