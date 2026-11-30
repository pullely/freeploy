// Derived from coollabsio/coolify@91b7e3e:app/Services/ContainerStatusAggregator.php (containerStatus,
// aggregateFromStrings, resolveStatus) and app/Actions/Docker/GetContainersStatus.php (an application's status from its
// containers) (Apache-2.0), modified.
//
// The status a deployment leaves on its application (DP-131). Coolify's deployment dispatches GetContainersStatus,
// which reads every container of the server and sets each resource's status from its containers. Freeploy has no such
// job yet: after a deployment the Workflow reads the containers of the deployed application only (not a preview's) and
// sets its status as the aggregator does — "running:healthy", "running:unknown", "exited", … — so the application shows
// what runs. The server's other resources, and the status kept up to date afterwards, wait for the status job (DP6).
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
