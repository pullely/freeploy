// Derived from coollabsio/coolify@91b7e3e:app/Services/ContainerStatusAggregator.php (containerStatus,
// aggregateFromStrings, aggregateForCompose, resolveStatus), app/Traits/CalculatesExcludedStatus.php
// (calculateExcludedStatusFromStrings, appendExcludedSuffix, getExcludedContainersFromDockerCompose),
// bootstrap/helpers/docker.php (containerOwnerUuid, resolveContainerOwner, isContainerOfType) and
// app/Actions/Docker/GetContainersStatus.php (an application's status from its containers) (Apache-2.0), modified.
//
// The status a deployment leaves on its application (DP-131). Coolify's deployment dispatches GetContainersStatus,
// which reads every container of the server and sets each resource's status from its containers. Freeploy has no such
// job yet: after a deployment the Workflow reads the containers of the deployed application only (not a preview's) and
// sets its status as the aggregator does — "running:healthy", "running:unknown", "exited", … — so the application shows
// what runs. DP-142: the server's other resources, and the status kept up to date afterwards, are the scheduled status
// check's (servers/status-check.ts).
//
// DP-137: the containers are found as GetContainersStatus finds them (containersOwnedBy(): the uuid label, or the
// Compose project or name of a container from before it) and aggregated as it aggregates an application's — by Compose
// service, the services excluded from the health check left out (aggregateForCompose()) — so a Docker Compose
// application gets the status of all its services. applicationStatusChanges() is what the deployment and the Heading's
// status check now use; applicationContainerStatesScript() and applicationStatusFrom() stay for what read them before.
import { PhpArray, phpTruthy } from "../compose/php.js";
import { dataGet } from "../compose/support.js";
import { parseDockerComposeYaml } from "../compose/yaml.js";
import { containerIdsByOwnerScript } from "../helpers/docker.js";
import { escapeshellarg } from "./php.js";

/** ContainerStatusAggregator::containerStatus() of a container's State. */
export function containerStatus(state: { Status?: unknown; Health?: { Status?: unknown } | null }): string {
  const status = String(state.Status ?? "");
  if (status === "exited") return status;
  return `${status}:${state.Health?.Status === undefined || state.Health?.Status === null ? "unknown" : String(state.Health.Status)}`;
}

/** ContainerStatusAggregator::aggregateFromStrings() (preserveRestarting false). */
export function aggregateFromStrings(statuses: readonly string[], preserveRestarting = false): string {
  if (statuses.length === 0) return "exited";
  let running = false;
  let restarting = false;
  let unhealthy = false;
  let unknown = false;
  let healthStarting = false;
  let exited = false;
  let starting = false;
  let paused = false;
  let dead = false;
  let degraded = false;
  for (const s of statuses) {
    if (s.includes("degraded")) {
      degraded = true;
      if (s.includes("unhealthy")) unhealthy = true;
    } else if (s.includes("restarting")) restarting = true;
    else if (s.includes("running")) {
      running = true;
      if (s.includes("unhealthy")) unhealthy = true;
      if (s.includes("unknown")) unknown = true;
      if (s.includes("starting")) healthStarting = true;
    } else if (s.includes("exited")) exited = true;
    else if (s.includes("created") || s.includes("starting")) starting = true;
    else if (s.includes("paused")) paused = true;
    else if (s.includes("dead") || s.includes("removing")) dead = true;
  }
  if (degraded) return "degraded:unhealthy";
  if (restarting) return preserveRestarting ? "restarting:unknown" : "degraded:unhealthy";
  if (running && exited) return "degraded:unhealthy";
  if (running && starting) return "starting:unknown";
  if (running) return unhealthy ? "running:unhealthy" : healthStarting ? "running:starting" : unknown ? "running:unknown" : "running:healthy";
  if (dead) return "degraded:unhealthy";
  if (paused) return "paused:unknown";
  if (starting) return "starting:unknown";
  return "exited";
}

/** The States of the application's containers (no preview's), one JSON line each; nothing when it has none. */
export function applicationContainerStatesScript(applicationUuid: string): string {
  const ids = `docker ps -aq --filter ${escapeshellarg(`label=coolify.applicationUuid=${applicationUuid}`)} --filter ${escapeshellarg("label=coolify.pullRequestId=0")}`;
  return `ids=$(${ids}); if [ -n "$ids" ]; then docker inspect --format '{{json .State}}' $ids; fi`;
}

