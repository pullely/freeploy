// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Shared/Logs.php (mount, loadAllContainers,
// getContainersForServer, selectionTargets, logServerPayload), app/Livewire/Project/Shared/GetLogs.php (mount,
// instantSave, toggleTimestamps, logRedactionSecrets, serversForResource), app/Models/EnvironmentVariable.php
// (logRedactionSecretsFor), app/Models/Application.php (maintenanceServers, gitHttpsCredentialBasicToken) and
// bootstrap/helpers/docker.php (getCurrentApplicationContainerStatus, getCurrentServiceContainerStatus,
// getCurrentDatabaseContainerStatus, containersOwnedBy) (Apache-2.0), modified.
//
// The runtime Logs page of an application, a standalone database and a service (DP-172): the resource's functional
// servers, the containers `docker ps` lists on each (over the SSH executor), the deployment and service to show, and
// the viewer's reads. Without the SSH executor a server that is not Swarm cannot be listed: the page says so.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { databaseEnvironmentVariableResourceType, DATABASE_TABLES, findEnvironmentVariableResource, type ApiRow, type EnvironmentVariableResourceType } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { rowsOf, type Rows } from "../api-v1/context.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { rowValue } from "../api-v1/models.js";
import { findApiDatabase } from "../api-v1/databases.js";
import { destinationServer, isSwarmSettings } from "../api-v1/resource-logs.js";
import { needsExecutor } from "../applications/resources.js";
import { containersOwnedBy, DOCKER_LOGS_LOCAL_TIMEOUT } from "../servers/container-logs.js";
import { isFunctional } from "../servers/service.js";
import type { ServerRemoteOf } from "../servers/remote.js";
import { loadDeploymentVariables } from "../deployments/sql.js";
import { logRedactionSecretsFor, type LogRedactionSecrets } from "../deployments/runtime-env.js";
import { selectLogTargets, type DockerContainer, type LogTargets } from "./targets.js";
import { copyLogs, downloadAllLogs, getLogs, type LogCommandRunner, type LogRequest, type LogServerRef } from "./get-logs.js";

export type LogResourceKind = "application" | "database" | "service";

export const RUNTIME_LOGS_MESSAGES = {
  /** Freeploy's: `docker ps` and `docker logs` run on the server. */
  unavailable: needsExecutor("Reading the containers and their logs"),
  /** The page's empty states (logs.blade.php). */
  noServers: "Connect and validate a server before viewing resource logs.",
  noFunctionalServers: "No functional servers are available, so container logs cannot be loaded.",
  noContainers: "No containers are running, so there are no runtime logs to show.",
  couldNotLoad: (error: string) => `Could not load containers: ${error}`,
} as const;

export interface RuntimeLogServer extends LogServerRef {
  id: string;
  timezone: string;
}

export interface LoadedLogResource {
  kind: LogResourceKind;
  row: ApiRow;
  uuid: string;
  name: string;
  /** Its servers, the main one first (an application's additional ones after), each once. */
  servers: RuntimeLogServer[];
  /** environment_variables' resource type, for the redaction secrets. */
  variablesType: EnvironmentVariableResourceType;
  /** A database's table and its encrypted columns. */
  database?: { table: string; encrypted: readonly string[] };
}

export interface RuntimeLogsContext {
  tx: SqlExecutor;
  orgId: string;
  env: Pick<Env, "DEPLOY_ENCRYPTION_KEY">;
  /** The org's servers over the SSH executor; null when the worker has none. */
  remote: ServerRemoteOf | null;
}

const isTrue = (v: unknown): boolean => v === true;

async function serverRef(rows: Rows, server: ApiRow | null, settings: ApiRow | undefined): Promise<RuntimeLogServer | null> {
  if (!server || rowValue(server, "deleted_at")) return null;
  const s = settings ?? (await rows("server_settings", "t.server_id = $1", [rowValue(server, "id")]))[0];
  return {
    id: String(rowValue(server, "id")),
    uuid: String(rowValue(server, "uuid")),
    name: String(rowValue(server, "name") ?? ""),
    functional: s
      ? isFunctional({ ip: String(rowValue(server, "ip") ?? ""), is_reachable: isTrue(rowValue(s, "is_reachable")), is_usable: isTrue(rowValue(s, "is_usable")), force_disabled: isTrue(rowValue(s, "force_disabled")) })
      : false,
    swarm: isSwarmSettings(s),
    timezone: s && typeof rowValue(s, "server_timezone") === "string" ? String(rowValue(s, "server_timezone")) : "UTC",
  };
}

