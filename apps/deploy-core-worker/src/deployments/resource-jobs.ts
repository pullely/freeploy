// Derived from coollabsio/coolify@91b7e3e:app/Actions/Database/{StartDatabase,RestartDatabase,StopDatabase,
// StartDatabaseProxy,StopDatabaseProxy}.php (dispatch), app/Actions/Service/{StartService,RestartService,StopService,
// DeleteService}.php, app/Jobs/DeleteResourceJob.php (handle for a database and a service, deleteLocalResource) and
// app/Models/Service.php (saveComposeConfigs) (Apache-2.0), modified.
//
// DP-140: the queued jobs of standalone databases and services — StartDatabase / RestartDatabase / StopDatabase /
// StartDatabaseProxy / StopDatabaseProxy, StartService / RestartService / StopService, and DeleteResourceJob for both —
// as instances of the deployment Workflow (DEPLOYMENT_WORKFLOW, workflow.ts), told apart from a deployment and from an
// application job (DP-134) by `resource`. Coolify queues them; here a Workflow runs them, so that an image pull or a
// `docker compose up` that takes minutes never runs inside a request. Where the Workflow and SSH_SESSION are bound
// (stage, prod), /api/v1 queues them; where they are not, the routes keep their 501.
//
// A database's operations are the console's (databases/operations.ts over the start engine), each of the engine's steps
// one step of the Workflow; a service's commands are services/start.ts's. Each read and each write is its own
// transaction, never one held open while a command runs on the server. No step answers a secret: the .env file and
// the compose file are built and written within the step that sends them.
import {
  DATABASE_TABLES,
  deleteDatabase,
  expectResourceStop,
  findDatabaseByUuid,
  findSharedVariableForReference,
  resetServiceApplicationsRestartLimit,
  SERVICE_PART_MORPH_CLASS,
  setServicePartStatus,
  withOrg,
  type DeployMaintenanceServerRow,
  type DeployServiceConfigurationRow,
  type SharedVariableRefScope,
} from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { serviceResourcesContext } from "../handlers/service-configuration.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { withoutEdgeLineBreaks } from "../environment-variables/env-format.js";
import { resolveRealValue, SHARED_VARIABLE_TYPES, sharedVariableReferences, type ResolvedSharedVariable, type SharedVariableType } from "../environment-variables/references.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import { newPublicId } from "../helpers/names.js";
import { ensureContentFilesOnServer, contentFileEchoCommands, instantRemote, type ContentFile } from "../databases/content-files.js";
import {
  deleteDatabaseOnServer,
  performDatabaseAction,
  queuedDatabaseStart,
  runQueuedDatabaseStartStep,
  startDatabaseProxy,
  stopDatabaseProxy,
  type DatabaseServerAccess,
  type QueuedDatabaseStart,
} from "../databases/operations.js";
import { loadDatabaseOperationContext, sqlDatabaseOperationStore, type OrgRun } from "../databases/start-sql.js";
import { holdForRun, sqlReservations, START_OPERATION_SECONDS } from "../databases/operation-reservation.js";
import { serviceParserContext, serviceServerIsFunctional, serviceStatus } from "../services/configuration.js";
import { startServiceDatabaseProxy, stopServiceDatabaseProxy } from "../services/database-proxy.js";
import { escapeshellarg } from "./php.js";
import { parseService } from "../services/parser.js";
import { loadServiceRows, writeServiceRows } from "../services/rows.js";
import {
  SERVICE_START_MESSAGES,
  removeServiceContainersCommand,
  serviceConfigFiles,
  serviceContainerNames,
  serviceContainersInspectCommand,
  serviceNetworkCommands,
  servicePartStatuses,
  serviceProjectMountsCommand,
  serviceStartCommands,
  serviceWorkdir,
  stopServiceContainersCommands,
  type ServiceStartInput,
  type ServiceStartVariable,
} from "../services/start.js";
import type { DeploymentExecutor } from "./engine.js";
import type { DeploymentJobDeps, DeploymentSteps } from "./job.js";
import { sessionExecutor, sudoScript } from "./session-executor.js";
import { loadServerConnection } from "./sql.js";
import { maintenanceServersIfEnabled, syncAfterDelete, syncMaintenancePageIfEnabled } from "../servers/maintenance-sync.js";

