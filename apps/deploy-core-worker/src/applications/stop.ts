// Derived from coollabsio/coolify@91b7e3e:app/Actions/Application/StopApplication.php, app/Jobs/DeleteResourceJob.php
// (handle for an application, cancelActiveDeployments), app/Models/Application.php (deleteConfigurations, deleteVolumes,
// deleteConnectedNetworks, workdir), app/Models/ApplicationSetting.php (stopGracePeriodSeconds), app/Models/Server.php
// (isFunctional, isSwarm) and bootstrap/helpers/docker.php (getCurrentApplicationContainerStatus, containersOwnedBy,
// format_docker_command_output_to_json) (Apache-2.0), modified.
//
// Stopping an application, and deleting one that has something on its server (DP-134). Both run on the server, over
// the SSH executor, as Coolify's queued action and job do: the requests that ask for them answer at once ("Application
// stopping request queued.") and the deployment Workflow runs them (deployments/workflow.ts, an "application job").
//
// What is written against here is instant_remote_process() (`remote`): the commands, in Coolify's order, each batch
// its own SSH process. The rows they read and write are in deployments/application-jobs.ts.
//
// DP-146: CleanupDocker after a stop is started by the application job (deployments/application-jobs.ts). DP-147: the
// restart limit's stop keeps the counters and the containers (resetRestartCount, removeContainers: false).
//
// DP-202: NotifyResourceStoppedJob::expectStop() is the application job's (deployments/application-jobs.ts).
// DP-207: the additional servers are stopped after the application's own (additionalServers), and StopApplicationOneServer.
// Not here yet: the ApplicationStopFailed and ServiceStatusChanged
// broadcasts (no broadcast receiver: the console polls), the helper container cleanup of a cancelled deployment
// (CleanupCancelledDeployment: the deployment's own Workflow stops at its next cancellation check), the deletion of
// backup files (delete_backups) and the maintenance page.
import { dockerPsByOwnerCommands, dockerRemoveCommand, dockerStopCommand } from "../helpers/docker.js";
import { escapeshellarg } from "../deployments/php.js";
import { stopGracePeriodSeconds } from "../deployments/compose.js";
import { APPLICATION_CONFIGURATION_DIR } from "./storage-paths.js";
import { isFunctional } from "../servers/service.js";

/** instant_remote_process($commands, $server, $throwError): the trimmed output, or it throws Coolify's error. */
export type InstantRemote = (commands: string[], throwError?: boolean) => Promise<string | null>;

/** What StopApplication reads of a server the application runs on (DP-207: its own, or an additional one). */
export interface StopServer {
  server_id?: string | number | null;
  server_name: string | null;
  server_ip: string | null;
  server_is_reachable: boolean | null;
  server_is_usable: boolean | null;
  server_force_disabled: boolean | null;
  server_is_swarm_manager: boolean | null;
  server_is_swarm_worker: boolean | null;
  server_docker_version: string | null;
}

/** What StopApplication reads of an application, its settings and its server. */
export interface StopTarget extends StopServer {
  uuid: string;
  build_pack: string;
  stop_grace_period: number | null;
  server_name: string | null;
  server_ip: string | null;
  server_is_reachable: boolean | null;
  server_is_usable: boolean | null;
  server_force_disabled: boolean | null;
  server_is_swarm_manager: boolean | null;
  server_is_swarm_worker: boolean | null;
  server_docker_version: string | null;
}

export interface StopOptions {
  /** Also the containers of the application's previews (DeleteResourceJob). */
  previewDeployments?: boolean;
  /** CleanupDocker::dispatchAfterStop(): kept as asked; no cleanup job exists yet. */
  dockerCleanup?: boolean;
  removeContainers?: boolean;
  /** DP-147: $resetRestartCount — false for the stop of the restart limit, which keeps the counters. */
  resetRestartCount?: boolean;
  /** DP-207: $application->additional_servers, each with instant_remote_process() over it: stopped after the application's own. */
  additionalServers?: ReadonlyArray<{ remote: InstantRemote; server: StopServer }>;
  /** DP-207: CleanupDocker::dispatchAfterStop($server) of each server whose containers were stopped (with dockerCleanup). */
  afterStop?: (server: StopServer) => Promise<void> | void;
}

