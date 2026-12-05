// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/ApplicationsController.php (logs_by_uuid),
// app/Http/Controllers/Api/DatabasesController.php (logs_by_uuid), app/Http/Controllers/Api/ServicesController.php
// (logs_by_uuid), app/Http/Controllers/Api/ServiceApplicationsController.php (logs_by_uuid),
// app/Http/Controllers/Api/ServiceDatabasesController.php (logs) and bootstrap/helpers/docker.php
// (getCurrentApplicationContainerStatus, getCurrentDatabaseContainerStatus, getCurrentServiceSubContainerStatus)
// (Apache-2.0), modified.
//
// Coolify's /api/v1 for the container logs of an application (and a preview), a standalone database, a service and a
// service's part (DP-88). Neither the database's nor the service's controller asks the policy. On a Swarm server the
// container status helpers answer an empty list without running anything, so Coolify's "… is not running." and
// "Container not found." are replayed; on any other server they list the containers over SSH (docker ps) and read the
// chosen one's `docker logs` — over the SSH executor where SSH_SESSION is bound (DP-159), else Freeploy's 501. The
// logs are redacted with the resource's secrets (sanitizeLogsForExport()) before they leave; a command that fails is
// the exception Coolify does not catch: 500 "Server Error".
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findEnvironmentVariableResource, type ApiRow } from "@saas/db/deploy";
import { coolifyJson, obj, type CoolifyAnswer } from "@saas/contracts/coolify-api";
import { needsExecutor } from "../applications/resources.js";
import { currentApplicationContainers } from "../applications/stop.js";
import { serverRemoteOf, type ServerRemote } from "../servers/remote.js";
import {
  containerData,
  containersOwnedBy,
  dockerLabels,
  filterServiceSubContainersByName,
  getContainerLogs,
  normalizeLogLines,
  parseLogTimestampFlag,
  resourceLogSecrets,
  sanitizeLogsForExport,
  type DockerContainer,
} from "../servers/container-logs.js";
import type { LogRedactionSecrets } from "../deployments/runtime-env.js";
import { findApiDatabase, logSecrets } from "./databases.js";
import { decryptColumn, message, rowsOf, unavailable, type ApiV1Context, type Rows } from "./context.js";
import { rowValue } from "./models.js";

export const RESOURCE_LOGS_API_MESSAGES = {
  /** Freeploy's: getCurrentDatabaseContainerStatus() and getContainerLogs() run docker on the server. */
  databaseLogsUnavailable: needsExecutor("Reading the database's container logs"),
  serviceLogsUnavailable: needsExecutor("Reading the service's container logs"),
} as const;

const SWARM_DOCKER = "App\\Models\\SwarmDocker";

/** $resource->destination->server with its settings (a StandaloneDocker's or a SwarmDocker's). */
export async function destinationServer(rows: Rows, resource: ApiRow): Promise<{ server: ApiRow | null; settings: ApiRow | undefined }> {
  const table = rowValue(resource, "destination_type") === SWARM_DOCKER ? "swarm_dockers" : "standalone_dockers";
  const destination = (await rows(table, "t.id = $1", [rowValue(resource, "destination_id")]))[0];
  const serverId = destination ? rowValue(destination, "server_id") : null;
  const server = serverId === null || serverId === undefined ? null : ((await rows("servers", "t.id = $1", [serverId]))[0] ?? null);
  const settings = server ? (await rows("server_settings", "t.server_id = $1", [rowValue(server, "id")]))[0] : undefined;
  return { server, settings };
}

/** Server::isSwarm() */
export const isSwarmSettings = (settings: ApiRow | undefined): boolean => Boolean(settings && (rowValue(settings, "is_swarm_manager") === true || rowValue(settings, "is_swarm_worker") === true));

/** The server's instant_remote_process() over the SSH executor; null without SSH_SESSION (or without the server). */
async function remoteOf(tx: SqlExecutor, c: ApiV1Context, server: ApiRow | null): Promise<ServerRemote | null> {
  const id = server ? rowValue(server, "id") : null;
  if (id === null || id === undefined) return null;
  return (await serverRemoteOf(tx, c.orgId, c.env)?.(id as string | number)) ?? null;
}

