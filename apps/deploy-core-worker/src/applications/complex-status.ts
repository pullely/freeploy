// Derived from coollabsio/coolify@91b7e3e:app/Actions/Shared/ComplexStatusCheck.php (handle, aggregateContainerStatuses),
// app/Traits/CalculatesExcludedStatus.php (calculateExcludedStatus), app/Services/ContainerStatusAggregator.php
// (aggregateFromContainers) and bootstrap/helpers/docker.php (containerIdsByOwnerScript) (Apache-2.0), modified.
//
// DP-207: the status of an application on several servers. GetContainersStatus leaves such an application out and runs
// ComplexStatusCheck for it instead: on each of its servers — its additional servers, then its own — the application's
// containers that are no preview's are inspected, and their status is the application's (its own server) or the
// additional destination's (pivot.status, another server); a server that is not functional, or has none of its
// containers, reads exited. Each server is read with its own instant_remote_process(), which answers nothing on an
// error.
import { containerIdsByOwnerScript } from "../helpers/docker.js";
import { escapeshellarg } from "../deployments/php.js";
import { aggregateFromStrings, containerStatus, excludedComposeServices } from "../deployments/containers-status.js";
import { serverIsFunctional, type InstantRemote, type StopServer } from "./stop.js";

/** One of the application's servers as ComplexStatusCheck goes through them. */
export interface StatusServer extends StopServer {
  /** The application's own server ($is_main_server). */
  main: boolean;
  /** instant_remote_process(…, $server, false) over that server. */
  remote: InstantRemote;
}

/** What ComplexStatusCheck changes: the application's status, or its status on an additional server. */
export type ComplexStatusChange = { main: true; status: string } | { main: false; serverId: string | number; status: string };

/** The script ComplexStatusCheck runs on a server: the application's running and stopped containers of no preview, inspected. */
export function complexStatusScript(applicationUuid: string): string {
  const script = `${containerIdsByOwnerScript("application", applicationUuid, ["label=coolify.pullRequestId=0"], false)}; [ -z "$container_ids" ] || docker container inspect $container_ids --format '{{json .}}'`;
  return `sh -c ${escapeshellarg(script)}`;
}

type Inspected = { State?: { Status?: unknown; Health?: { Status?: unknown } | null } | null; Config?: { Labels?: Record<string, unknown> | null } | null };

/** format_docker_command_output_to_json(): one JSON document a line; nothing at all when a line is not JSON. */
function inspected(output: string | null): Inspected[] {
  const containers: Inspected[] = [];
  for (const line of (output ?? "").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      containers.push(parsed !== null && typeof parsed === "object" ? (parsed as Inspected) : {});
    } catch {
      return [];
    }
  }
  return containers;
}

/** appendExcludedSuffix() */
function excludedSuffix(status: string): string {
  if (status.startsWith("degraded")) return "degraded:excluded";
  if (status.startsWith("paused")) return "paused:excluded";
  if (status.startsWith("starting")) return "starting:excluded";
  if (status.startsWith("exited")) return "exited";
  return `${status}:excluded`;
}

/** aggregateFromContainers(): each container's State, as the aggregator's flags read it. */
const aggregate = (containers: Inspected[]): string => aggregateFromStrings(containers.map((c) => containerStatus({ Status: c.State?.Status ?? "exited", Health: c.State?.Health ?? null })));

/**
 * aggregateContainerStatuses(): the containers of the Compose services excluded from the health check left out; when
 * every one is excluded, theirs with the ":excluded" suffix. Null: the server answered no container of the application.
 */
export function complexStatusFrom(output: string | null, dockerComposeRaw: string | null | undefined): string | null {
  const containers = inspected(output);
  if (containers.length === 0) return null;
  const excluded = excludedComposeServices(dockerComposeRaw);
  const service = (c: Inspected): unknown => c.Config?.Labels?.["com.docker.compose.service"];
  const isExcluded = (c: Inspected): boolean => {
    const name = service(c);
    return Boolean(name) && excluded.has(String(name));
  };
  const relevant = containers.filter((c) => !isExcluded(c));
  if (relevant.length === 0) return excludedSuffix(aggregate(containers.filter(isExcluded)));
  return aggregate(relevant);
}

/**
 * ComplexStatusCheck::handle(): the status of the application on each of its servers, in Coolify's order (the additional
 * servers, then its own). Answers the changes; the caller writes those that differ from the rows.
 */
export async function complexStatusCheck(applicationUuid: string, dockerComposeRaw: string | null | undefined, servers: readonly StatusServer[]): Promise<ComplexStatusChange[]> {
  const changes: ComplexStatusChange[] = [];
  const set = (server: StatusServer, status: string) => changes.push(server.main ? { main: true, status } : { main: false, serverId: server.server_id!, status });
  for (const server of servers) {
    if (!serverIsFunctional(server)) {
      set(server, "exited");
      continue;
    }
    let output: string | null = null;
    try {
      output = await server.remote([complexStatusScript(applicationUuid)], false);
    } catch {
      output = null;
    }
    set(server, complexStatusFrom(output, dockerComposeRaw) ?? "exited");
  }
  return changes;
}