/** DeleteResourceJob's options (the API's query: delete_volumes, delete_connected_networks, delete_configurations, docker_cleanup). */
export interface ResourceDeleteOptions {
  deleteVolumes: boolean;
  deleteConnectedNetworks: boolean;
  deleteConfigurations: boolean;
  dockerCleanup: boolean;
}

export interface DatabaseJobParams {
  /** The org's uuid. */
  orgId: string;
  resource: "database";
  job: "start" | "restart" | "stop" | "delete" | "proxy-start" | "proxy-stop";
  /** The database's uuid. */
  uuid: string;
  /** StopDatabase's $dockerCleanup. */
  dockerCleanup: boolean;
  /** DP-196: the token of the request's DatabaseOperationReservation (a start or restart); without one the run takes it. */
  reservation?: string;
  delete?: ResourceDeleteOptions;
}

export interface ServiceJobParams {
  orgId: string;
  resource: "service";
  /** DP-250: proxy-start and proxy-stop are StartDatabaseProxy / StopDatabaseProxy of the service's database `part`. */
  job: "start" | "restart" | "stop" | "delete" | "proxy-start" | "proxy-stop";
  /** The service's uuid. */
  uuid: string;
  /** DP-250: the uuid of the service's database whose TCP proxy a proxy job starts or stops. */
  part?: string;
  /** StartService's $pullLatestImages (the API's start: true; an instant deploy: false; restart: `latest`). */
  pullLatestImages: boolean;
  dockerCleanup: boolean;
  delete?: ResourceDeleteOptions;
}

/** A queued job of a database or a service. */
export type ResourceJobParams = DatabaseJobParams | ServiceJobParams;

/** Whether a Workflow instance's parameters are a resource job's. */
export const isResourceJob = (params: object): params is ResourceJobParams => "resource" in params && "job" in params;

/** What a resource job answers: why it did not do what was asked, if it did not, and what it ended with. */
export interface ResourceJobResult {
  error: string | null;
  status?: string | null;
}

/** What a resource job reaches: a deployment's, and the engine's sleep (replaceable in tests). */
export type ResourceJobDeps = DeploymentJobDeps & {
  sleep?: (seconds: number) => Promise<void>;
  /** DP-181: ScanResourceImagesJob::dispatchAfterStart() after a database's or a service's start; without it, none. */
  scanAfterStart?: (orgId: string, resource: "database" | "service", uuid: string) => Promise<void>;
};

/** dispatchAfterStart(): never blocks or fails the start. */
async function scanAfterStart(steps: DeploymentSteps, deps: ResourceJobDeps, orgId: string, resource: "database" | "service", uuid: string): Promise<void> {
  if (!deps.scanAfterStart) return;
  await steps.do("image scan after start", async () => {
    await deps.scanAfterStart!(orgId, resource, uuid).catch(() => undefined);
    return "ok";
  });
}

/** Coolify's constants.ssh.command_timeout: seconds a command batch on a server may run. */
const SSH_COMMAND_TIMEOUT = 3600;
/** A start's log kept between two steps: its last entries (a Workflow step's answer is bounded). */
const KEPT_LOG_ENTRIES = 200;

/** Freeploy's: the SSH executor and the deployment Workflow are bound (stage, prod). */
export const canRunResourceJobs = (env: Pick<Env, "SSH_SESSION" | "DEPLOYMENT_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** The id of the Workflow instance of a resource job. */
export function resourceJobInstanceId(params: Pick<ResourceJobParams, "resource" | "job" | "uuid">, now: Date = new Date()): string {
  return `${params.resource}-${params.job}-${params.uuid}-${now.getTime().toString(36)}`;
}

/** StartDatabase::dispatch(), StopService::dispatch(), DeleteResourceJob::dispatch(), …: an instance of the deployment Workflow. */
export async function dispatchResourceJob(env: Pick<Env, "DEPLOYMENT_WORKFLOW">, params: ResourceJobParams): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: resourceJobInstanceId(params), params });
}

