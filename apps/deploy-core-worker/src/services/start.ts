// Derived from coollabsio/coolify@91b7e3e:app/Actions/Service/{StartService,StopService,RestartService,DeleteService}.php
// (handle, predefinedNetworkConnectCommand, stopAfterImageCheckCommands, removeContainersWithRemovedVolumesCommands,
// stopContainersCommands, cleanupRemote, removeVolumes, removeContainers), app/Models/Service.php (saveComposeConfigs,
// composeEnvironmentFileLine, workdir, deleteConfigurations, deleteConnectedNetworks, networks),
// app/Traits/HasSecretManager.php (resolveSecretManagerDotenvValue) and app/Actions/Docker/GetContainersStatus.php
// (a service part's status from its container) (Apache-2.0), modified.
//
// DP-140: what a service's start, restart, stop and delete run on its server, as pure functions of the service's rows:
// the files saveComposeConfigs() writes (docker-compose.yml and .env in the service's directory), the command batch
// StartService hands to remote_process(), StopService's commands, DeleteService's cleanup and the parts' statuses read
// back from their containers. resource-jobs.ts runs them over the SSH executor as steps of the deployment Workflow.
//
// Not run here, each named where Coolify runs it: the image scans and ImageStartPin (the security updates), the
// maintenance page, ServerFilesFromServerJob, the log drain's network, the volume warnings of the last parse, the Docker
// cleanup after a stop. DP-162: a non-root server user's commands run with sudo (resource-jobs.ts), its files are written
// with `sudo tee` and Docker Compose pulls with its own registry logins.
import { PhpArray, type PhpValue } from "../compose/php.js";
import { isNonRootUser } from "../helpers/sudo.js";
import { serverDockerConfigPrefix } from "../servers/proxy.js";
import { dataGet } from "../compose/support.js";
import { parseDockerComposeYaml } from "../compose/yaml.js";
import { composeContainersWithRemovedVolumes, dockerComposeEnvironmentVariableShouldBeUnset } from "../deployments/compose-buildpack.js";
import { containerStatus } from "../deployments/containers-status.js";
import { escapeshellarg } from "../deployments/php.js";
import { runtimeEnvironmentAssignment, type RuntimeVariable } from "../deployments/runtime-env.js";
import { composeProjectMountsCommand, containerIdsByOwnerScript, dockerRemoveCommand, dockerStopCommand } from "../helpers/docker.js";
import { BASE_CONFIGURATION_DIR } from "./parser.js";

/** Service::workdir(): service_configuration_dir()/{uuid}. */
export const serviceWorkdir = (uuid: string): string => `${BASE_CONFIGURATION_DIR}/services/${uuid}`;

/** A service variable as the .env file reads it: a deployment's variable with the parser's legacy null flag. */
export interface ServiceStartVariable extends RuntimeVariable {
  /** EnvironmentVariable::preservesLegacyComposeNull(): preserve_compose_null and a null value. */
  preserve_compose_null: boolean;
}

/** The service as its start reads it. */
export interface ServiceStartInput {
  uuid: string;
  docker_compose: string | null;
  docker_compose_raw: string | null;
  connect_to_docker_network: boolean;
  destinationNetwork: string;
  /** The names of the service's applications, then of its databases. */
  partNames: string[];
  /** The names of the persistent volumes of its parts. */
  storageNames: string[];
  variables: ServiceStartVariable[];
  dockerVersion: string | null;
}

/** composeEnvironmentFileLine(): KEY=value, the value as resolveSecretManagerDotenvValue() writes it (none for null). */
function environmentFileLine(variable: ServiceStartVariable): string {
  if (variable.realValue === null) return `${variable.key}=`;
  return runtimeEnvironmentAssignment(variable);
}

const servicesOf = (dockerCompose: string | null): PhpValue => {
  try {
    return dataGet(parseDockerComposeYaml(dockerCompose ?? ""), "services", new PhpArray());
  } catch {
    return new PhpArray();
  }
};

/** saveComposeConfigs()'s .env: SERVICE_NAME_*, COOLIFY_RESOURCE_UUID, then the variables (SERVICE_* first). */
export function serviceEnvironmentFile(input: Pick<ServiceStartInput, "uuid" | "docker_compose" | "docker_compose_raw" | "variables">): string {
  const lines: string[] = [];
  const services = servicesOf(input.docker_compose);
  for (const name of services instanceof PhpArray ? services.keys() : []) {
    lines.push(`SERVICE_NAME_${String(name).replaceAll("-", "_").replaceAll(".", "_").toUpperCase()}=${String(name)}`);
  }
  if (!input.variables.some((v) => v.key === "COOLIFY_RESOURCE_UUID")) lines.push(`COOLIFY_RESOURCE_UUID=${input.uuid}`);
  const rank = (v: ServiceStartVariable): number => (v.key.startsWith("SERVICE_") ? 1 : (v.value ?? "").startsWith("$SERVICE_") || (v.value ?? "").startsWith("${SERVICE_") ? 2 : 3);
  // sortBy() keeps the order of equal ranks.
  const sorted = input.variables.map((v, i) => ({ v, i })).sort((a, b) => rank(a.v) - rank(b.v) || a.i - b.i);
  for (const { v } of sorted) {
    const legacyNull = v.preserve_compose_null && v.value === null;
    if (!legacyNull && dockerComposeEnvironmentVariableShouldBeUnset(input.docker_compose_raw ?? input.docker_compose, v.key, v.value)) continue;
    lines.push(environmentFileLine(v));
  }
  return lines.join("\n");
}