/** The application's update after a stop that had no error. */
export interface StoppedState {
  status: "exited";
  container_present: boolean;
  restart_count?: 0;
  last_restart_at?: null;
  last_restart_type?: null;
  restart_limit_reached?: false;
}

export type StopOutcome = { error: string; state: null } | { error: null; state: StoppedState };

type Container = Record<string, unknown>;

/** format_docker_command_output_to_json(): one JSON document a line; nothing at all when a line is not JSON. */
function parseContainers(output: string | null): Container[] {
  const containers: Container[] = [];
  for (const line of (output ?? "").split("\n")) {
    if (line === "" || line === "0") continue;
    try {
      const decoded: unknown = JSON.parse(line);
      containers.push(decoded !== null && typeof decoded === "object" ? (decoded as Container) : {});
    } catch {
      return [];
    }
  }
  return containers;
}

/**
 * getCurrentApplicationContainerStatus($server, $application, 0) — or, with `includePullrequests`, every container of
 * the application and of its previews; with a `pullRequestId` (DP-143), only that preview's: containersOwnedBy() (each
 * container once, by its ID), then the filter of the pull request label.
 */
export async function currentApplicationContainers(remote: InstantRemote, uuid: string, includePullrequests: boolean, pullRequestId: number | null = null): Promise<Container[]> {
  const output = await remote(dockerPsByOwnerCommands("application", uuid));
  const seen = new Set<unknown>();
  const owned = parseContainers(output).filter((c) => Object.keys(c).length > 0 && !seen.has(c.ID) && seen.add(c.ID));
  return owned.filter((container) => {
    const labels = typeof container.Labels === "string" ? container.Labels : "";
    const hasPrLabel = labels.includes("coolify.pullRequestId=");
    const value = /coolify\.pullRequestId=(\d+)/.exec(labels)?.[1] ?? null;
    // pullRequestId=0 or a missing label is the base deployment.
    const isBaseDeploy = !hasPrLabel || Number(value ?? 0) === 0;
    if (pullRequestId !== null && pullRequestId !== 0) return !isBaseDeploy && (includePullrequests || Number(value) === pullRequestId);
    return isBaseDeploy || includePullrequests;
  });
}

/** Application::deleteConnectedNetworks(): neither command's failure is an error. */
export async function deleteConnectedNetworks(remote: InstantRemote, uuid: string): Promise<void> {
  await remote([`docker network disconnect ${uuid} coolify-proxy`], false);
  await remote([`docker network rm ${uuid}`], false);
}

