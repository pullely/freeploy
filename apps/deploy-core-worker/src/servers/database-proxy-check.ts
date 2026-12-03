// Derived from coollabsio/coolify@91b7e3e:app/Actions/Docker/GetContainersStatus.php (the TCP proxy of a public
// database: $foundTcpProxy, the orphaned proxy) and app/Actions/Database/StartDatabaseProxy.php (claimOutdatedRefresh,
// CONFIG_VERSION) (Apache-2.0), modified.
//
// DP-208: what the scheduled status check does for the TCP proxy of each standalone database it found a container of.
// A public database whose proxy is not among the server's containers gets StartDatabaseProxy; on a standalone server
// so does one whose proxy was made with an older configuration (its coolify.databaseProxyConfigVersion label), once in
// ten minutes (the claim); a private database whose proxy is still there gets StopDatabaseProxy. The proxy is found as
// Coolify finds it: on a Swarm server (its services, servers/status-check.ts's read) the service `coolify-proxy_<uuid>`,
// elsewhere the container `<uuid>-proxy`. Pure: the caller runs what it answers.
//
// DP-250: the same for a service's database — a container of type `service` (with a Compose service label) whose
// owner (resolveServiceContainerOwner()) is a ServiceDatabase gets its part's proxy started or stopped, as the
// proxy-start and proxy-stop jobs of its service.
import type { MonitoredResourceRow } from "@saas/db/deploy";
import { PROXY_CONFIG_VERSION, PROXY_CONFIG_VERSION_LABEL, databaseProxyContainer } from "../databases/proxy-plan.js";

/** What the check read of one container (or Swarm service): its name without the leading slash, and its labels. */
export interface ProxyCheckContainer {
  name: string;
  labels: Record<string, unknown>;
  swarm?: boolean;
}

/**
 * One proxy action: StartDatabaseProxy (`refresh`: over an outdated configuration, to be claimed first) or
 * StopDatabaseProxy. `database` is a standalone database or (DP-250) a service's database (`service_database`).
 */
export interface DatabaseProxyAction {
  database: MonitoredResourceRow;
  job: "proxy-start" | "proxy-stop";
  refresh?: boolean;
}

/** The name GetContainersStatus looks for: a Swarm service `coolify-proxy_<uuid>`, else the container `<uuid>-proxy`. */
export const tcpProxyName = (uuid: string, swarm: boolean): string => (swarm ? `coolify-proxy_${uuid}` : databaseProxyContainer(uuid));

/** StartDatabaseProxy::claimOutdatedRefresh()'s ten minutes. */
export const PROXY_REFRESH_CLAIM_SECONDS = 600;

/** The Workflow's `create()` of a resource job, with the instance id it is given. */
type JobWorkflow = { create(options: { id: string; params: unknown }): Promise<unknown> };

/**
 * DP-208: StartDatabaseProxy::run() / StopDatabaseProxy::run() as the proxy-start and proxy-stop jobs of the database
 * (deployments/resource-jobs.ts) — instances of the deployment Workflow. A refresh is claimed as Cache::add() claims it,
 * by an instance id of the database and its ten-minute window: a second refresh in that window finds the id taken, and
 * nothing is started. Answers whether a job was queued.
 */
export async function dispatchDatabaseProxyJob(
  workflow: JobWorkflow | undefined,
  orgId: string,
  action: { job: "proxy-start" | "proxy-stop"; uuid: string; refresh: boolean; service?: string | null },
  now: Date = new Date(),
): Promise<boolean> {
  if (!workflow) return false;
  // DP-250: a service's database is its service's job, the part named.
  const params = action.service
    ? { orgId, resource: "service", job: action.job, uuid: action.service, part: action.uuid, pullLatestImages: false, dockerCleanup: false }
    : { orgId, resource: "database", job: action.job, uuid: action.uuid, dockerCleanup: false };
  const window = Math.floor(now.getTime() / 1000 / PROXY_REFRESH_CLAIM_SECONDS);
  const id = action.refresh ? `database-proxy-refresh-${action.uuid}-${window}` : `database-${action.job}-${action.uuid}-${now.getTime().toString(36)}`;
  try {
    await workflow.create({ id, params });
  } catch (e) {
    // The window's refresh was claimed already.
    if (action.refresh) return false;
    throw e;
  }
  return true;
}