/** The Docker Compose invocation of StartService: only the file Freeploy wrote, the service's project. */
export const serviceComposeCommand = (uuid: string): string => {
  const workdir = serviceWorkdir(uuid);
  return `docker compose --project-directory ${workdir} -f ${workdir}/docker-compose.yml --project-name ${uuid}`;
};

/** StopService::stopContainersCommands() */
export function stopServiceContainersCommands(containers: readonly string[], dockerVersion: string | null): string[] {
  const timeout = containers.length > 5 ? 10 : 30;
  const list = containers.map(escapeshellarg).join(" ");
  return [dockerStopCommand(timeout, list, dockerVersion), `docker rm -f ${list}`];
}

/** The containers of the service's parts: "{name}-{uuid}". */
export const serviceContainerNames = (input: Pick<ServiceStartInput, "uuid" | "partNames">): string[] => input.partNames.map((name) => `${name}-${input.uuid}`);

/** StartService::predefinedNetworkConnectCommand() */
export function predefinedNetworkConnectCommand(uuid: string, destinationNetwork: string, serviceName: string, serviceConfig: PhpValue): string | null {
  if (dataGet(serviceConfig, "network_mode") !== null) return null;
  const network = escapeshellarg(destinationNetwork);
  const containerName = escapeshellarg(`${serviceName}-${uuid}`);
  const warning = escapeshellarg(`Warning: Could not connect ${serviceName} to the ${destinationNetwork} network.`);
  const connected = `docker container inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' ${containerName}`;
  return `${connected} | grep -qxF ${network} || docker network connect --alias ${containerName} ${network} ${containerName} || echo ${warning}`;
}

/** The files saveComposeConfigs() writes, in its order: the directory, docker-compose.yml, then .env through a temporary file. */
export function serviceConfigFiles(input: ServiceStartInput, tmpName: string, user = "root"): Array<{ script: string; input?: string }> {
  const workdir = serviceWorkdir(input.uuid);
  const tmp = `${workdir}/${tmpName}.env.tmp`;
  // DP-162: instant_remote_write_file(): `sudo tee` for a non-root SSH user (the other two go through the sudo parser).
  const tee = isNonRootUser(user) ? "sudo tee" : "tee";
  return [
    { script: `mkdir -p ${workdir}` },
    { script: `${tee} ${escapeshellarg(`${workdir}/docker-compose.yml`)} > /dev/null`, input: input.docker_compose ?? "" },
    { script: `${tee} ${escapeshellarg(tmp)} > /dev/null`, input: serviceEnvironmentFile(input) },
    { script: `mv ${tmp} ${workdir}/.env` },
  ];
}

/** What a start runs once the files are on the server: StartService::handle()'s command batch. */
export interface ServiceStartOptions {
  pullLatestImages: boolean;
  stopBeforeStart: boolean;
  /** EnsureContentFilesOnServer::echoCommands() */
  contentFileEchoes: string[];
  /** removeContainersWithRemovedVolumesCommands()'s read of the project's mounts (composeProjectMountsCommand()). */
  projectMounts: string;
  /** DP-162: the SSH user: a non-root one runs Docker Compose with its own registry logins (serverDockerConfigPrefix()). */
  user?: string;
}

/** Service::networks() (getTopLevelNetworks()): the service has a network of its own to create. */
function hasNetworks(dockerCompose: string | null): boolean {
  try {
    const networks = dataGet(parseDockerComposeYaml(dockerCompose ?? ""), "networks");
    return networks instanceof PhpArray && networks.size > 0;
  } catch {
    return false;
  }
}

/** StartService::removeContainersWithRemovedVolumesCommands() */
function removedVolumeCommands(input: ServiceStartInput, projectMounts: string): string[] {
  if (projectMounts.trim() === "") return [];
  const commands: string[] = [];
  for (const [container, volume] of composeContainersWithRemovedVolumes(projectMounts, servicesOf(input.docker_compose), input.uuid, input.storageNames)) {
    commands.push(`echo ${escapeshellarg(`Removing container ${container}, so that it does not keep the deleted volume ${volume}.`)}`);
    commands.push(`docker stop ${escapeshellarg(container)} || true`);
    commands.push(dockerRemoveCommand(container));
  }
  return commands;
}

