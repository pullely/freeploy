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
import type { MonitoredResourceRow } from "@saas/db/deploy";
import { PROXY_CONFIG_VERSION, PROXY_CONFIG_VERSION_LABEL, databaseProxyContainer } from "../databases/proxy-plan.js";

/** What the check read of one container (or Swarm service): its name without the leading slash, and its labels. */
export interface ProxyCheckContainer {
  name: string;
  labels: Record<string, unknown>;
  swarm?: boolean;
}

/** One proxy action: StartDatabaseProxy (`refresh`: over an outdated configuration, to be claimed first) or StopDatabaseProxy. */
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
  action: { job: "proxy-start" | "proxy-stop"; uuid: string; refresh: boolean },
  now: Date = new Date(),
): Promise<boolean> {
  if (!workflow) return false;
  const params = { orgId, resource: "database", job: action.job, uuid: action.uuid, dockerCleanup: false };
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

/**
 * GetContainersStatus's TCP proxy part, for the standalone databases (`kind: "database"`, with `is_public`) of the server:
 * one action per container of a database, in the order of the containers. `swarm`: $this->server->isSwarm().
 */
export function databaseProxyActions(containers: readonly ProxyCheckContainer[], resources: readonly MonitoredResourceRow[], swarm: boolean): DatabaseProxyAction[] {
  const databases = resources.filter((r) => r.kind === "database");
  const actions: DatabaseProxyAction[] = [];
  for (const container of containers) {
    const labels = container.labels;
    if (truthy(labels["com.docker.compose.oneoff"])) continue;
    if (filled(labels["coolify.applicationUuid"]) || filled(labels["coolify.applicationId"])) continue;
    // A service's database proxy is StartDatabaseProxy of a ServiceDatabase, which Freeploy does not start yet.
    if (String(labels["coolify.type"] ?? "") === "service") continue;
    const uuid = labels["com.docker.compose.service"] ?? labels["coolify.databaseUuid"];
    const database = filled(uuid) ? databases.find((d) => d.uuid === String(uuid)) : undefined;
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