/** The application's status from that script's output. */
export function applicationStatusFrom(output: string): string {
  const statuses: string[] = [];
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const state = JSON.parse(line) as unknown;
      if (state && typeof state === "object") statuses.push(containerStatus(state as Parameters<typeof containerStatus>[0]));
    } catch {
      // A line that is not a container's State is no container.
    }
  }
  return aggregateFromStrings(statuses);
}

// DP-137: GetContainersStatus for one application, as Coolify reads it — also a Docker Compose application's.

/** What a container's inspect is read for: its State and labels (the name and restart count with them). */
const CONTAINER_FORMAT = '{"Name":{{json .Name}},"State":{{json .State}},"Labels":{{json .Config.Labels}},"RestartCount":{{json .RestartCount}}}';

/** The line before the containers: how many containers the server has (GetContainersStatus's "no containers at all"). */
const SERVER_CONTAINERS = "server_containers=";

/**
 * The application's containers, found as containersOwnedBy() finds them (its uuid label; the Compose project or the
 * container name of a container from before that label), each inspected once; after the number of the server's
 * containers.
 */
export function applicationContainersScript(applicationUuid: string): string {
  return `${containerIdsByOwnerScript("application", applicationUuid)}; echo "${SERVER_CONTAINERS}$(docker ps -aq | wc -l)"; if [ -n "$container_ids" ]; then docker inspect --format ${escapeshellarg(CONTAINER_FORMAT)} $container_ids; fi`;
}

/** What GetContainersStatus reads of the application. */
export interface StatusApplication {
  uuid: string;
  status: string;
  docker_compose_raw?: string | null;
  restart_count?: number | null;
  last_restart_at?: string | Date | null;
}

/** What GetContainersStatus changes on the application. */
export interface ApplicationStatusChanges {
  status?: string;
  container_present?: boolean;
  restart_count?: number;
  last_restart_at?: null;
  last_restart_type?: null;
  restart_limit_reached?: boolean;
}

type Labels = Record<string, unknown>;

/** Laravel's filled() of a label's value. */
const filled = (value: unknown): boolean => value !== null && value !== undefined && String(value).trim() !== "";

/** containerOwnerUuid() for an application. */
function containerOwnerUuid(labels: Labels): string | null {
  if (filled(labels["coolify.applicationUuid"])) return String(labels["coolify.applicationUuid"]);
  if (!("coolify.applicationId" in labels)) return null;
  const legacy = labels["com.docker.compose.project"] ?? labels["com.docker.stack.namespace"];
  return filled(legacy) ? String(legacy) : null;
}

/** resolveContainerOwner(): whether the application with this uuid owns the container. */
export function ownsContainer(uuid: string, labels: Labels): boolean {
  if (uuid === "") return false;
  if (containerOwnerUuid(labels) === uuid) return true;
  if (filled(labels["coolify.applicationUuid"]) || !("coolify.applicationId" in labels)) return false;
  const pattern = new RegExp(`(?:^|-)${uuid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:-|$)`);
  return [labels["com.docker.compose.service"], labels["coolify.name"]].some((name) => pattern.test(String(name ?? "")));
}

/** getExcludedContainersFromDockerCompose(): the services with exclude_from_hc or `restart: no`. */
export function excludedComposeServices(dockerComposeRaw: string | null | undefined): Set<string> {
  const excluded = new Set<string>();
  if (!dockerComposeRaw) return excluded;
  try {
    const services = dataGet(parseDockerComposeYaml(dockerComposeRaw), "services", new PhpArray());
    if (!(services instanceof PhpArray)) return excluded;
    for (const [name, service] of services) {
      if (phpTruthy(dataGet(service, "exclude_from_hc", false)) || dataGet(service, "restart", "always") === "no") excluded.add(String(name));
    }
  } catch {
    // A file that cannot be read excludes nothing.
  }
  return excluded;
}

/** appendExcludedSuffix() */
function appendExcludedSuffix(status: string): string {
  if (status.startsWith("degraded")) return "degraded:excluded";
  if (status.startsWith("paused")) return "paused:excluded";
  if (status.startsWith("starting")) return "starting:excluded";
  if (status.startsWith("exited")) return "exited";
  return `${status}:excluded`;
}

/** ContainerStatusAggregator::aggregateForCompose(): the statuses by Compose service, the excluded services left out. */
export function aggregateForCompose(statuses: ReadonlyMap<string, string>, dockerComposeRaw: string | null | undefined): string {
  const excluded = excludedComposeServices(dockerComposeRaw);
  const relevant = [...statuses].filter(([name]) => !excluded.has(name)).map(([, status]) => status);
  // calculateExcludedStatusFromStrings()
  if (relevant.length === 0) return appendExcludedSuffix(aggregateFromStrings([...statuses.values()]));
  return aggregateFromStrings(relevant, true);
}