/** The resource by kind and uuid (the org's, not deleted), with its servers; null when there is none. */
export async function loadLogResource(tx: SqlExecutor, kind: LogResourceKind, uuid: string): Promise<LoadedLogResource | null> {
  const rows = rowsOf(tx);
  const servers: RuntimeLogServer[] = [];
  const add = (s: RuntimeLogServer | null) => {
    if (s && !servers.some((x) => x.id === s.id)) servers.push(s);
  };
  if (kind === "application") {
    const row = (await rows("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0];
    if (!row) return null;
    const main = await destinationServer(rows, row);
    add(await serverRef(rows, main.server, main.settings));
    // $this->resource->additional_servers
    for (const pivot of await rows("additional_destinations", "t.application_id = $1", [rowValue(row, "id")])) {
      add(await serverRef(rows, (await rows("servers", "t.id = $1", [rowValue(pivot, "server_id")]))[0] ?? null, undefined));
    }
    return { kind, row, uuid, name: String(rowValue(row, "name") ?? ""), servers, variablesType: "application" };
  }
  if (kind === "database") {
    const found = await findApiDatabase(tx, uuid);
    if (!found) return null;
    const main = await destinationServer(rows, found.row);
    add(await serverRef(rows, main.server, main.settings));
    const table = DATABASE_TABLES[found.engine];
    return { kind, row: found.row, uuid, name: String(rowValue(found.row, "name") ?? ""), servers, variablesType: databaseEnvironmentVariableResourceType(found.engine), database: { table: table.table, encrypted: table.encrypted } };
  }
  const row = (await rows("services", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0];
  if (!row) return null;
  const serverId = rowValue(row, "server_id");
  if (serverId !== null && serverId !== undefined) add(await serverRef(rows, (await rows("servers", "t.id = $1", [serverId]))[0] ?? null, undefined));
  return { kind, row, uuid, name: String(rowValue(row, "name") ?? ""), servers, variablesType: "service" };
}

/** GetLogs::mount(): the timestamps switch — the application's setting, the database's own column; a service has none. */
async function showTimeStampsOf(tx: SqlExecutor, r: LoadedLogResource): Promise<boolean> {
  if (r.kind === "application") {
    const settings = (await rowsOf(tx)("application_settings", "t.application_id = $1", [rowValue(r.row, "id")]))[0];
    return settings ? isTrue(rowValue(settings, "is_include_timestamps")) : false;
  }
  // $this->resource->is_include_timestamps: a Service has no such attribute.
  return r.kind === "database" ? isTrue(rowValue(r.row, "is_include_timestamps")) : false;
}

/** The owner label's type for docker ps (coolify.{type}Uuid). */
const OWNER: Record<LogResourceKind, "application" | "service" | "database"> = { application: "application", database: "database", service: "service" };

/**
 * getContainersForServer(): a Swarm server's one service task (no SSH), else the containers owned by the resource
 * (containersOwnedBy(): `docker ps -a` by the owner labels, each container once). Throws what the SSH batch throws.
 */
async function containersOn(ctx: RuntimeLogsContext, r: LoadedLogResource, server: RuntimeLogServer): Promise<DockerContainer[]> {
  if (server.swarm) return [{ ID: r.uuid, Names: `${r.uuid}_${r.uuid}` }];
  const remote = ctx.remote ? await ctx.remote(server.id) : null;
  if (!remote) throw new Error(RUNTIME_LOGS_MESSAGES.unavailable);
  return containersOwnedBy((commands, throwError, timeout) => remote.run(commands, throwError, timeout), OWNER[r.kind], r.uuid);
}

export interface RuntimeLogsPage {
  resource: { kind: LogResourceKind; uuid: string; name: string };
  /** The functional servers ($servers). */
  servers: Array<{ uuid: string; name: string; error: string | null }>;
  /** Whether the resource has a server at all, and a functional one. */
  hasServers: boolean;
  totalContainers: number;
  /** null when there are no logs to show; the empty state's text. */
  emptyMessage: string | null;
  targets: LogTargets;
  /** The primary source: the single container read when the service has one container. */
  primary: { server: string; container: string; timezone: string } | null;
  /** "Pull Request: 12" for a preview container of an application. */
  pullRequest: string | null;
  showTimeStamps: boolean;
}

/** Logs::mount() and loadAllContainers(), then render(): what the page shows for the query's deployment and service. */
export async function showRuntimeLogs(ctx: RuntimeLogsContext, kind: LogResourceKind, uuid: string, query: { pullRequestId: string; service: string }): Promise<RuntimeLogsPage | null> {
  const r = await loadLogResource(ctx.tx, kind, uuid);
  if (!r) return null;
  const functional = r.servers.filter((s) => s.functional);
  const payload: Array<{ uuid: string; name: string; containers: DockerContainer[] }> = [];
  const servers: RuntimeLogsPage["servers"] = [];
  let total = 0;
  for (const server of functional) {
    let error: string | null = null;
    let containers: DockerContainer[] = [];
    try {
      containers = await containersOn(ctx, r, server);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    total += containers.length;
    servers.push({ uuid: server.uuid, name: server.name, error });
    if (containers.length > 0) payload.push({ uuid: server.uuid, name: server.name, containers });
  }
  const targets = selectLogTargets(payload, query.pullRequestId, query.service, kind === "application");
  const firstError = servers.find((s) => s.error !== null)?.error ?? null;
  let emptyMessage: string | null = null;
  if (r.servers.length === 0) emptyMessage = RUNTIME_LOGS_MESSAGES.noServers;
  else if (functional.length === 0) emptyMessage = RUNTIME_LOGS_MESSAGES.noFunctionalServers;
  else if (total === 0) emptyMessage = firstError !== null ? RUNTIME_LOGS_MESSAGES.couldNotLoad(firstError) : RUNTIME_LOGS_MESSAGES.noContainers;
  else if (targets.sources.length === 0) emptyMessage = RUNTIME_LOGS_MESSAGES.noContainers;
  const first = targets.sources[0];
  const primaryServer = first ? functional.find((s) => s.uuid === first.server) : undefined;
  const primary = first && primaryServer ? { server: first.server, container: first.container, timezone: primaryServer.timezone } : null;
  let pullRequest: string | null = null;
  if (kind === "application" && primary && primary.container.includes("-pr-")) {
    const after = primary.container.slice(primary.container.lastIndexOf("-pr-") + 4);
    pullRequest = `Pull Request: ${after.includes("_") ? after.slice(0, after.lastIndexOf("_")) : after}`;
  }
  return {
    resource: { kind, uuid: r.uuid, name: r.name },
    servers,
    hasServers: r.servers.length > 0,
    totalContainers: total,
    emptyMessage,
    targets,
    primary,
    pullRequest,
    showTimeStamps: await showTimeStampsOf(ctx.tx, r),
  };
}

/**
 * EnvironmentVariable::logRedactionSecretsFor($resource, $includePreview): a database's password columns and an
 * application's HTTPS Git password (and its Basic token) are always hidden; so are locked variables; every other
 * value too unless the resource limits redaction to locked values. Remote secret manager values are not resolved.
 */
export async function logRedactionSecretsOf(ctx: RuntimeLogsContext, r: LoadedLogResource, includePreview: boolean): Promise<LogRedactionSecrets> {
  const decrypt = (table: string, column: string, stored: unknown): Promise<string | null> =>
    stored === null || stored === undefined || stored === "" ? Promise.resolve(null) : columnCipher(ctx.tx, ctx.orgId, ctx.env.DEPLOY_ENCRYPTION_KEY, `${table}.${column}`).decrypt(String(stored));
  const locked: string[] = [];
  if (r.database) {
    for (const [column, stored] of r.row) {
      if (!column.includes("password") || typeof stored !== "string" || stored === "") continue;
      const value = r.database.encrypted.includes(column) ? await decrypt(r.database.table, column, stored) : stored;
      if (value) locked.push(value);
    }
  }
  if (r.kind === "application") {
    const password = await decrypt("applications", "git_https_password", rowValue(r.row, "git_https_password"));
    if (password) {
      const username = rowValue(r.row, "git_https_username");
      locked.push(password, btoa(String.fromCharCode(...new TextEncoder().encode(`${typeof username === "string" ? username : ""}:${password}`))));
    }
  }
  const resource = await findEnvironmentVariableResource(ctx.tx, r.variablesType, r.uuid);
  if (!resource) return { known: [], locked };
  const variables = await loadDeploymentVariables(ctx.tx, ctx.orgId, ctx.env.DEPLOY_ENCRYPTION_KEY, resource, false, r.variablesType);
  if (includePreview && r.kind === "application") variables.push(...(await loadDeploymentVariables(ctx.tx, ctx.orgId, ctx.env.DEPLOY_ENCRYPTION_KEY, resource, true, r.variablesType)));
  const secrets = logRedactionSecretsFor(variables, resource.redact_all_env_values_in_logs !== false);
  return { known: secrets.known, locked: [...locked, ...secrets.locked] };
}

export type RuntimeLogsMode = "show" | "copy" | "all";

const stringOr = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);

/** The viewer's request from a JSON body: { mode, server, container, sources, lines, showTimeStamps, since }. */
export function logRequestFrom(body: Record<string, unknown>): { mode: RuntimeLogsMode; request: LogRequest } {
  const mode = body.mode === "copy" || body.mode === "all" ? body.mode : "show";
  const lines = typeof body.lines === "number" ? body.lines : typeof body.lines === "string" && /^-?\d+$/.test(body.lines.trim()) ? Number(body.lines.trim()) : null;
  return {
    mode,
    request: {
      server: stringOr(body.server),
      container: stringOr(body.container),
      sources: Array.isArray(body.sources) ? (body.sources as LogRequest["sources"]) : [],
      lines,
      showTimeStamps: body.showTimeStamps === true,
      since: body.since,
    },
  };
}

/** One command over the server's SSH batch: its stdout, whatever the exit code (Process::run()->output()). */
export function remoteLogRunner(ctx: RuntimeLogsContext, servers: RuntimeLogServer[]): LogCommandRunner {
  return async (server, command) => {
    const id = servers.find((s) => s.uuid === server.uuid)?.id;
    const remote = id !== undefined && ctx.remote ? await ctx.remote(id) : null;
    if (!remote) throw new Error(RUNTIME_LOGS_MESSAGES.unavailable);
    // Process::timeout(DOCKER_LOGS_LOCAL_TIMEOUT): the command's own timeout is 30 s.
    return (await remote.exec([command], DOCKER_LOGS_LOCAL_TIMEOUT)).stdout.join("\n");
  };
}

/** getLogs() / copyLogs() / downloadAllLogs() for the resource. Null when the resource is not the org's. */
export async function readRuntimeLogs(ctx: RuntimeLogsContext, kind: LogResourceKind, uuid: string, body: Record<string, unknown>): Promise<{ logs: string } | null> {
  const r = await loadLogResource(ctx.tx, kind, uuid);
  if (!r) return null;
  const { mode, request } = logRequestFrom(body);
  const run = remoteLogRunner(ctx, r.servers);
  if (mode === "show") return { logs: await getLogs(run, request, r.servers) };
  // $resource instanceof Application && filled($this->pull_request): the container of a preview.
  const secrets = await logRedactionSecretsOf(ctx, r, kind === "application" && request.container.includes("-pr-"));
  return { logs: mode === "copy" ? await copyLogs(run, request, r.servers, secrets) : await downloadAllLogs(run, request, r.servers, secrets) };
}

/**
 * GetLogs::instantSave(): an application's setting, or the service part whose name the container's starts with (an
 * application, else a database). A database's switch is not stored, as in Coolify. Null when not the org's.
 */
export async function saveShowTimeStamps(ctx: RuntimeLogsContext, kind: LogResourceKind, uuid: string, body: Record<string, unknown>): Promise<{ showTimeStamps: boolean } | null> {
  const r = await loadLogResource(ctx.tx, kind, uuid);
  if (!r) return null;
  const value = body.showTimeStamps === true;
  const id = rowValue(r.row, "id");
  if (kind === "application") {
    await ctx.tx.execute("UPDATE deploy.application_settings SET is_include_timestamps = $2, updated_at = now() WHERE application_id = $1", [id, value]);
  } else if (kind === "service") {
    const container = stringOr(body.container);
    // str($this->container)->beforeLast('-')
    const name = container.includes("-") ? container.slice(0, container.lastIndexOf("-")) : container;
    const part = (table: string) =>
      ctx.tx.execute(
        `UPDATE deploy.${table} SET is_include_timestamps = $3, updated_at = now()
          WHERE id = (SELECT id FROM deploy.${table} WHERE service_id = $1 AND name = $2 AND deleted_at IS NULL ORDER BY id LIMIT 1) RETURNING id`,
        [id, name, value],
      );
    if ((await part("service_applications")).rows.length === 0) await part("service_databases");
  }
  return { showTimeStamps: value };
}