const filled = (value: unknown): boolean => value !== null && value !== undefined && String(value).trim() !== "";
const truthy = (value: unknown): boolean => ["1", "true", "on", "yes"].includes(String(value ?? "").toLowerCase());

/** isContainerOfType() */
const isContainerOfType = (labels: Record<string, unknown>, type: "application" | "service"): boolean => filled(labels[`coolify.${type}Uuid`]) || filled(labels[`coolify.${type}Id`]);

/** containerOwnerUuid() */
function containerOwnerUuid(labels: Record<string, unknown>, type: "application" | "service"): string | null {
  if (filled(labels[`coolify.${type}Uuid`])) return String(labels[`coolify.${type}Uuid`]);
  if (!(`coolify.${type}Id` in labels)) return null;
  const legacy = labels["com.docker.compose.project"] ?? labels["com.docker.stack.namespace"];
  return filled(legacy) ? String(legacy) : null;
}

/**
 * resolveServiceContainerOwner(): the service part (a `service_application` or `service_database` row) a container
 * of a service belongs to — by coolify.service.subUuid, else by its Compose service name, else by the legacy subId.
 */
export function serviceContainerPart(labels: Record<string, unknown>, parts: readonly MonitoredResourceRow[]): MonitoredResourceRow | undefined {
  if (!isContainerOfType(labels, "service")) return undefined;
  const serviceUuid = containerOwnerUuid(labels, "service");
  if (!serviceUuid) return undefined;
  const kind = String(labels["coolify.service.subType"] ?? "") === "database" ? "service_database" : "service_application";
  const ofKind = parts.filter((p) => p.service_uuid === serviceUuid && p.kind === kind);
  const subUuid = labels["coolify.service.subUuid"];
  if (filled(subUuid)) return ofKind.find((p) => p.uuid === String(subUuid));
  const legacySubId = labels["coolify.service.subId"];
  return ofKind.find((p) => p.name === String(labels["com.docker.compose.service"] ?? "")) ?? (/^\d+$/.test(String(legacySubId ?? "")) ? ofKind.find((p) => p.id === String(legacySubId)) : undefined);
}

/**
 * GetContainersStatus's TCP proxy part, for the standalone databases (`kind: "database"`, with `is_public`) and (DP-250) the service databases of the server:
 * one action per container of a database, in the order of the containers. `swarm`: $this->server->isSwarm().
 */
export function databaseProxyActions(containers: readonly ProxyCheckContainer[], resources: readonly MonitoredResourceRow[], swarm: boolean): DatabaseProxyAction[] {
  const databases = resources.filter((r) => r.kind === "database");
  const parts = resources.filter((r) => r.kind === "service_application" || r.kind === "service_database");
  const actions: DatabaseProxyAction[] = [];
  for (const container of containers) {
    const labels = container.labels;
    if (truthy(labels["com.docker.compose.oneoff"])) continue;
    if (filled(labels["coolify.applicationUuid"]) || filled(labels["coolify.applicationId"])) continue;
    let database: MonitoredResourceRow | undefined;
    if (String(labels["coolify.type"] ?? "") === "service") {
      // DP-250: `if ($uuid)` and then `$serviceSubResource instanceof ServiceDatabase`.
      if (!filled(labels["com.docker.compose.service"])) continue;
      const part = serviceContainerPart(labels, parts);
      if (part?.kind !== "service_database") continue;
      database = part;
    } else {
      const uuid = labels["com.docker.compose.service"] ?? labels["coolify.databaseUuid"];
      database = filled(uuid) ? databases.find((d) => d.uuid === String(uuid)) : undefined;
    }
    if (!database) continue;
    const proxy = containers.find((c) => c.name === tcpProxyName(database.uuid, swarm));
    if (database.is_public) {
      if (!proxy) actions.push({ database, job: "proxy-start" });
      // claimOutdatedRefresh(): only on a standalone server, where the container carries the configuration version.
      else if (!swarm && String(proxy.labels[PROXY_CONFIG_VERSION_LABEL] ?? "") !== PROXY_CONFIG_VERSION) actions.push({ database, job: "proxy-start", refresh: true });
    } else if (proxy) {
      actions.push({ database, job: "proxy-stop" });
    }
  }
  return actions;
}