/** getContainerLogs() of one container, redacted (sanitizeLogsForExport()), as { logs }. */
async function logsAnswer(c: ApiV1Context, remote: ServerRemote, isSwarm: boolean, containerId: string, secrets: () => Promise<LogRedactionSecrets>, timestamps: boolean): Promise<CoolifyAnswer> {
  const lines = normalizeLogLines(c.url.searchParams.get("lines"));
  const showTimestamps = timestamps && parseLogTimestampFlag(c.url.searchParams.get("show_timestamps"));
  const output = await getContainerLogs(run(remote), isSwarm, containerId, lines, showTimestamps);
  return coolifyJson(obj({ logs: sanitizeLogsForExport(output, await secrets()) }));
}

function run(remote: ServerRemote) {
  return (commands: string[], throwError?: boolean, timeout?: number) => remote.run(commands, throwError, timeout);
}

/**
 * ApplicationsController::logs_by_uuid() after the application, the policy and (for a preview) the pull request:
 * getCurrentApplicationContainerStatus() — the base deployment's containers, or the preview's — then the container of
 * `service_name` (a Compose service) or the running one, and its logs. `unavailableMessage`: Freeploy's 501.
 */
export async function applicationLogs(tx: SqlExecutor, c: ApiV1Context, app: ApiRow, pullRequestId: number | null, unavailableMessage: string): Promise<CoolifyAnswer> {
  const { server, settings } = await destinationServer(rowsOf(tx), app);
  const notRunning = () => message("Application is not running.", 400);
  // getCurrentApplicationContainerStatus() of a Swarm server: no containers.
  if (isSwarmSettings(settings)) return notRunning();
  const remote = await remoteOf(tx, c, server);
  if (!remote) return unavailable(unavailableMessage);
  const containers = await currentApplicationContainers(run(remote), String(rowValue(app, "uuid")), false, pullRequestId);
  if (containers.length === 0) return notRunning();
  const serviceName = c.url.searchParams.get("service_name");
  let container: DockerContainer;
  if (serviceName !== null && serviceName.trim() !== "") {
    const matching = containers.find((x) => {
      const labels = x.Labels;
      return labels !== null && labels !== undefined && String(labels).trim() !== "" && dockerLabels(labels).get("com.docker.compose.service") === serviceName.trim();
    });
    if (!matching) return message(`No container found for service_name '${serviceName.trim()}'.`, 404);
    container = matching;
  } else {
    container = containers.find((x) => x.State === "running") ?? containers[0]!;
  }
  return logsAnswer(c, remote, false, String(container.ID ?? ""), () => applicationSecrets(tx, c, app, pullRequestId !== null), true);
}

/** EnvironmentVariable::logRedactionSecretsFor($application, includePreview): its HTTPS credential, then its variables. */
export async function applicationSecrets(tx: SqlExecutor, c: Pick<ApiV1Context, "orgId" | "env">, app: ApiRow, includePreview: boolean): Promise<LogRedactionSecrets> {
  const resource = await findEnvironmentVariableResource(tx, "application", String(rowValue(app, "uuid")));
  const locked: string[] = [];
  const password = await decryptColumn(tx, c, "applications", "git_https_password", rowValue(app, "git_https_password"));
  if (password !== null && password.trim() !== "") {
    // gitHttpsCredentialBasicToken()
    const username = rowValue(app, "git_https_username");
    locked.push(password, btoa(String.fromCharCode(...new TextEncoder().encode(`${typeof username === "string" ? username : ""}:${password}`))));
  }
  if (!resource) return { known: [], locked };
  return resourceLogSecrets(tx, c.orgId, c.env.DEPLOY_ENCRYPTION_KEY, "application", resource, includePreview, locked);
}