/** A timestamp column as Laravel stores it (UTC, without a zone), or as the driver hands it back. */
function utcTime(value: string | Date): number {
  if (value instanceof Date) return value.getTime();
  return new Date(/[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`).getTime();
}

/**
 * DP-143: GetContainersStatus for a preview, from applicationContainersScript()'s output: the status of its pull
 * request's containers (the last one's, as each updates the row); "exited" without one — unless the server answered no
 * container at all (null: nothing changes).
 */
export function previewStatusFrom(output: string, applicationUuid: string, pullRequestId: number): string | null {
  let serverContainers = 0;
  let status: string | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith(SERVER_CONTAINERS)) {
      serverContainers = Number.parseInt(line.slice(SERVER_CONTAINERS.length).trim(), 10) || 0;
      continue;
    }
    if (line.trim() === "") continue;
    type Inspected = { State?: Parameters<typeof containerStatus>[0] | null; Labels?: Labels | null };
    let container: Inspected | null = null;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed !== null && typeof parsed === "object") container = parsed as Inspected;
    } catch {
      // A line that is not a container's is none.
    }
    const labels = container?.Labels ?? {};
    if (!container || String(labels["coolify.pullRequestId"] ?? "") !== String(pullRequestId) || !ownsContainer(applicationUuid, labels)) continue;
    if (["1", "true", "on", "yes"].includes(String(labels["com.docker.compose.oneoff"] ?? "").toLowerCase())) continue;
    status = containerStatus(container.State ?? {});
  }
  if (status !== null) return status;
  return serverContainers === 0 ? null : "exited";
}

/**
 * GetContainersStatus for the application, from applicationContainersScript()'s output: its containers that are no
 * preview's and no one-off, their statuses by Compose service aggregated as aggregateForCompose() does, and the
 * container present; without one, exited — unless the server answered no container at all (the query may have
 * failed: null, nothing changes) or a crash loop restarted it in the last 30 seconds. The restart counts are not
 * tracked yet (RestartCountTracker, DP6).
 */
export function applicationStatusChanges(output: string, application: StatusApplication, now: Date = new Date()): ApplicationStatusChanges | null {
  let serverContainers = 0;
  let found = false;
  const statuses = new Map<string, string>();
  for (const line of output.split("\n")) {
    if (line.startsWith(SERVER_CONTAINERS)) {
      serverContainers = Number.parseInt(line.slice(SERVER_CONTAINERS.length).trim(), 10) || 0;
      continue;
    }
    if (line.trim() === "") continue;
    type Inspected = { State?: Parameters<typeof containerStatus>[0] | null; Labels?: Labels | null };
    let container: Inspected | null = null;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed !== null && typeof parsed === "object") container = parsed as Inspected;
    } catch {
      // A line that is not a container's is none.
    }
    if (!container) continue;
    const labels = container.Labels ?? {};
    // FILTER_VALIDATE_BOOLEAN of com.docker.compose.oneoff
    if (["1", "true", "on", "yes"].includes(String(labels["com.docker.compose.oneoff"] ?? "").toLowerCase())) continue;
    // isContainerOfType($labels, 'application')
    if (!filled(labels["coolify.applicationUuid"]) && !filled(labels["coolify.applicationId"])) continue;
    // A container with a pull request id is a preview's.
    const pullRequestId = String(labels["coolify.pullRequestId"] ?? "");
    if (pullRequestId !== "" && pullRequestId !== "0") continue;
    if (!ownsContainer(application.uuid, labels)) continue;
    found = true;
    const service = labels["com.docker.compose.service"];
    if (filled(service)) statuses.set(String(service), containerStatus(container.State ?? {}));
  }
  if (found) return { container_present: true, status: aggregateForCompose(statuses, application.docker_compose_raw) };
  // "Only protection: If no containers at all, Docker query might have failed."
  if (serverContainers === 0) return null;
  if (application.status.startsWith("exited")) return { container_present: false, restart_limit_reached: false };
  const recentlyRestarted = (application.restart_count ?? 0) > 0 && application.last_restart_at && utcTime(application.last_restart_at) > now.getTime() - 30_000;
  if (recentlyRestarted) return { status: "degraded:unhealthy" };
  return { status: "exited", container_present: false, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false };
}