/** Server::isFunctional() of the application's server, from the columns the deployment reads of it. */
export function serverIsFunctional(target: Pick<StopTarget, "server_ip" | "server_is_reachable" | "server_is_usable" | "server_force_disabled">): boolean {
  return isFunctional({
    is_reachable: Boolean(target.server_is_reachable),
    is_usable: Boolean(target.server_is_usable),
    force_disabled: target.server_force_disabled === true,
    ip: target.server_ip ?? "",
  } as Parameters<typeof isFunctional>[0]);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * StopApplication::handle(): every container of the application is stopped within its grace period and removed;
 * a Swarm application's stack is removed. Answers the errors, joined, or the application's new state.
 */
export async function stopApplication(remote: InstantRemote, target: StopTarget, options: StopOptions = {}): Promise<StopOutcome> {
  const previewDeployments = options.previewDeployments ?? false;
  const removeContainers = options.removeContainers ?? true;
  let containerPresent = !removeContainers;
  const errors: string[] = [];
  // $servers: the application's own server, then its additional servers (DP-207).
  const servers = [{ remote, server: target as StopServer }, ...(options.additionalServers ?? [])];
  for (const { remote: on, server } of servers) {
    try {
      if (!serverIsFunctional(server)) {
        errors.push(`Server ${server.server_name ?? ""} is not functional.`);
        continue;
      }
      if (server.server_is_swarm_manager || server.server_is_swarm_worker) {
        containerPresent = false;
        await on([`docker stack rm ${escapeshellarg(target.uuid)}`]);
        continue;
      }
      const containers = await currentApplicationContainers(on, target.uuid, previewDeployments);
      const timeout = stopGracePeriodSeconds(target.stop_grace_period);
      for (const container of containers) {
        const escapedContainerName = escapeshellarg(String(container.Names ?? ""));
        const commands = [dockerStopCommand(timeout, escapedContainerName, server.server_docker_version)];
        if (removeContainers) commands.push(`docker rm -f ${escapedContainerName}`);
        try {
          await on(commands);
        } catch (e) {
          errors.push(message(e));
        }
      }
      if (removeContainers && target.build_pack === "dockercompose") await deleteConnectedNetworks(on, target.uuid);
      // CleanupDocker::dispatchAfterStop($server) when options.dockerCleanup: the application job starts it (DP-146).
      if (options.dockerCleanup) await options.afterStop?.(server);
    } catch (e) {
      errors.push(message(e));
    }
  }
  if (errors.length > 0) return { error: errors.join(" "), state: null };
  if (options.resetRestartCount === false) return { error: null, state: { status: "exited", container_present: containerPresent } };
  return {
    error: null,
    state: { status: "exited", container_present: containerPresent, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false },
  };
}

/**
 * DP-207: StopApplicationOneServer::handle() — the application's containers (no preview's) on one server stopped within
 * its grace period and removed. Nothing for an application whose own server is a Swarm server. Answers the error, or null.
 */
export async function stopApplicationOneServer(remote: InstantRemote, application: Pick<StopTarget, "uuid" | "stop_grace_period" | "server_is_swarm_manager" | "server_is_swarm_worker">, server: StopServer): Promise<string | null> {
  if (application.server_is_swarm_manager || application.server_is_swarm_worker) return null;
  if (!serverIsFunctional(server)) return "Server is not functional";
  try {
    const containers = await currentApplicationContainers(remote, application.uuid, false);
    const timeout = stopGracePeriodSeconds(application.stop_grace_period);
    for (const container of containers) {
      const name = container.Names;
      if (name === undefined || name === null || name === "" || name === false) continue;
      await remote([dockerStopCommand(timeout, escapeshellarg(String(name)), server.server_docker_version), dockerRemoveCommand(String(name))]);
    }
  } catch (e) {
    return message(e);
  }
  return null;
}

/** What DeleteResourceJob removes on the server: Danger's checkboxes, the query fields of the API's delete. */
export interface DeleteOnServer {
  delete_volumes: boolean;
  delete_connected_networks: boolean;
  delete_configurations: boolean;
  docker_cleanup: boolean;
}

/** DeleteResourceJob::cancelActiveDeployments()'s log line. */
export const DELETE_CANCELLED_LINE = "Deployment cancelled: the application was deleted.";

/**
 * DeleteResourceJob::handle() for an application, between cancelActiveDeployments() and deleteLocalResource(): stop it
 * with its previews' containers, then its configuration directory, its volumes (not one shared with a SQLite database)
 * and its network. A failure is no reason to keep the rows: Coolify logs it and deletes them all the same, and so does
 * the caller. Answers what failed, or null.
 */
export async function deleteApplicationOnServer(
  remote: InstantRemote,
  target: StopTarget,
  volumes: ReadonlyArray<{ name: string; shared: boolean }>,
  options: DeleteOnServer,
  /** DP-207: StopApplication's additional servers, and its cleanup after each stop. */
  stopOn: Pick<StopOptions, "additionalServers" | "afterStop"> = {},
): Promise<string | null> {
  try {
    // StopApplication::run(): its error is answered, not thrown. The rest is on the application's own server only.
    const stopped = await stopApplication(remote, target, { previewDeployments: true, dockerCleanup: options.docker_cleanup, ...stopOn });
    if (options.delete_configurations) {
      // Application::deleteConfigurations()
      const workdir = `${APPLICATION_CONFIGURATION_DIR}/${target.uuid}`;
      if (workdir.endsWith(target.uuid)) await remote([`rm -rf ${workdir}`], false);
    }
    if (options.delete_volumes) {
      // Application::deleteVolumes()
      for (const volume of volumes) {
        if (volume.shared) continue;
        await remote([`docker volume rm -f ${escapeshellarg(volume.name)}`], false);
      }
    }
    if (options.delete_connected_networks) await deleteConnectedNetworks(remote, target.uuid);
    return stopped.error;
  } catch (e) {
    // "Remote cleanup failed while deleting resource; continuing with local deletion."
    return message(e);
  }
}