export function serviceStartCommands(input: ServiceStartInput, options: ServiceStartOptions): string[] {
  const workdir = serviceWorkdir(input.uuid);
  const compose = serverDockerConfigPrefix({ user: options.user ?? "root" }) + serviceComposeCommand(input.uuid);
  const commands = [`echo 'Saved configuration files to ${workdir}.'`, `touch ${workdir}/.env`, ...options.contentFileEchoes];
  if (options.pullLatestImages) commands.push("echo 'Pulling images.'", `${compose} pull < /dev/null`);
  if (hasNetworks(input.docker_compose)) {
    commands.push("echo 'Creating Docker network.'", `docker network inspect ${input.uuid} >/dev/null 2>&1 || docker network create --attachable ${input.uuid}`);
  }
  const containers = serviceContainerNames(input);
  if (options.stopBeforeStart && !options.pullLatestImages) {
    // stopAfterImageCheckCommands(): the stop only once every image is on the server.
    if (containers.length) {
      commands.push("echo 'Checking that all images are on the server.'", `${compose} up --no-start --no-recreate < /dev/null`, "echo 'Stopping service.'", ...stopServiceContainersCommands(containers, input.dockerVersion).map((c) => `${c} || true`));
    }
  } else {
    commands.push(...removedVolumeCommands(input, options.projectMounts));
  }
  commands.push("echo Starting service.");
  if (input.connect_to_docker_network) {
    commands.push(`${compose} up -d --remove-orphans --force-recreate --build --no-start < /dev/null`);
    const services = servicesOf(input.docker_compose);
    for (const [name, config] of services instanceof PhpArray ? services.entries() : []) {
      const command = predefinedNetworkConnectCommand(input.uuid, input.destinationNetwork, String(name), config);
      if (command) commands.push(command);
    }
    commands.push(`${compose} start < /dev/null`);
  } else {
    commands.push(`${compose} up -d --remove-orphans --force-recreate --build < /dev/null`);
  }
  commands.push(`docker network connect ${input.uuid} coolify-proxy >/dev/null 2>&1 || true`);
  return commands;
}

/** The read before a start's batch (removeContainersWithRemovedVolumesCommands()). */
export const serviceProjectMountsCommand = (uuid: string): string => composeProjectMountsCommand(uuid);

/** DeleteService::removeContainers(): every container of the service, by its owner labels. */
export function removeServiceContainersCommand(uuid: string): string {
  const script = containerIdsByOwnerScript("service", uuid) + '; [ -z "$container_ids" ] || docker rm -f $container_ids';
  return `sh -c ${escapeshellarg(script)}`;
}

/** Service::deleteConnectedNetworks(): each without throwError. */
export const serviceNetworkCommands = (uuid: string): string[][] => [[`docker network disconnect ${uuid} coolify-proxy`], [`docker network rm ${uuid}`]];

/** The read of the parts' containers after a start (GetContainersStatus, for this service only). */
export const serviceContainersInspectCommand = (containers: readonly string[]): string => `docker inspect --format '{{json .}}' ${containers.map(escapeshellarg).join(" ")} 2>/dev/null || true`;

/** Each part's status from the inspected containers: its container's, or exited without one. */
export function servicePartStatuses(output: string, uuid: string, partNames: readonly string[]): Map<string, { status: string; seen: boolean; healthStarting: boolean }> {
  const byName = new Map<string, { Status?: unknown; Health?: { Status?: unknown } | null }>();
  for (const line of output.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as { Name?: unknown; State?: { Status?: unknown; Health?: { Status?: unknown } | null } };
      if (typeof parsed.Name === "string" && parsed.State) byName.set(parsed.Name.replace(/^\//, ""), parsed.State);
    } catch {
      // Not a container's JSON.
    }
  }
  const out = new Map<string, { status: string; seen: boolean; healthStarting: boolean }>();
  for (const name of partNames) {
    const state = byName.get(`${name}-${uuid}`);
    if (!state) out.set(name, { status: "exited", seen: false, healthStarting: false });
    // "{state}:{health}" ("running:healthy", "running:unknown"), or "exited".
    else out.set(name, { status: containerStatus(state), seen: true, healthStarting: state.Health?.Status === "starting" });
  }
  return out;
}

/** What a start, stop, restart or delete answers. */
export const SERVICE_START_MESSAGES = {
  serverNotFunctional: "Server is not functional",
  noPrivateKey: "The server has no private key.",
  /** ServicesController */
  startQueued: "Service starting request queued.",
  stopQueued: "Service stopping request queued.",
  restartQueued: "Service restarting request queued.",
  deleteQueued: "Service deletion request queued.",
} as const;