/** Runs one resource job to its end, each part a step of the Workflow. */
export async function runResourceJob(steps: DeploymentSteps, deps: ResourceJobDeps, params: ResourceJobParams): Promise<ResourceJobResult> {
  return params.resource === "database" ? runDatabaseJob(steps, deps, params) : runServiceJob(steps, deps, params);
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function inOrg<T>(deps: ResourceJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** DP-202: NotifyResourceStoppedJob::expectStop($database) before StopDatabase and RestartDatabase stop its container. */
async function expectDatabaseStop(deps: ResourceJobDeps, orgId: string, uuid: string): Promise<void> {
  await inOrg(deps, orgId, async (tx) => {
    const database = await findDatabaseByUuid(tx, uuid);
    if (database) await expectResourceStop(tx, { type: DATABASE_TABLES[database.engine].morphClass, id: database.id });
  });
}

/** DP-202: expectStop() of each application and database of a service (StartService recreates them, StopService stops them). */
async function expectServicePartsStop(tx: SqlExecutor, parts: ReadonlyArray<{ kind: "application" | "database"; p: { id: string | number } }>): Promise<void> {
  for (const { kind, p } of parts) await expectResourceStop(tx, { type: SERVICE_PART_MORPH_CLASS[kind], id: p.id });
}

// ── databases ───────────────────────────────────────────────────────────────

/** One database's rows and server over one connection to the database, each read and write its own transaction; null when it is gone. */
async function withDatabaseAccess<T>(deps: ResourceJobDeps, orgId: string, uuid: string, fn: (access: DatabaseServerAccess, serverId: string | number | null) => Promise<T>): Promise<T | null> {
  const db = deps.db();
  try {
    const run: OrgRun = (work) => withOrg(db, orgId, work);
    const loaded = await run((tx) => loadDatabaseOperationContext(tx, orgId, deps.secret, uuid));
    if (!loaded) return null;
    const serverId = loaded.target.serverId;
    const connection = serverId === null ? null : await run((tx) => loadServerConnection(tx, orgId, deps.secret, serverId));
    const access: DatabaseServerAccess = {
      context: () => run(async (tx) => (await loadDatabaseOperationContext(tx, orgId, deps.secret, uuid))?.ctx ?? loaded.ctx),
      store: sqlDatabaseOperationStore(run, orgId, deps.secret, loaded.target),
      executor: connection ? sessionExecutor(deps.executorFetch(connection.serverUuid), connection.conn, SSH_COMMAND_TIMEOUT) : null,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    };
    return await fn(access, serverId);
  } finally {
    await db.dispose();
  }
}

/** The state kept between two steps, its log cut to its last entries. */
function kept(progress: QueuedDatabaseStart): QueuedDatabaseStart {
  const activity = progress.state.activity;
  if (!activity || activity.log.length <= KEPT_LOG_ENTRIES) return progress;
  return { ...progress, state: { ...progress.state, activity: { ...activity, log: activity.log.slice(-KEPT_LOG_ENTRIES) } } };
}

async function runDatabaseJob(steps: DeploymentSteps, deps: ResourceJobDeps, params: DatabaseJobParams): Promise<ResourceJobResult> {
  const { orgId, uuid } = params;
  if (params.job === "start" || params.job === "restart") {
    // DP-196: StartDatabase::handle()'s reservation — the request's renewed for the run, else taken now.
    const reservations = sqlReservations((work) => inOrg(deps, orgId, work), orgId);
    const held = JSON.parse(await steps.do(`database ${params.job} reservation`, async () => JSON.stringify(await holdForRun(reservations, uuid, params.reservation, START_OPERATION_SECONDS)))) as { token: string } | { refused: string };
    if ("refused" in held) return { error: held.refused, status: null };
    try {
      return await runDatabaseStartJob(steps, deps, params, params.job);
    } finally {
      await steps.do(`database ${params.job} release`, async () => (await reservations.release(uuid, held.token).catch(() => undefined), "null"));
    }
  }
  return runOtherDatabaseJob(steps, deps, params);
}

async function runDatabaseStartJob(steps: DeploymentSteps, deps: ResourceJobDeps, params: DatabaseJobParams, job: "start" | "restart"): Promise<ResourceJobResult> {
  const { orgId, uuid } = params;
  // StartDatabase / RestartDatabase: RestartDatabase's checks, the start's steps, then StartDatabaseProxy — one step each.
  let progress = queuedDatabaseStart(job);
  for (let n = 1; !progress.done && n <= 12; n++) {
    const before = progress;
    progress = JSON.parse(
      await steps.do(`database ${job} ${n}`, async () => {
        // RestartDatabase: expectStop() before the start script stops the container (after the reservation is held).
        if (job === "restart" && n === 1) await expectDatabaseStop(deps, orgId, uuid);
        return JSON.stringify(kept((await withDatabaseAccess(deps, orgId, uuid, (access) => runQueuedDatabaseStartStep(access, before))) ?? { ...before, done: true }));
      }),
    ) as QueuedDatabaseStart;
  }
  const { state } = progress;
  const error = state.refused ?? state.activity?.error ?? (state.thrown ? state.thrown.message : null) ?? progress.proxy?.error ?? null;
  // executeDatabaseStartCommands(): once the start's commands ran.
  if (state.activity) await scanAfterStart(steps, deps, orgId, "database", uuid);
  return { error, status: state.status };
}

async function runOtherDatabaseJob(steps: DeploymentSteps, deps: ResourceJobDeps, params: DatabaseJobParams): Promise<ResourceJobResult> {
  const { orgId, uuid } = params;
  if (params.job === "stop") {
    return JSON.parse(
      await steps.do("database stop", async () => {
        // StopDatabase: expectStop() before the container is stopped.
        await expectDatabaseStop(deps, orgId, uuid);
        const answer = await withDatabaseAccess(deps, orgId, uuid, async (access, serverId) => {
          const stopped = await performDatabaseAction(access, "stop", params.dockerCleanup);
          // DP-146: StopDatabase's CleanupDocker::dispatchAfterStop($server), once the database is stopped.
          if (params.dockerCleanup && stopped.status === "exited" && serverId !== null) await deps.cleanupAfterStop?.(orgId, String(serverId)).catch(() => undefined);
          return stopped;
        });
        return JSON.stringify({ error: answer?.refused ?? null, status: answer?.status ?? null });
      }),
    ) as ResourceJobResult;
  }
  if (params.job === "proxy-start" || params.job === "proxy-stop") {
    return JSON.parse(
      await steps.do(`database ${params.job}`, async () => {
        try {
          const done = await withDatabaseAccess(deps, orgId, uuid, async (access) => (params.job === "proxy-start" ? (await startDatabaseProxy(access)).disabled : (await stopDatabaseProxy(access), null)));
          return JSON.stringify({ error: done ?? null });
        } catch (e) {
          return JSON.stringify({ error: message(e) });
        }
      }),
    ) as ResourceJobResult;
  }
  // DeleteResourceJob: the server's part, then deleteLocalResource() whatever happened there.
  const options = params.delete ?? { deleteVolumes: true, deleteConnectedNetworks: true, deleteConfigurations: true, dockerCleanup: params.dockerCleanup };
  const cleaned = JSON.parse(
    await steps.do("database cleanup on server", async () => {
      const outcome = await withDatabaseAccess(deps, orgId, uuid, (access) => deleteDatabaseOnServer(access, options));
      return JSON.stringify(outcome ?? { error: null });
    }),
  ) as ResourceJobResult;
  await steps.do("database delete rows", async () =>
    JSON.stringify(
      await inOrg(deps, orgId, async (tx) => {
        const found = await findDatabaseByUuid(tx, uuid);
        return found ? deleteDatabase(tx, found.engine, found.id) : false;
      }),
    ),
  );
  return cleaned;
}

// ── services ────────────────────────────────────────────────────────────────

interface ServiceServer {
  executor: DeploymentExecutor;
  user: string;
}

/** The SSH executor of the service's server, or why there is none. */
async function serviceServer(deps: ResourceJobDeps, tx: SqlExecutor, orgId: string, row: DeployServiceConfigurationRow): Promise<ServiceServer | string> {
  if (!serviceServerIsFunctional(row)) return SERVICE_START_MESSAGES.serverNotFunctional;
  const connection = await loadServerConnection(tx, orgId, deps.secret, row.server_id!);
  if (!connection) return SERVICE_START_MESSAGES.noPrivateKey;
  return { executor: sessionExecutor(deps.executorFetch(connection.serverUuid), connection.conn, SSH_COMMAND_TIMEOUT), user: connection.conn.user };
}

/** The service's variables as its .env file reads them: decrypted, with their shared variable references filled in. */
async function serviceVariables(tx: SqlExecutor, orgId: string, secret: string | undefined, row: DeployServiceConfigurationRow, rows: Array<{ id: number; key: string; value: string | null; is_literal: boolean; is_multiline: boolean; preserve_compose_null: boolean; is_shown_once?: boolean }>): Promise<ServiceStartVariable[]> {
  const sharedCipher = columnCipher(tx, orgId, secret, "shared_environment_variables.value");
  const scopes: Record<SharedVariableType, SharedVariableRefScope | null> = {
    team: { type: "team" },
    project: { type: "project", id: row.project_id },
    environment: { type: "environment", id: row.environment_id },
    server: row.server_id === null ? null : { type: "server", id: row.server_id },
  };
  const shared = new Map<string, ResolvedSharedVariable | null>();
  const out: ServiceStartVariable[] = [];
  for (const variable of rows) {
    const value = variable.value ? withoutEdgeLineBreaks(variable.value) : null;
    for (const reference of sharedVariableReferences(value)) {
      const name = `${reference.type}.${reference.key}`;
      if (shared.has(name)) continue;
      const scope = (SHARED_VARIABLE_TYPES as readonly string[]).includes(reference.type) ? scopes[reference.type as SharedVariableType] : null;
      const sharedRow = scope ? await findSharedVariableForReference(tx, scope, reference.key) : null;
      shared.set(name, sharedRow ? { value: await sharedCipher.decrypt(sharedRow.value), isShownOnce: sharedRow.is_shown_once } : null);
    }
    out.push({
      id: variable.id,
      key: variable.key,
      value,
      realValue: resolveRealValue(value, { find: (type, key) => shared.get(`${type}.${key}`) ?? null }),
      is_literal: variable.is_literal,
      is_multiline: variable.is_multiline,
      is_runtime: true,
      is_buildtime: false,
      is_shown_once: variable.is_shown_once === true,
      referencesLockedSharedVariable: false,
      preserve_compose_null: variable.preserve_compose_null,
    });
  }
  return out;
}

/** What a start sends: the service parsed again and its rows written (StartService's $service->parse()). */
interface PreparedStart {
  /** The service's id (DP-226: its maintenance routes). */
  serviceId: string | number;
  input: ServiceStartInput;
  files: ContentFile[];
  server: ServiceServer;
  secrets: string[];
}

async function prepareServiceStart(deps: ResourceJobDeps, tx: SqlExecutor, params: ServiceJobParams): Promise<PreparedStart | string | null> {
  const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
  const store = ctx.configuration.store;
  const found = await store.find(params.uuid);
  if (!found) return null;
  const server = await serviceServer(deps, tx, params.orgId, found);
  if (typeof server === "string") return server;
  // DP-162: a non-root SSH user starts it with sudo (startService()).
  const loaded = await loadServiceRows(store, found, ctx.configuration.ciphers);
  parseService(loaded.store, serviceParserContext(found));
  await writeServiceRows(store, loaded, ctx.configuration.ciphers);
  // DP-202: Compose recreates the containers, so a status check can find them stopped for a moment: expectStop() of each part.
  await expectServicePartsStop(tx, [
    ...(await store.parts("application", found.id)).map((p) => ({ kind: "application" as const, p })),
    ...(await store.parts("database", found.id)).map((p) => ({ kind: "database" as const, p })),
  ]);
  // $service->applications()->get()->each->resetRestartLimit()
  await resetServiceApplicationsRestartLimit(tx, found.id);
  const row = (await store.find(params.uuid))!;
  const memory = loaded.store;
  const variables = await serviceVariables(tx, params.orgId, deps.secret, row, memory.environmentVariables());
  const input: ServiceStartInput = {
    uuid: row.uuid,
    docker_compose: row.docker_compose,
    docker_compose_raw: row.docker_compose_raw,
    connect_to_docker_network: row.connect_to_docker_network,
    destinationNetwork: row.destination_network ?? "",
    partNames: [...memory.applications(), ...memory.databases()].map((part) => part.name),
    storageNames: memory.persistentVolumes().map((volume) => volume.name),
    variables,
    dockerVersion: row.server_docker_version ?? null,
  };
  const files: ContentFile[] = memory
    .fileVolumes()
    .filter((file) => file.fs_path !== null)
    .map((file) => ({ fs_path: file.fs_path!, mount_path: file.mount_path, content: file.content, is_directory: file.is_directory, is_host_file: file.is_host_file, is_based_on_git: false, chown: null, chmod: null }));
  const secrets = variables.flatMap((v) => [v.value, v.realValue]).filter((v): v is string => typeof v === "string" && v.length >= 4);
  return { serviceId: row.id, input, files, server, secrets };
}

/** The tail of what a failed command printed, without the service's values. */
const failureText = (stderr: string, secrets: string[], exitCode: number): string => redactSensitiveText(stderr.trim().slice(-2000), secrets) || `Command failed with exit code ${exitCode}.`;

/** StartService::handle(): the files, then the command batch (remote_process). */
async function startService(deps: ResourceJobDeps, params: ServiceJobParams, stopBeforeStart: boolean): Promise<ResourceJobResult> {
  let prepared: PreparedStart | string | null;
  try {
    prepared = await inOrg(deps, params.orgId, (tx) => prepareServiceStart(deps, tx, params));
  } catch (e) {
    return { error: message(e) };
  }
  if (prepared === null) return { error: null };
  if (typeof prepared === "string") return { error: prepared };
  const { serviceId, input, files, server, secrets } = prepared;
  const executor = server.executor;
  try {
    // saveComposeConfigs()
    // DP-162: instant_remote_process() with sudo; instant_remote_write_file()'s `sudo tee` (serviceConfigFiles()).
    for (const step of serviceConfigFiles(input, newPublicId(), server.user)) {
      const result = await executor.run(step.input === undefined ? { script: sudoScript(executor, [step.script]) } : step);
      if (result.exitCode !== 0) return { error: failureText(result.stderr, secrets, result.exitCode) };
    }
    const ensured = await ensureContentFilesOnServer(executor, files, serviceWorkdir(input.uuid));
    const projectMounts = stopBeforeStart && !params.pullLatestImages ? "" : ((await instantRemote(executor, [serviceProjectMountsCommand(input.uuid)], false)) ?? "");
    const commands = serviceStartCommands(input, { pullLatestImages: params.pullLatestImages, stopBeforeStart, contentFileEchoes: contentFileEchoCommands(ensured.log), projectMounts, user: server.user });
    // DP-226: `if ($service->is_maintenance_enabled) $service->syncMaintenancePage()` — domains can change with the
    // compose file, so the maintenance routes follow them; a failure is only logged ("Maintenance page update failed
    // while starting service.").
    await inOrg(deps, params.orgId, (tx) => syncMaintenancePageIfEnabled(tx, params.orgId, deps.secret, deps.executorFetch, "service", serviceId));
    // remote_process(): DP-162: with sudo for a non-root SSH user.
    const result = await executor.run({ script: sudoScript(executor, commands) });
    return { error: result.exitCode === 0 ? null : failureText(result.stderr, secrets, result.exitCode) };
  } catch (e) {
    return { error: redactSensitiveText(message(e), secrets) };
  }
}

/** GetContainersStatus for the service: each part's status from its container. Answers whether a health check is still starting. */
async function refreshServiceStatus(deps: ResourceJobDeps, params: ServiceJobParams): Promise<{ status: string | null; starting: boolean }> {
  const read = await inOrg(deps, params.orgId, async (tx) => {
    const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
    const row = await ctx.configuration.store.find(params.uuid);
    if (!row) return null;
    const server = await serviceServer(deps, tx, params.orgId, row);
    const parts = [...(await ctx.configuration.store.parts("application", row.id)).map((p) => ({ kind: "application" as const, p })), ...(await ctx.configuration.store.parts("database", row.id)).map((p) => ({ kind: "database" as const, p }))];
    return { row, server, parts };
  });
  if (!read || typeof read.server === "string") return { status: null, starting: false };
  const names = read.parts.map(({ p }) => p.name);
  const output = names.length ? ((await instantRemote(read.server.executor, [serviceContainersInspectCommand(serviceContainerNames({ uuid: read.row.uuid, partNames: names }))], false)) ?? "") : "";
  const statuses = servicePartStatuses(output, read.row.uuid, names);
  let starting = false;
  await inOrg(deps, params.orgId, async (tx) => {
    for (const { kind, p } of read.parts) {
      const found = statuses.get(p.name)!;
      if (found.healthStarting) starting = true;
      if (found.status !== p.status || found.seen) await setServicePartStatus(tx, kind, read.row.id, p.id, found.status, found.seen);
    }
  });
  return { status: serviceStatus(read.parts.map(({ p }) => ({ ...p, status: statuses.get(p.name)!.status }))), starting };
}

/** StopService::handle($service, $deleteConnectedNetworks, $dockerCleanup) */
async function stopService(deps: ResourceJobDeps, params: ServiceJobParams, deleteConnectedNetworks: boolean): Promise<ResourceJobResult> {
  try {
    const read = await inOrg(deps, params.orgId, async (tx) => {
      const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
      const row = await ctx.configuration.store.find(params.uuid);
      if (!row) return null;
      const parts = [...(await ctx.configuration.store.parts("application", row.id)).map((p) => ({ kind: "application" as const, p })), ...(await ctx.configuration.store.parts("database", row.id)).map((p) => ({ kind: "database" as const, p }))];
      return { row, parts, server: await serviceServer(deps, tx, params.orgId, row) };
    });
    if (!read) return { error: null };
    if (typeof read.server === "string") return { error: read.server };
    // DP-202: StopService — expectStop() of each application and database, then the stop.
    await inOrg(deps, params.orgId, (tx) => expectServicePartsStop(tx, read.parts));
    const containers = serviceContainerNames({ uuid: read.row.uuid, partNames: read.parts.map(({ p }) => p.name) });
    if (containers.length) await instantRemote(read.server.executor, stopServiceContainersCommands(containers, read.row.server_docker_version ?? null), false);
    await inOrg(deps, params.orgId, async (tx) => {
      for (const { kind, p } of read.parts) await setServicePartStatus(tx, kind, read.row.id, p.id, "exited", false);
      await resetServiceApplicationsRestartLimit(tx, read.row.id);
    });
    if (deleteConnectedNetworks) for (const commands of serviceNetworkCommands(read.row.uuid)) await instantRemote(read.server.executor, commands, false);
    return { error: null, status: "exited" };
  } catch (e) {
    return { error: message(e) };
  }
}

/** DeleteService::cleanupRemote() */
async function cleanupServiceOnServer(deps: ResourceJobDeps, params: ServiceJobParams, options: ResourceDeleteOptions): Promise<ResourceJobResult> {
  try {
    const read = await inOrg(deps, params.orgId, async (tx) => {
      const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
      const row = await ctx.configuration.store.find(params.uuid);
      if (!row) return null;
      return { row, volumes: await ctx.configuration.store.volumes(row.id), server: await serviceServer(deps, tx, params.orgId, row) };
    });
    if (!read) return { error: null };
    if (typeof read.server === "string") return { error: read.server === SERVICE_START_MESSAGES.serverNotFunctional ? "Server is not functional." : read.server };
    const executor = read.server.executor;
    await instantRemote(executor, [removeServiceContainersCommand(read.row.uuid)]);
    const failed: string[] = [];
    if (options.deleteVolumes) {
      for (const volume of read.volumes) {
        try {
          await instantRemote(executor, [`docker volume rm -f ${escapeshellarg(volume.name)}`]);
        } catch (e) {
          failed.push(`${volume.name} (${message(e)})`);
        }
      }
    }
    if (options.deleteConnectedNetworks) for (const commands of serviceNetworkCommands(read.row.uuid)) await instantRemote(executor, commands, false);
    // The configuration directory holds the .env file with plaintext secrets: removed also when a volume was not.
    const workdir = serviceWorkdir(read.row.uuid);
    if (options.deleteConfigurations && workdir.endsWith(read.row.uuid)) await instantRemote(executor, [`rm -rf ${workdir}`], false);
    return { error: failed.length ? `Could not remove these volumes: ${failed.join(", ")}` : null };
  } catch (e) {
    return { error: message(e) };
  }
}

/**
 * DP-250: StartDatabaseProxy::dispatch() / StopDatabaseProxy::dispatch() of a ServiceDatabase (`params.part`) on its
 * service's server. A taken port makes the part private again, tells the team (ContainerRestarted) and answers
 * StartDatabaseProxy's message as the error.
 */
async function serviceDatabaseProxyJob(deps: ResourceJobDeps, params: ServiceJobParams): Promise<ResourceJobResult> {
  try {
    const read = await inOrg(deps, params.orgId, async (tx) => {
      const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
      const row = await ctx.configuration.store.find(params.uuid);
      if (!row) return null;
      const part = (await ctx.configuration.store.parts("database", row.id)).find((p) => p.uuid === params.part);
      if (!part) return null;
      const custom = await tx.execute<{ custom_type: string | null }>("SELECT custom_type FROM deploy.service_databases WHERE id = $1", [part.id]);
      return { row, part, customType: custom.rows[0]?.custom_type ?? null, server: await serviceServer(deps, tx, params.orgId, row) };
    });
    if (!read) return { error: null };
    if (typeof read.server === "string") return { error: read.server };
    if (params.job === "proxy-stop") {
      await stopServiceDatabaseProxy(read.server.executor, read.part.uuid);
      return { error: null };
    }
    const target = { uuid: read.part.uuid, name: read.part.name, image: read.part.image, customType: read.customType, publicPort: read.part.public_port, publicPortTimeout: read.part.public_port_timeout, serviceUuid: read.row.uuid };
    const disabled = await startServiceDatabaseProxy(read.server.executor, target, () =>
      inOrg(deps, params.orgId, async (tx) => void (await serviceResourcesContext(tx, params.orgId, deps.secret).configuration.store.update("database", read.row.id, read.part.id, { is_public: false }))),
    );
    // $team?->notify(new ContainerRestarted(<the message>, $server)): never fails the job.
    if (disabled !== null) await deps.notify?.(params.orgId, { class: "ContainerRestarted", input: { name: disabled, server: { uuid: read.row.server_uuid ?? "", name: read.row.server_name ?? "" }, url: null } }).catch(() => undefined);
    return { error: disabled };
  } catch (e) {
    return { error: message(e) };
  }
}

async function runServiceJob(steps: DeploymentSteps, deps: ResourceJobDeps, params: ServiceJobParams): Promise<ResourceJobResult> {
  const json = async (name: string, fn: () => Promise<ResourceJobResult>): Promise<ResourceJobResult> => JSON.parse(await steps.do(name, async () => JSON.stringify(await fn()))) as ResourceJobResult;
  if (params.job === "proxy-start" || params.job === "proxy-stop") return json(`service database ${params.job}`, () => serviceDatabaseProxyJob(deps, params));
  if (params.job === "start" || params.job === "restart") {
    // RestartService: StartService with stopBeforeStart.
    const started = await json(`service ${params.job}`, () => startService(deps, params, params.job === "restart"));
    // StartService: dispatchAfterStart() after remote_process() (here: once the start answered without an error).
    if (started.error === null) await scanAfterStart(steps, deps, params.orgId, "service", params.uuid);
    // ServiceStartFinished: the parts' statuses from their containers, again while a health check is starting.
    let status: string | null = null;
    for (let n = 1; n <= 6; n++) {
      const read = JSON.parse(await steps.do(`service status ${n}`, async () => JSON.stringify(await refreshServiceStatus(deps, params)))) as { status: string | null; starting: boolean };
      status = read.status;
      if (!read.starting) break;
      await steps.sleep(`service status wait ${n}`, 5);
    }
    return { error: started.error, status };
  }
  if (params.job === "stop") {
    return json("service stop", async () => {
      const stopped = await stopService(deps, params, false);
      // DP-146: StopService's CleanupDocker::dispatchAfterStop($server).
      if (params.dockerCleanup && stopped.error === null && stopped.status === "exited") {
        const serverId = await inOrg(deps, params.orgId, async (tx) => (await serviceResourcesContext(tx, params.orgId, deps.secret).configuration.store.find(params.uuid))?.server_id ?? null);
        if (serverId !== null) await deps.cleanupAfterStop?.(params.orgId, String(serverId)).catch(() => undefined);
      }
      return stopped;
    });
  }
  // DeleteResourceJob: StopService, DeleteService::cleanupRemote(), then deleteLocal() whatever happened on the server.
  const options = params.delete ?? { deleteVolumes: true, deleteConnectedNetworks: true, deleteConfigurations: true, dockerCleanup: params.dockerCleanup };
  const stopped = await json("service stop", () => stopService(deps, params, options.deleteConnectedNetworks));
  const cleaned = await json("service cleanup on server", () => cleanupServiceOnServer(deps, params, options));
  await steps.do("service delete rows", async () => {
    // DP-226: $maintenanceServers, read before deleteLocalResource().
    let maintenance: DeployMaintenanceServerRow[] | null = null;
    const deleted = await inOrg(deps, params.orgId, async (tx) => {
      const ctx = serviceResourcesContext(tx, params.orgId, deps.secret);
      const row = await ctx.configuration.store.find(params.uuid);
      if (!row) return false;
      maintenance = await maintenanceServersIfEnabled(tx, "service", row.id).catch(() => null);
      return ctx.deleteService(row.id);
    });
    await syncAfterDelete(deps, params.orgId, maintenance);
    return JSON.stringify(deleted);
  });
  return { error: stopped.error ?? cleaned.error };
}
