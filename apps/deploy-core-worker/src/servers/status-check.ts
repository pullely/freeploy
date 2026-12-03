// Derived from coollabsio/coolify@91b7e3e:app/Jobs/{ServerConnectionCheckJob,ServerCheckJob,NotifyResourceStoppedJob}.php,
// app/Actions/Docker/GetContainersStatus.php, app/Services/RestartCountTracker.php, app/Models/Server.php
// (getContainers, isReachableChanged, sendReachableNotification, sendUnreachableNotification, markResourcesAsExited),
// app/Listeners/ServerReachabilityChangedListener (isReachableChanged) and bootstrap/helpers/docker.php
// (containerOwnerUuid, resolveContainerOwner, resolveServiceContainerOwner, isContainerOfType), and for the restart limit
// app/Traits/HasRestartLimit.php (trackRestartCount), app/Actions/Application/StopApplication.php and
// app/Actions/Service/StopServiceApplication.php (Apache-2.0), modified.
//
// DP-142: the scheduled status check of one server — Coolify's ServerConnectionCheckJob, ServerCheckJob with
// GetContainersStatus, and NotifyResourceStoppedJob, as one instance of the server's Workflow ("check", started by the
// cron, servers/monitoring.ts). One SSH batch reads the server: whether Docker answers, then every container's name,
// State, labels and RestartCount. Then, in the server's org only (withOrg):
//
//   - reachability: a batch that cannot connect counts a failed check (unreachable_count); at UNREACHABLE_THRESHOLD
//     the server is not reachable nor usable, its resources are marked exited, and its team gets Unreachable once
//     (the NotificationThrottle row); a server that answers again is reachable, its count back to 0, and gets
//     Reachable when Unreachable was sent. An error of Freeploy's own (the executor's container, the database) says
//     nothing about the server and changes nothing.
//   - statuses: each application (DP-207: one on several servers by ComplexStatusCheck, on each of them), preview (DP-143), standalone database and service part
//     on the server gets the status its containers give (ContainerStatusAggregator, containers-status.ts), its
//     restart count tracked (RestartCountTracker), or exited when it has no container — unless the server has no
//     container at all (the query may have failed).
//   - DP-147: an application or a service application whose containers restarted max_restart_count times (when it
//     has a limit) has restart_limit_reached claimed, is stopped — its containers kept, its counters kept — and its
//     team gets RestartLimitReached once; an application is stopped again while a container still runs. A deployment
//     or a manual start or stop resets the counters.
//   - a resource that was up and is exited now is checked again after CONFIRMATION_DELAY_SECONDS (a Workflow sleep):
//     still exited, not deploying and not stopped by its restart limit, its team gets StatusChanged — at most once in
//     STATUS_CHANGED_THROTTLE_MINUTES. A stop that Freeploy runs sets the status itself, so it is no change here.
//
// DP-183: on a Swarm manager the "containers" are its services, as Server::getContainers() reads them — `docker service
// inspect` (name and Spec.Labels) and `docker service ls`'s replicas ("running:healthy" when every replica runs, else
// "starting:unhealthy"), no restart count — and an application's service is named by its coolify.serviceName,
// coolify.name or stack namespace (GetContainersStatus's Swarm fallback). A Swarm worker is not read (ServerCheckJob).
//
// DP-208: the TCP proxy of each public standalone database the read found a container of (database-proxy-check.ts): on a
// Swarm manager the service `coolify-proxy_<uuid>`, elsewhere the container `<uuid>-proxy` with its configuration version;
// a missing, outdated or orphaned one is started or stopped by the database's proxy job.
//
// Each read and each write is its own transaction; no step answers a secret.
import {
  claimNotificationThrottle,
  claimRestartLimit,
  findDeploymentApplicationById,
  updateApplicationDeploymentState,
  findMonitoredResource,
  findMonitoredServer,
  incrementServerUnreachableCount,
  listServerMonitoredResources,
  markServerResourcesExited,
  notificationThrottleSent,
  releaseNotificationThrottle,
  resourceStopExpected,
  setServerReachability,
  updateMonitoredResource,
  withOrg,
  type MonitoredResourceChanges,
  type MonitoredResourceRow,
  type MonitoredServerRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { execBatch, instantRemoteProcess, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { stopApplication, type InstantRemote } from "../applications/stop.js";
import { runComplexStatusCheck } from "../deployments/application-jobs.js";
import { databaseProxyActions, type DatabaseProxyAction } from "./database-proxy-check.js";
import { escapeshellarg } from "../deployments/php.js";
import { isNonRootUser } from "../helpers/sudo.js";
import { aggregateForCompose, applicationContainerName, containerStatus, ownsContainer, swarmServicesFrom, swarmServicesScript } from "../deployments/containers-status.js";
import { loadServerConnection } from "../deployments/sql.js";
import { buildNotification } from "../notifications/payloads.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification, ResourceData } from "../notifications/notification.js";

/** ServerConnectionCheckJob::UNREACHABLE_THRESHOLD: failed checks in a row before the server is unreachable. */
export const UNREACHABLE_THRESHOLD = 2;
/** NotifyResourceStoppedJob::CONFIRMATION_DELAY_SECONDS */
export const CONFIRMATION_DELAY_SECONDS = 120;
/** StatusChanged::throttleIntervalMinutes() */
export const STATUS_CHANGED_THROTTLE_MINUTES = 15;
/** ServerCheckJob::$timeout: seconds the batch may run. */
export const CHECK_TIMEOUT_SECONDS = 60;

const SERVER_MORPH_CLASS = "App\\Models\\Server";
const UNREACHABLE_NOTIFICATION = "App\\Notifications\\Server\\Unreachable";
const STATUS_CHANGED_NOTIFICATION = "App\\Notifications\\Application\\StatusChanged";

// ── the server's containers ─────────────────────────────────────────────────

/** What a container's inspect is read for. */
const CONTAINER_FORMAT = '{"Name":{{json .Name}},"State":{{json .State}},"Labels":{{json .Config.Labels}},"RestartCount":{{json .RestartCount}}}';
const DOCKER_UNAVAILABLE = "docker_unavailable";
const SERVER_CONTAINERS = "server_containers=";

/**
 * ServerConnectionCheckJob::checkDockerAvailability() and Server::getContainers(): whether Docker answers, then every
 * container of the server inspected once (a container removed meanwhile is left out).
 */
export function serverContainersScript(swarm = false): string {
  if (swarm) {
    // DP-183: Server::getContainers() of a Swarm manager — every service inspected (its name and labels), then each
    // service's replicas from `docker service ls`.
    return [`if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then echo ${DOCKER_UNAVAILABLE}; exit 0; fi`, swarmServicesScript()].join("\n");
  }
  return [
    `if ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then echo ${DOCKER_UNAVAILABLE}; exit 0; fi`,
    `ids=$(docker ps -aq)`,
    `echo "${SERVER_CONTAINERS}$(printf '%s\\n' "$ids" | grep -c .)"`,
    `if [ -n "$ids" ]; then docker inspect --format '${CONTAINER_FORMAT}' $ids 2>/dev/null || true; fi`,
  ].join("\n");
}

type Labels = Record<string, unknown>;
type State = Parameters<typeof containerStatus>[0];

export interface ServerContainer {
  name: string;
  state: State;
  labels: Labels;
  restartCount: number;
  /** DP-183: a Swarm service (Spec.Labels, its State from its replicas). */
  swarm?: boolean;
}

export type ServerContainers = { dockerAvailable: false } | { dockerAvailable: true; containers: ServerContainer[] };

/** The batch's output as containers. */
export function parseServerContainers(stdout: string): ServerContainers {
  const containers: ServerContainer[] = [];
  const swarmLines: string[] = [];
  for (const line of stdout.split("\n")) {
    const text = line.trim();
    if (text === DOCKER_UNAVAILABLE) return { dockerAvailable: false };
    if (text === "" || text.startsWith(SERVER_CONTAINERS)) continue;
    try {
      const c = JSON.parse(text) as { Name?: unknown; State?: State | null; Labels?: Labels | null; RestartCount?: unknown };
      if (!c || typeof c !== "object") continue;
      // DP-183: a Swarm service's line, or its replicas'.
      if ("Service" in c || "ReplicasOf" in c) swarmLines.push(text);
      else containers.push({ name: String(c.Name ?? "").replace(/^\//, ""), state: c.State ?? {}, labels: c.Labels ?? {}, restartCount: Number(c.RestartCount ?? 0) || 0 });
    } catch {
      // A line that is not a container's is none.
    }
  }
  for (const s of swarmServicesFrom(swarmLines)) containers.push({ name: s.name, state: s.state, labels: s.labels, restartCount: 0, swarm: true });
  return { dockerAvailable: true, containers };
}

// ── GetContainersStatus ─────────────────────────────────────────────────────

/** Laravel's filled() of a label's value. */
const filled = (value: unknown): boolean => value !== null && value !== undefined && String(value).trim() !== "";
const truthy = (value: unknown): boolean => ["1", "true", "on", "yes"].includes(String(value ?? "").toLowerCase());

/** isContainerOfType() */
const isContainerOfType = (labels: Labels, type: "application" | "service"): boolean => filled(labels[`coolify.${type}Uuid`]) || filled(labels[`coolify.${type}Id`]);

/** containerOwnerUuid() */
function containerOwnerUuid(labels: Labels, type: "application" | "service"): string | null {
  if (filled(labels[`coolify.${type}Uuid`])) return String(labels[`coolify.${type}Uuid`]);
  if (!(`coolify.${type}Id` in labels)) return null;
  const legacy = labels["com.docker.compose.project"] ?? labels["com.docker.stack.namespace"];
  return filled(legacy) ? String(legacy) : null;
}

/** NotifyResourceStoppedJob::isExited() */
export const isExited = (status: string | null | undefined): boolean => String(status ?? "").startsWith("exited");
/** NotifyResourceStoppedJob::upResourceIds(): a status that is filled and not exited. */
const isUp = (status: string | null | undefined): boolean => filled(status) && !isExited(status);

/** RestartCountTracker::evaluate() without a confirmed new generation: the count when it went up. */
export function trackRestartCount(previous: number, observed: number): MonitoredResourceChanges | null {
  if (observed <= previous) return null;
  const crash = observed > 0;
  return { restart_count: observed, last_restart_at: crash ? "now" : null, last_restart_type: crash ? "crash" : null };
}

/** A timestamp column as Laravel stores it (UTC, without a zone). */
function utcTime(value: string): number {
  return new Date(/[zZ]$|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`).getTime();
}

export interface StatusUpdate {
  resource: MonitoredResourceRow;
  changes: MonitoredResourceChanges;
}

/** DP-147: a resource whose containers restarted as often as its max_restart_count allows. */
export interface RestartLimited {
  resource: MonitoredResourceRow;
  /** The highest RestartCount of its containers. */
  restartCount: number;
  /** A container of it does not read exited (an earlier stop failed or came too late). */
  stillRunning: boolean;
}

/** What one read of the server changes: the rows' updates, the resources that were up and are exited now, and those at their restart limit. */
export interface StatusChanges {
  updates: StatusUpdate[];
  stopped: MonitoredResourceRow[];
  restartLimited: RestartLimited[];
}

/** RestartCountTracker::evaluate()'s restart_limit_reached: a limit is set and the containers restarted that often. */
export const restartLimitReached = (observed: number, max: number | null | undefined): boolean => (max ?? 0) > 0 && observed >= (max ?? 0);

/**
 * GetContainersStatus::handle() over the server's containers and its resources (the applications on several servers
 * and the previews left out). Pure: the caller writes the updates.
 */
export function containersStatusChanges(containers: readonly ServerContainer[], resources: readonly MonitoredResourceRow[], now: Date = new Date(), complete = true): StatusChanges {
  const updates: StatusUpdate[] = [];
  const applications = resources.filter((r) => r.kind === "application" && !r.additional_servers);
  // DP-143: the previews, found by their application (any of the server's) and pull request.
  const allApplications = resources.filter((r) => r.kind === "application");
  const previews = resources.filter((r) => r.kind === "preview");
  const foundPreviews = new Set<string>();
  const databases = resources.filter((r) => r.kind === "database");
  const parts = resources.filter((r) => r.kind === "service_application" || r.kind === "service_database");
  const servicesByUuid = new Map<string, MonitoredResourceRow[]>();
  for (const p of parts) servicesByUuid.set(p.service_uuid!, [...(servicesByUuid.get(p.service_uuid!) ?? []), p]);

  const appStatuses = new Map<string, Map<string, string>>();
  const appRestarts = new Map<string, number>();
  const partStatuses = new Map<string, Map<string, string>>();
  const partRestarts = new Map<string, number>();
  const foundDatabases = new Set<string>();
  const foundParts = new Set<string>();
  const change = (resource: MonitoredResourceRow, changes: MonitoredResourceChanges) => updates.push({ resource, changes });

  for (const container of containers) {
    const labels = container.labels;
    if (truthy(labels["com.docker.compose.oneoff"])) continue;
    const status = containerStatus(container.state ?? {});
    if (isContainerOfType(labels, "application")) {
      const pullRequestId = String(labels["coolify.pullRequestId"] ?? "");
      // A preview's container: its preview's status (DP-143); restart counts are not tracked for previews yet.
      if (pullRequestId !== "" && pullRequestId !== "0") {
        const owner = allApplications.find((a) => ownsContainer(a.uuid, labels));
        const preview = owner ? previews.find((p) => p.application_id === owner.id && String(p.pull_request_id) === pullRequestId) : undefined;
        if (preview) {
          foundPreviews.add(preview.id);
          // Each container updates the row: the last one's status stays.
          const current = [...updates].reverse().find((u) => u.resource === preview)?.changes.status ?? preview.status;
          change(preview, current !== status ? { status } : { seen: true });
        }
        continue;
      }
      const application = applications.find((a) => ownsContainer(a.uuid, labels));
      if (!application) continue;
      // DP-183: a Swarm service has no Compose service label: its serviceName, name or stack namespace.
      const name = applicationContainerName(labels, container.swarm === true);
      const statuses = appStatuses.get(application.id) ?? new Map<string, string>();
      appStatuses.set(application.id, statuses);
      if (filled(name)) statuses.set(String(name), status);
      appRestarts.set(application.id, Math.max(appRestarts.get(application.id) ?? 0, container.restartCount));
      continue;
    }
    if (isContainerOfType(labels, "service")) {
      const serviceUuid = containerOwnerUuid(labels, "service");
      const candidates = serviceUuid ? servicesByUuid.get(serviceUuid) : undefined;
      if (!candidates) continue;
      const subType = String(labels["coolify.service.subType"] ?? "");
      const kind = subType === "database" ? "service_database" : "service_application";
      const ofKind = candidates.filter((p) => p.kind === kind);
      const subUuid = labels["coolify.service.subUuid"];
      const legacySubId = labels["coolify.service.subId"];
      const part = filled(subUuid)
        ? ofKind.find((p) => p.uuid === String(subUuid))
        : (ofKind.find((p) => p.name === String(labels["com.docker.compose.service"] ?? "")) ?? (/^\d+$/.test(String(legacySubId ?? "")) ? ofKind.find((p) => p.id === String(legacySubId)) : undefined));
      if (!part) continue;
      const key = `${part.kind}:${part.id}`;
      foundParts.add(key);
      const name = labels["com.docker.compose.service"];
      const statuses = partStatuses.get(key) ?? new Map<string, string>();
      partStatuses.set(key, statuses);
      if (filled(name)) statuses.set(String(name), status);
      partRestarts.set(key, Math.max(partRestarts.get(key) ?? 0, container.restartCount));
      continue;
    }
    // A database: its Compose service is its uuid.
    if (String(labels["coolify.type"] ?? "") === "service") continue;
    const uuid = labels["com.docker.compose.service"] ?? labels["coolify.databaseUuid"];
    const database = filled(uuid) ? databases.find((d) => d.uuid === String(uuid)) : undefined;
    if (!database) continue;
    foundDatabases.add(database.id);
    const changes: MonitoredResourceChanges = database.status !== status ? { status } : { seen: true };
    if (container.restartCount > (database.restart_count ?? 0)) Object.assign(changes, { restart_count: container.restartCount, last_restart_at: "now" });
    change(database, changes);
  }

  // DP-178: PushServerUpdateJob of a partial Sentinel snapshot (snapshot.complete false) stops after the containers it
  // has: nothing is marked exited for a missing container, and nothing is aggregated.
  if (!complete) return { updates: updates.filter((u) => u.resource.kind === "database" || u.resource.kind === "preview"), stopped: [], restartLimited: [] };
  const noContainers = containers.length === 0;
  // The service parts without a container.
  for (const part of parts) {
    if (foundParts.has(`${part.kind}:${part.id}`) || isExited(part.status) || noContainers) continue;
    if (part.kind === "service_database") change(part, { status: "exited" });
    // stoppedAfterRestartLimit(): a part its restart limit stopped keeps its count.
    else if (!part.restart_limit_reached) change(part, { status: "exited", restart_count: 0, restart_limit_reached: false, last_restart_at: null, last_restart_type: null });
  }
  // The applications without a container.
  for (const application of applications) {
    if (appStatuses.has(application.id) || noContainers) continue;
    if (isExited(application.status)) {
      change(application, { container_present: false, restart_limit_reached: false });
      continue;
    }
    const recentlyRestarted = (application.restart_count ?? 0) > 0 && application.last_restart_at !== null && utcTime(application.last_restart_at) > now.getTime() - 30_000;
    if (recentlyRestarted) change(application, { status: "degraded:unhealthy" });
    else change(application, { status: "exited", container_present: false, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false });
  }
  // The previews without a container.
  for (const preview of previews) {
    if (foundPreviews.has(preview.id) || isExited(preview.status) || noContainers) continue;
    change(preview, { status: "exited" });
  }
  // The databases without a container.
  for (const database of databases) {
    if (foundDatabases.has(database.id) || isExited(database.status) || noContainers) continue;
    change(database, { status: "exited", restart_count: 0, last_restart_at: null });
  }
  const restartLimited: RestartLimited[] = [];
  // Each application's containers, aggregated by Compose service, after its restart count.
  for (const [id, statuses] of appStatuses) {
    const application = applications.find((a) => a.id === id)!;
    const observed = appRestarts.get(id) ?? 0;
    const changes: MonitoredResourceChanges = { container_present: true, ...(trackRestartCount(application.restart_count ?? 0, observed) ?? {}) };
    const aggregated = aggregateForCompose(statuses, application.docker_compose_raw);
    if (aggregated !== application.status) changes.status = aggregated;
    else changes.seen = true;
    change(application, changes);
    // DP-147: the restart limit, claimed and acted on by the caller.
    if (restartLimitReached(observed, application.max_restart_count)) restartLimited.push({ resource: application, restartCount: Math.max(observed, application.restart_count ?? 0), stillRunning: [...statuses.values()].some((s) => !s.includes("exited")) });
  }
  // Each service part's containers, aggregated as its service's Compose file says.
  for (const [key, statuses] of partStatuses) {
    const part = parts.find((p) => `${p.kind}:${p.id}` === key)!;
    const observed = partRestarts.get(key) ?? 0;
    const changes: MonitoredResourceChanges = part.kind === "service_application" ? { ...(trackRestartCount(part.restart_count ?? 0, observed) ?? {}) } : {};
    // DP-147: trackRestartCount() that claims the limit stops the part instead of aggregating its status ("continue").
    if (part.kind === "service_application" && !part.restart_limit_reached && restartLimitReached(observed, part.max_restart_count)) {
      if (Object.keys(changes).length) change(part, changes);
      restartLimited.push({ resource: part, restartCount: Math.max(observed, part.restart_count ?? 0), stillRunning: false });
      continue;
    }
    const aggregated = aggregateForCompose(statuses, part.docker_compose_raw);
    if (aggregated !== part.status) changes.status = aggregated;
    else changes.seen = true;
    change(part, changes);
  }

  // NotifyResourceStoppedJob::dispatchForStopped(): up before, exited now.
  const after = new Map<MonitoredResourceRow, string>();
  for (const u of updates) if (u.changes.status !== undefined) after.set(u.resource, u.changes.status);
  // A preview is not notified (Coolify's NotifyResourceStoppedJob has no preview).
  const stopped = resources.filter((r) => r.kind !== "preview" && isUp(r.status) && after.has(r) && isExited(after.get(r)));
  return { updates, stopped, restartLimited };
}

// ── notifications ───────────────────────────────────────────────────────────

/** StatusChanged's $resource as the payloads read it. */
export function resourceData(r: MonitoredResourceRow): ResourceData {
  const environment = r.environment_uuid ? { uuid: r.environment_uuid, name: r.environment_name, project: r.project_uuid ? { uuid: r.project_uuid, name: r.project_name } : null } : null;
  const common = { uuid: r.uuid, name: r.name, fqdn: r.fqdn, restart_count: r.restart_count ?? 0, max_restart_count: r.max_restart_count };
  if (r.kind === "service_application" || r.kind === "service_database") return { ...common, type: r.kind, service: { uuid: r.service_uuid!, environment } };
  // A preview is never notified on its own (DP-143): it reads as its application.
  return { ...common, type: r.kind === "preview" ? "application" : r.kind, environment };
}

const serverData = (s: MonitoredServerRow) => ({ uuid: s.uuid, name: s.name });

// ── the job ─────────────────────────────────────────────────────────────────

export interface ServerCheckParams {
  kind: "check";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  /** DP-178: only the confirmation of what a Sentinel push found stopped (no check of its own first). */
  stopped?: ServerCheckResult["stopped"];
}

/** The Workflow's steps: each runs once and keeps its JSON answer. */
export interface ServerCheckSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
  sleep(name: string, seconds: number): Promise<void>;
}

export interface ServerCheckDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  ctx: PayloadContext;
  /** Team::notify() for the org (notifyOrg): its channels and their toggles decide who gets it. */
  notify(orgId: string, notification: Notification): Promise<void>;
  /** getEnabledChannels($event) of the org. */
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  /**
   * DP-178: ServerCheckJob's CheckAndStartSentinelJob::dispatch() — coolify-sentinel's State as this check read it (null
   * when it has no container); servers/sentinel-job.ts decides and starts it. Absent: Sentinel is not checked.
   */
  checkSentinel?(orgId: string, serverId: string, state: ServerContainer["state"] | null): Promise<void>;
  /**
   * DP-208: StartDatabaseProxy::run() / StopDatabaseProxy::run() of a standalone database (by its uuid), which
   * GetContainersStatus runs when the TCP proxy of a public database is missing or outdated (`refresh`: claimed once in
   * ten minutes), or a private database's is still there. Absent: the proxies are not checked.
   */
  databaseProxy?(orgId: string, action: { job: "proxy-start" | "proxy-stop"; uuid: string; refresh: boolean; service?: string | null }): Promise<void>;
  /** DP-179: ServerCheckJob::checkLogDrainContainer() — coolify-log-drain as this check read it (null without one). */
  checkLogDrain?(orgId: string, serverId: string, container: Pick<ServerContainer, "state" | "labels"> | null): Promise<void>;
  now?: () => Date;
}

/** What one step answers: never a secret. */
export interface ServerCheckResult {
  reachable: boolean | null;
  updated: number;
  /** Resources that were up and are exited, waiting for the confirmation. */
  stopped: Array<{ kind: MonitoredResourceRow["kind"]; id: string }>;
  notified: string[];
}

async function inOrg<T>(deps: ServerCheckDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

type Read = { kind: "connection-failed" } | { kind: "answered"; containers: ServerContainers } | { kind: "error" };

/** The one batch of a check. An error of the executor itself is no answer of the server's. */
async function readServer(fetcher: ExecutorFetch, conn: ExecutorConn, swarm: boolean): Promise<Read> {
  try {
    // DP-162: ServerConnectionCheckJob::runSsh() and GetContainersStatus read as root for a non-root SSH user: the one
    // script as one `sudo sh -c`, as the sudo parser leaves such a line (what the deployment's status read does, DP-155).
    const script = serverContainersScript(swarm);
    const r = await execBatch(fetcher, conn, [isNonRootUser(conn.user) ? `sudo sh -c ${escapeshellarg(script)}` : script], CHECK_TIMEOUT_SECONDS);
    if (r.error !== null || r.exitCode === 255) return { kind: "connection-failed" };
    if (r.exitCode !== 0) return { kind: "answered", containers: { dockerAvailable: false } };
    return { kind: "answered", containers: parseServerContainers(r.stdout.join("\n")) };
  } catch {
    return { kind: "error" };
  }
}

/** Writes a read's status changes; answers them. */
async function syncStatuses(deps: ServerCheckDeps, orgId: string, server: MonitoredServerRow, containers: readonly ServerContainer[]): Promise<StatusChanges & { complex: string[]; proxies: DatabaseProxyAction[] }> {
  return inOrg(deps, orgId, async (tx) => {
    const resources = await listServerMonitoredResources(tx, server.id);
    const changes = containersStatusChanges(containers, resources, deps.now?.() ?? new Date());
    for (const u of changes.updates) await updateMonitoredResource(tx, u.resource.kind, u.resource.table, u.resource.id, u.changes);
    // DP-207: the applications on several servers are ComplexStatusCheck's.
    return {
      ...changes,
      complex: resources.filter((r) => r.kind === "application" && r.additional_servers).map((r) => r.id),
      // DP-208: the public databases' TCP proxies ($this->server->isSwarm(): a worker is not read).
      proxies: databaseProxyActions(containers, resources, server.is_swarm_manager === true || server.is_swarm_worker === true),
    };
  });
}

const serverNotifiable = (server: MonitoredServerRow) => ({ type: SERVER_MORPH_CLASS, id: server.id });

/**
 * ServerConnectionCheckJob, then ServerCheckJob with GetContainersStatus: one read of the server. Answers what it
 * changed and the resources that stopped.
 */
export async function checkServerOnce(deps: ServerCheckDeps, params: Pick<ServerCheckParams, "orgId" | "serverId">): Promise<ServerCheckResult> {
  const { orgId } = params;
  const result: ServerCheckResult = { reachable: null, updated: 0, stopped: [], notified: [] };
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const server = await findMonitoredServer(tx, params.serverId);
    if (!server || server.force_disabled) return null;
    const connection = await loadServerConnection(tx, orgId, deps.secret, server.id);
    const notified = await notificationThrottleSent(tx, serverNotifiable(server), UNREACHABLE_NOTIFICATION);
    return { server, connection, notified };
  });
  if (!loaded || !loaded.connection) return result;
  const { server, connection, notified } = loaded;
  // DP-183: a Swarm manager's containers are its services (a worker's are not read: see below).
  const read = await readServer(deps.executorFetch(connection.serverUuid), { ...connection.conn, connectTimeout: 10 }, server.is_swarm_manager === true);
  if (read.kind === "error") return result;

  if (read.kind === "connection-failed") {
    result.reachable = false;
    const count = await inOrg(deps, orgId, (tx) => incrementServerUnreachableCount(tx, server.id));
    if (count < UNREACHABLE_THRESHOLD) return result;
    await inOrg(deps, orgId, async (tx) => {
      await setServerReachability(tx, server.id, false, false);
      // ServerCheckJob: a server that is not reachable has its resources marked exited.
      await markServerResourcesExited(tx, server.id);
    });
    // isReachableChanged() → sendUnreachableNotification(): once, and only to a team with a channel for it.
    if (!notified && (await deps.enabledChannels(orgId, "server_unreachable")).length > 0) {
      const claimed = await inOrg(deps, orgId, (tx) => claimNotificationThrottle(tx, orgId, serverNotifiable(server), UNREACHABLE_NOTIFICATION));
      if (claimed) {
        try {
          await deps.notify(orgId, buildNotification(deps.ctx, { class: "Unreachable", input: { server: serverData(server) } }));
          result.notified.push("Unreachable");
        } catch (e) {
          await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, serverNotifiable(server), UNREACHABLE_NOTIFICATION));
          throw e;
        }
      }
    }
    return result;
  }

  result.reachable = true;
  const usable = read.containers.dockerAvailable;
  await inOrg(deps, orgId, (tx) => setServerReachability(tx, server.id, true, usable));
  // isReachableChanged() → sendReachableNotification(): when Unreachable was sent.
  if (notified && (await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, serverNotifiable(server), UNREACHABLE_NOTIFICATION)))) {
    await deps.notify(orgId, buildNotification(deps.ctx, { class: "Reachable", input: { server: serverData(server) } }));
    result.notified.push("Reachable");
  }
  // ServerCheckJob: a functional server's containers; build servers and Swarm workers have none to sync.
  if (!read.containers.dockerAvailable || server.is_build_server || server.is_swarm_worker) return result;
  const changes = await syncStatuses(deps, orgId, server, read.containers.containers);
  result.updated = changes.updates.filter((u) => u.changes.status !== undefined).length;
  // DP-208: StartDatabaseProxy / StopDatabaseProxy for the TCP proxies the read found missing, outdated or orphaned.
  for (const action of changes.proxies) {
    try {
      // DP-250: a service's database is its service's job.
      await deps.databaseProxy?.(orgId, { job: action.job, uuid: action.database.uuid, refresh: action.refresh === true, ...(action.database.kind === "service_database" ? { service: action.database.service_uuid } : {}) });
    } catch {
      // Asked again at the next check.
    }
  }
  // DP-207: ComplexStatusCheck::run($application) for each application of this server that also runs on others.
  for (const id of changes.complex) {
    try {
      await runComplexStatusCheck(deps, orgId, id);
    } catch {
      // Its servers are read again at the next check.
    }
  }
  // dispatchForStopped(): ->reject(stopIsExpected()) — a stop Freeploy started itself is not confirmed (DP-202).
  const unexpected: MonitoredResourceRow[] = [];
  for (const r of changes.stopped) if (!(await inOrg(deps, orgId, (tx) => resourceStopExpected(tx, { type: r.morph_class, id: r.id })))) unexpected.push(r);
  result.stopped = unexpected.map((r) => ({ kind: r.kind, id: r.id }));
  // DP-147: the resources that reached their restart limit are stopped, and their team told once.
  for (const limited of changes.restartLimited) result.notified.push(...(await enforceRestartLimit(deps, orgId, connection, limited)));
  // DP-178: CheckAndStartSentinelJob (it checks isSentinelEnabled() itself), over the container this read found.
  if (deps.checkSentinel) await deps.checkSentinel(orgId, server.id, read.containers.containers.find((c) => c.name === "coolify-sentinel")?.state ?? null);
  // DP-179: checkLogDrainContainer (it checks isFluentBitLogDrainEnabled() itself).
  if (deps.checkLogDrain) await deps.checkLogDrain(orgId, server.id, read.containers.containers.find((c) => c.name === "coolify-log-drain") ?? null);
  return result;
}

/**
 * GetContainersStatus's restart limit (DP-147). An application: `restart_limit_reached` claimed; when this check claimed
 * it or a container still runs, StopApplication(previewDeployments: false, dockerCleanup: false, resetRestartCount:
 * false, removeContainers: false) — its containers stopped, kept, its counters kept; when claimed, RestartLimitReached.
 * A service application: HasRestartLimit::trackRestartCount() claims it, then StopServiceApplication($part, false,
 * false) — `docker stop` of its container — and RestartLimitReached. The stop runs here, in the check's step, over the
 * same SSH session; Coolify queues it.
 */
async function enforceRestartLimit(deps: ServerCheckDeps, orgId: string, connection: { serverUuid: string; conn: ExecutorConn }, limited: RestartLimited): Promise<string[]> {
  const { resource } = limited;
  if (resource.kind !== "application" && resource.kind !== "service_application") return [];
  const claimed = await inOrg(deps, orgId, (tx) => claimRestartLimit(tx, resource.kind === "application" ? "applications" : "service_applications", resource.id));
  const fetcher = deps.executorFetch(connection.serverUuid);
  const remote: InstantRemote = async (commands, throwError = true) => (await instantRemoteProcess(fetcher, connection.conn, commands, { throwError })).output;
  try {
    if (resource.kind === "application") {
      if (!claimed && !limited.stillRunning) return [];
      const target = await inOrg(deps, orgId, (tx) => findDeploymentApplicationById(tx, resource.id));
      if (target) {
        const outcome = await stopApplication(remote, target, { previewDeployments: false, dockerCleanup: false, resetRestartCount: false, removeContainers: false });
        if (outcome.state) await inOrg(deps, orgId, (tx) => updateApplicationDeploymentState(tx, target.id, outcome.state));
      }
    } else {
      if (!claimed) return [];
      await remote([`docker stop ${escapeshellarg(`${resource.name}-${resource.service_uuid}`)}`]);
      await inOrg(deps, orgId, (tx) => updateMonitoredResource(tx, resource.kind, resource.table, resource.id, { status: "exited" }));
    }
  } catch {
    // A stop that failed is tried again at the next check while a container still runs.
  }
  if (!claimed) return [];
  await deps.notify(orgId, buildNotification(deps.ctx, { class: "RestartLimitReached", input: { resource: { ...resourceData(resource), restart_count: limited.restartCount } } }));
  return [`RestartLimitReached:${resource.uuid}`];
}

/**
 * NotifyResourceStoppedJob::handle() after its delay: the server read again (the next check, run now), then each
 * resource that stopped and is still exited — not deploying, not stopped by its restart limit — gets StatusChanged,
 * at most once in STATUS_CHANGED_THROTTLE_MINUTES.
 */
export async function confirmStopped(deps: ServerCheckDeps, params: Pick<ServerCheckParams, "orgId" | "serverId">, stopped: ServerCheckResult["stopped"]): Promise<string[]> {
  const { orgId } = params;
  const again = await checkServerOnce(deps, params);
  if (again.reachable !== true) return again.notified;
  const sent: string[] = [...again.notified];
  for (const ref of stopped) {
    const resource = await inOrg(deps, orgId, (tx) => findMonitoredResource(tx, params.serverId, ref.kind, ref.id));
    if (!resource || !isExited(resource.status) || resource.restart_limit_reached || resource.deploying) continue;
    // handle(): self::stopIsExpected($resource) — a stop Freeploy started since (DP-202).
    if (await inOrg(deps, orgId, (tx) => resourceStopExpected(tx, { type: resource.morph_class, id: resource.id }))) continue;
    // StatusChanged is a ThrottledNotification: its subject is the resource.
    const claimed = await inOrg(deps, orgId, (tx) => claimNotificationThrottle(tx, orgId, { type: resource.morph_class, id: resource.id }, STATUS_CHANGED_NOTIFICATION, STATUS_CHANGED_THROTTLE_MINUTES));
    if (!claimed) continue;
    await deps.notify(orgId, buildNotification(deps.ctx, { class: "StatusChanged", input: { resource: resourceData(resource) } }));
    sent.push(`StatusChanged:${resource.uuid}`);
  }
  return sent;
}

/** One "check" instance of the server's Workflow: the check, then — when something stopped — the delay and its confirmation. */
export async function runServerCheckJob(steps: ServerCheckSteps, deps: ServerCheckDeps, params: ServerCheckParams): Promise<ServerCheckResult> {
  // DP-178: NotifyResourceStoppedJob::dispatchForStopped() after a Sentinel push — the resources the push found stopped,
  // confirmed after the delay as a check's are.
  if (params.stopped?.length) {
    await steps.sleep("confirmation delay", CONFIRMATION_DELAY_SECONDS);
    const notified = JSON.parse(await steps.do("confirm stopped", async () => JSON.stringify(await confirmStopped(deps, params, params.stopped!)))) as string[];
    return { reachable: true, updated: 0, stopped: params.stopped, notified };
  }
  const first =JSON.parse(await steps.do("check", async () => JSON.stringify(await checkServerOnce(deps, params)))) as ServerCheckResult;
  if (first.stopped.length === 0) return first;
  await steps.sleep("confirmation delay", CONFIRMATION_DELAY_SECONDS);
  const notified = JSON.parse(await steps.do("confirm stopped", async () => JSON.stringify(await confirmStopped(deps, params, first.stopped)))) as string[];
  return { ...first, notified: [...first.notified, ...notified] };
}