/** EnvironmentVariable::logRedactionSecretsFor($service) */
export async function serviceSecrets(tx: SqlExecutor, c: Pick<ApiV1Context, "orgId" | "env">, service: ApiRow): Promise<LogRedactionSecrets> {
  const resource = await findEnvironmentVariableResource(tx, "service", String(rowValue(service, "uuid")));
  return resource ? resourceLogSecrets(tx, c.orgId, c.env.DEPLOY_ENCRYPTION_KEY, "service", resource) : { known: [], locked: [] };
}

/** GET /databases/{uuid}/logs */
export async function databaseLogs(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  return c.sql(c.env, c.orgId, async (tx: SqlExecutor) => {
    const found = await findApiDatabase(tx, uuid);
    if (!found) return message("Database not found.", 404);
    const { server, settings } = await destinationServer(rowsOf(tx), found.row);
    // getCurrentDatabaseContainerStatus() of a Swarm server: no containers.
    if (isSwarmSettings(settings)) return message("Database is not running.", 400);
    const remote = await remoteOf(tx, c, server);
    if (!remote) return unavailable(RESOURCE_LOGS_API_MESSAGES.databaseLogsUnavailable);
    const container = (await containersOwnedBy(run(remote), "database", String(rowValue(found.row, "uuid"))))[0];
    if (!container) return message("Database is not running.", 400);
    return logsAnswer(c, remote, false, String(container.ID ?? ""), () => logSecrets(tx, c, found), true);
  });
}

/** GET /services/{uuid}/logs?sub_service_name=… */
export async function serviceLogs(c: ApiV1Context, uuid: string): Promise<CoolifyAnswer> {
  // $request->query->get('sub_service_name'), after TrimStrings and ConvertEmptyStringsToNull; `! $name` in PHP.
  const raw = c.url.searchParams.get("sub_service_name");
  const name = raw === null ? null : raw.replace(/^[\s\u0000\u000B]+|[\s\u0000\u000B]+$/g, "");
  if (name === null || name === "" || name === "0") return message("Sub service name is required.", 400);
  return c.sql(c.env, c.orgId, async (tx: SqlExecutor) => {
    const rows = rowsOf(tx);
    // whereUuid($request->uuid): the query string's uuid before the route's.
    const service = (await rows("services", "t.deleted_at IS NULL AND t.uuid = $1", [c.url.searchParams.get("uuid") ?? uuid]))[0];
    if (!service) return message("Service not found.", 404);
    const { server, settings } = await destinationServer(rows, service);
    // getCurrentServiceSubContainerStatus() of a Swarm server: no containers.
    if (isSwarmSettings(settings)) return message("Container not found.", 404);
    const remote = await remoteOf(tx, c, server);
    if (!remote) return unavailable(RESOURCE_LOGS_API_MESSAGES.serviceLogsUnavailable);
    const serviceUuid = String(rowValue(service, "uuid"));
    const container = filterServiceSubContainersByName(await containersOwnedBy(run(remote), "service", serviceUuid), `${name}-${serviceUuid}`)[0];
    if (!container) return message("Container not found.", 404);
    return logsAnswer(c, remote, false, String(container.ID ?? ""), () => serviceSecrets(tx, c, service), true);
  });
}

/**
 * ServiceApplicationsController::logs_by_uuid / ServiceDatabasesController::logs after the part, the policy and the
 * server's checks: getContainerStatus($server, "{name}-{service uuid}", all_data: true) must find the container, then
 * its logs (no timestamps here). Null without the SSH executor (the caller's 501).
 */
export async function servicePartLogs(tx: SqlExecutor, c: ApiV1Context, kind: "application" | "database", service: ApiRow, part: ApiRow, server: ApiRow | null): Promise<CoolifyAnswer | null> {
  const remote = await remoteOf(tx, c, server);
  if (!remote) return null;
  const container = `${String(rowValue(part, "name") ?? "")}-${String(rowValue(service, "uuid"))}`;
  // The caller has refused a Swarm server.
  if ((await containerData(run(remote), false, container)) === null) {
    return message(kind === "application" ? "Service application container is not running." : "Service database container is not running.", 400);
  }
  return logsAnswer(c, remote, false, container, () => serviceSecrets(tx, c, service), false);
}
