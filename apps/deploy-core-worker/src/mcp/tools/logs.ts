// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/GetLogs.php, app/Mcp/Concerns/ResolvesResource.php
// (resolveTeamLogResource, normalizeMcpLogLines) and bootstrap/helpers/docker.php (getContainerStatus, normalizeLogLines,
// parseLogTimestampFlag) (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-databases-services): get_logs, the recent container logs of an application, a standalone
// database, a service or a service's part, redacted with the resource's secrets. What Coolify checks from the database
// (the status, the server, its reachability) answers first; then the containers are read over the server's SSH remote.
// Freeploy's one difference: a worker without the SSH executor fails the read as log_fetch_failed, with its own message.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { ApiRow } from "@saas/db/deploy";
import { phpObject, type McpAction, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { applicationStatus } from "../../api-v1/applications.js";
import { findApiDatabase, logSecrets } from "../../api-v1/databases.js";
import { applicationSecrets, serviceSecrets } from "../../api-v1/resource-logs.js";
import { serviceStatusOf } from "../../api-v1/services.js";
import { needsExecutor } from "../../applications/resources.js";
import { currentApplicationContainers } from "../../applications/stop.js";
import { databaseStatus } from "../../databases/service.js";
import type { LogRedactionSecrets } from "../../deployments/runtime-env.js";
import { redactSensitiveText } from "../../helpers/remote-process.js";
import { containerData, getContainerLogs, normalizeLogLines, type ContainerRemote } from "../../servers/container-logs.js";
import type { NativeTool, NativeToolContext } from "../native.js";
import { filterBool } from "./deployments.js";

const SWARM_DOCKER = "App\\Models\\SwarmDocker";
/** ResolvesResource::$logResourceTypes */
const LOG_RESOURCE_TYPES = ["application", "database", "service", "service_application", "service_database"] as const;
type LogResourceType = (typeof LOG_RESOURCE_TYPES)[number];

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });

/** The value as PHP's string conversion gives it to filter_var(); null where filter_var() fails for any type. */
function phpScalarString(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "1" : "";
  if (typeof v === "number") return Number.isInteger(v) ? String(v) : Number.isFinite(v) ? String(v) : null;
  return null;
}

/** ResolvesResource::normalizeMcpLogLines(): normalizeLogLines($lines, 100, 500), and 100 for 'all' or anything not positive. */
export function normalizeMcpLogLines(raw: unknown): number {
  const lines = normalizeLogLines(phpScalarString(raw), 100, 500);
  return typeof lines === "number" && lines > 0 ? lines : 100;
}

/** A resource get_logs resolved: its row, the server meta's server, and what its status reads. */
interface LogResource {
  type: LogResourceType;
  row: ApiRow;
  status: unknown;
  /** The server `resolveServerMeta()` reads, with its settings. */
  server: ApiRow | null;
  settings: ApiRow | undefined;
  /** The parent service of a service part. */
  service?: ApiRow | null;
  /** The database's engine row, for its secrets. */
  database?: Awaited<ReturnType<typeof findApiDatabase>>;
}

async function serverWithSettings(tx: SqlExecutor, serverId: unknown): Promise<{ server: ApiRow | null; settings: ApiRow | undefined }> {
  const rows = rowsOf(tx);
  const server = serverId === null || serverId === undefined ? null : ((await rows("servers", "t.deleted_at IS NULL AND t.id = $1", [serverId]))[0] ?? null);
  const settings = server ? (await rows("server_settings", "t.server_id = $1", [rowValue(server, "id")]))[0] : undefined;
  return { server, settings };
}

/** $resource->destination?->server */
async function destinationServer(tx: SqlExecutor, row: ApiRow) {
  const table = rowValue(row, "destination_type") === SWARM_DOCKER ? "swarm_dockers" : "standalone_dockers";
  const destination = (await rowsOf(tx)(table, "t.id = $1", [rowValue(row, "destination_id")]))[0];
  return serverWithSettings(tx, destination ? rowValue(destination, "server_id") : null);
}

/** Service::whereRelation('environment.project.team', …)->where('uuid')->first() */
async function teamService(tx: SqlExecutor, where: string, params: unknown[]): Promise<ApiRow | null> {
  return (await rowsOf(tx)("services", `t.deleted_at IS NULL AND t.environment_id IN (SELECT e.id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id) AND ${where}`, params))[0] ?? null;
}

/** ResolvesResource::resolveTeamLogResource(), with the status and the server each branch of GetLogs reads. */
async function resolveLogResource(tx: SqlExecutor, type: LogResourceType, uuid: string, parentUuid: string | null): Promise<LogResource | null> {
  const rows = rowsOf(tx);
  if (type === "application") {
    const row = (await rows("applications", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0];
    if (!row) return null;
    return { type, row, status: await applicationStatus(rows, row), ...(await destinationServer(tx, row)) };
  }
  if (type === "database") {
    const database = await findApiDatabase(tx, uuid);
    if (!database) return null;
    return { type, row: database.row, database, status: databaseStatus(rowValue(database.row, "status") as string | null), ...(await destinationServer(tx, database.row)) };
  }
  if (type === "service") {
    const row = await teamService(tx, "t.uuid = $1", [uuid]);
    if (!row) return null;
    return { type, row, status: await serviceStatusOf(rows, rowValue(row, "id")), ...(await serverWithSettings(tx, rowValue(row, "server_id"))) };
  }
  // ServiceApplication|ServiceDatabase::ownedByCurrentTeamAPI($teamId)->where('uuid'), the parent when given, by name.
  const table = type === "service_application" ? "service_applications" : "service_databases";
  const params: unknown[] = [uuid];
  let parent = "";
  if (parentUuid !== null && parentUuid !== "") {
    params.push(parentUuid);
    parent = " AND s.uuid = $2";
  }
  const found = (
    await tx.execute<{ id: string }>(
      `SELECT t.id FROM deploy.${table} t JOIN deploy.services s ON s.id = t.service_id AND s.deleted_at IS NULL
         JOIN deploy.environments e ON e.id = s.environment_id JOIN deploy.projects p ON p.id = e.project_id
        WHERE t.deleted_at IS NULL AND t.uuid = $1${parent} ORDER BY t.name LIMIT 1`,
      params,
    )
  ).rows[0];
  if (!found) return null;
  const row = (await rows(table, "t.id = $1", [found.id]))[0]!;
  // $resource->service: the relation, which skips a deleted service (null).
  const service = (await rows("services", "t.deleted_at IS NULL AND t.id = $1", [rowValue(row, "service_id")]))[0] ?? null;
  return { type, row, service, status: rowValue(row, "status") ?? null, ...(service ? await serverWithSettings(tx, rowValue(service, "server_id")) : { server: null, settings: undefined }) };
}

interface ServerMeta {
  uuid: unknown;
  name: unknown;
  is_reachable: boolean | null;
}

/** GetLogs::resolveServerMeta() */
function serverMeta(r: LogResource): ServerMeta | null {
  if (!r.server) return null;
  const reachable = r.settings ? rowValue(r.settings, "is_reachable") : null;
  return { uuid: rowValue(r.server, "uuid"), name: rowValue(r.server, "name"), is_reachable: typeof reachable === "boolean" ? reachable : null };
}

/** GetLogs::failurePayload(): the reason, and the follow-ups that need no server, kept to the tools the token sees. */
function failurePayload(c: NativeToolContext, reason: string, message: string, type: LogResourceType, uuid: string, status: unknown, server: ServerMeta | null): Record<string, unknown> {
  let next: McpAction[] = [
    { tool: "list_unhealthy_resources", args: phpObject({}), hint: "See all unhealthy resources" },
    { tool: "list_deployments", args: type === "application" ? { application_uuid: uuid } : phpObject({}), hint: "Check deploy history" },
  ];
  if (type === "application") {
    next.push({ tool: "get_application", args: { uuid }, hint: "Refresh application status" });
    next.push({ tool: "get_deployment", args: { uuid: "{deployment_uuid}", include_log_summary: true }, hint: "If a failed deploy exists, use its UUID" });
    next.push({ tool: "control", args: { resource: "application", action: "start", uuid }, hint: "Start/deploy if token has deploy ability" });
  } else if (type === "database") {
    next.push({ tool: "get_database", args: { uuid }, hint: "Refresh database status" });
    next.push({ tool: "control", args: { resource: "database", action: "start", uuid }, hint: "Start if token has deploy ability" });
  } else if (type === "service") {
    next.push({ tool: "get_service", args: { uuid }, hint: "Refresh service status" });
    next.push({ tool: "control", args: { resource: "service", action: "start", uuid }, hint: "Start if token has deploy ability" });
  }
  // onlyVisibleTools()
  const visible = c.visibleTools;
  if (visible) next = next.filter((a) => visible.has(a.tool));
  return { ok: false, reason, message, resource: type, uuid, status, server, next_tools: next };
}

/** GetLogs::preflightFailure(): a status that is not running (from the database alone), then no server, then unreachable. */
function preflightFailure(c: NativeToolContext, r: LogResource, uuid: string): Record<string, unknown> | null {
  const status = r.status;
  const meta = serverMeta(r);
  if (typeof status === "string" && status !== "" && !status.toLowerCase().startsWith("running")) {
    return failurePayload(c, "not_running", "Resource is not running; live container logs are unavailable.", r.type, uuid, status, meta);
  }
  if (meta === null) return failurePayload(c, "no_server", "Resource has no server destination; cannot fetch logs.", r.type, uuid, status, null);
  if (meta.is_reachable === false) return failurePayload(c, "server_unreachable", "Destination server is not reachable from Coolify; cannot fetch live logs.", r.type, uuid, status, meta);
  return null;
}

class MultipleContainers extends Error {
  constructor(
    message: string,
    readonly choices: Array<{ resource: string; uuid: unknown; name: unknown }>,
  ) {
    super(message);
  }
}

/** Server::isSwarm() */
const isSwarm = (settings: ApiRow | undefined): boolean => Boolean(settings && (rowValue(settings, "is_swarm_manager") === true || rowValue(settings, "is_swarm_worker") === true));

/** getContainerStatus($server, $container): 'exited' without an answer; a Swarm service's replicas; else State.Status. */
async function containerStatus(remote: ContainerRemote, swarm: boolean, container: string): Promise<string> {
  const data = await containerData(remote, swarm, container);
  if (!data) return "exited";
  if (swarm) {
    // explode('/', $replicas) and two (int) casts: a missing part is 0.
    const [active, total] = String(data.Replicas ?? "").split("/");
    const int = (s: string | undefined) => Number.parseInt((s ?? "").trim(), 10) || 0;
    return int(active) === int(total) ? "running" : "starting";
  }
  const state = data.State;
  const status = state && typeof state === "object" ? (state as Record<string, unknown>).Status : undefined;
  return status === undefined || status === null ? "exited" : String(status);
}

/** GetLogs::fetchLogs() */
async function fetchLogs(tx: SqlExecutor, c: NativeToolContext, r: LogResource, lines: number, showTimestamps: boolean): Promise<string> {
  const swarm = isSwarm(r.settings);
  let ssh: ContainerRemote | null = null;
  // instant_remote_process() on the server: Freeploy's SSH executor, which a worker may not have.
  const remote = async (): Promise<ContainerRemote> => {
    if (ssh) return ssh;
    const server = (await c.serverSettings(tx).remote?.(rowValue(r.server!, "id") as string | number)) ?? null;
    if (!server) throw new Error(needsExecutor("Reading the container logs"));
    ssh = (commands, throwError, timeout) => server.run(commands, throwError, timeout);
    return ssh;
  };
  if (r.type === "application") {
    if (!r.server) throw new Error("Application has no server destination.");
    // getCurrentApplicationContainerStatus(): none on a Swarm server.
    const containers = swarm ? [] : await currentApplicationContainers(await remote(), String(rowValue(r.row, "uuid")), false, null);
    if (containers.length === 0) throw new Error("Application has no running containers.");
    const container = containers[0]!;
    if ((await containerStatus(await remote(), swarm, String(container.Names ?? ""))) !== "running") throw new Error("Application container is not running.");
    return getContainerLogs(await remote(), swarm, String(container.ID ?? ""), lines, showTimestamps);
  }
  if (r.type === "database") {
    if (!r.server) throw new Error("Database has no server destination.");
    const uuid = String(rowValue(r.row, "uuid"));
    if ((await containerStatus(await remote(), swarm, uuid)) !== "running") throw new Error("Database is not running.");
    return getContainerLogs(await remote(), swarm, uuid, lines, showTimestamps);
  }
  if (r.type === "service") {
    if (!r.server) throw new Error("Service has no server.");
    const parts = async (table: string) =>
      (await tx.execute<{ uuid: string; name: string }>(`SELECT uuid, name FROM deploy.${table} WHERE service_id = $1 AND deleted_at IS NULL ORDER BY id`, [rowValue(r.row, "id")])).rows;
    const apps = await parts("service_applications");
    const dbs = await parts("service_databases");
    const total = apps.length + dbs.length;
    if (total === 0) throw new Error("Service has no containers.");
    if (total > 1) {
      throw new MultipleContainers("Service has multiple containers. Call get_logs with resource=service_application or service_database and the child uuid.", [
        ...apps.map((a) => ({ resource: "service_application", uuid: a.uuid, name: a.name })),
        ...dbs.map((d) => ({ resource: "service_database", uuid: d.uuid, name: d.name })),
      ]);
    }
    const child = apps[0] ?? dbs[0]!;
    const name = `${child.name}-${String(rowValue(r.row, "uuid"))}`;
    if ((await containerStatus(await remote(), swarm, name)) !== "running") throw new Error("Service container is not running.");
    return getContainerLogs(await remote(), swarm, name, lines, showTimestamps);
  }
  if (!r.server || !r.service) throw new Error("Service child has no server.");
  const name = `${String(rowValue(r.row, "name"))}-${String(rowValue(r.service, "uuid"))}`;
  if ((await containerStatus(await remote(), swarm, name)) !== "running") throw new Error("Container is not running.");
  return getContainerLogs(await remote(), swarm, name, lines, showTimestamps);
}

/** GetLogs::logRedactionSecrets(): a service part's are its service's. */
async function logRedactionSecrets(tx: SqlExecutor, c: NativeToolContext, r: LogResource): Promise<LogRedactionSecrets> {
  const ctx = { orgId: c.orgId, env: c.env };
  if (r.type === "application") return applicationSecrets(tx, ctx, r.row, false);
  if (r.type === "database") return logSecrets(tx, ctx, r.database!);
  const service = r.type === "service" ? r.row : r.service;
  return service ? serviceSecrets(tx, ctx, service) : { known: [], locked: [] };
}

/** GetLogs::handle(), after ensureAbility('read:sensitive') at the edge. */
export const getLogs: NativeTool = async (tx, c, args) => {
  const { resource: type, uuid, parent_uuid: parentUuid } = args;
  if (typeof type !== "string" || !(LOG_RESOURCE_TYPES as readonly string[]).includes(type)) {
    return fail("resource must be one of: application, database, service, service_application, service_database.");
  }
  if (typeof uuid !== "string" || uuid === "") return fail("uuid argument is required.");
  const resourceType = type as LogResourceType;
  const r = await resolveLogResource(tx, resourceType, uuid, typeof parentUuid === "string" ? parentUuid : null);
  if (!r) {
    const label = resourceType.replace(/_/g, " ");
    return fail(`${label.charAt(0).toUpperCase()}${label.slice(1)} [${uuid}] not found.`, { resource_uuid: uuid });
  }
  const lines = normalizeMcpLogLines(args.lines);
  const showTimestamps = filterBool(args.show_timestamps);

  const failure = preflightFailure(c, r, uuid);
  if (failure !== null) return { ok: true, data: failure, context: { resource_uuid: uuid, outcome: "unavailable" } };

  const secrets = await logRedactionSecrets(tx, c, r);
  const redact = (text: string) => redactSensitiveText(text, secrets.known, secrets.locked);
  let logs: string;
  try {
    logs = redact(await fetchLogs(tx, c, r, lines, showTimestamps));
  } catch (e) {
    const message = redact(e instanceof Error ? e.message : String(e));
    if (e instanceof MultipleContainers) {
      const payload = failurePayload(c, "multiple_containers", message, resourceType, uuid, r.status, serverMeta(r));
      payload.choices = e.choices;
      return { ok: true, data: payload, context: { resource_uuid: uuid, outcome: "multiple_containers" } };
    }
    return { ok: true, data: failurePayload(c, "log_fetch_failed", message, resourceType, uuid, r.status, serverMeta(r)), context: { resource_uuid: uuid, outcome: "error" } };
  }
  return { ok: true, data: { ok: true, resource: resourceType, uuid, lines, logs, redacted: true }, context: { resource_uuid: uuid } };
};

export const LOG_TOOLS: Record<string, NativeTool> = { get_logs: getLogs };
