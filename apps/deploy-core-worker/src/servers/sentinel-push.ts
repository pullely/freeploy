// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Api/SentinelController.php (push) and
// app/Jobs/PushServerUpdateJob.php (handle: the container statuses, the snapshot's completeness, NotifyResourceStoppedJob)
// (Apache-2.0), modified.
//
// DP-178: POST /api/v1/sentinel/push — what each server's Sentinel sends every sentinel_push_interval_seconds: its
// containers (name, state, health, labels, restart count) and the root filesystem's usage. No user: the token is the
// authentication. It names its server (sentinel.ts), found across orgs (asPlatformAdmin(): the org and id only); then,
// in that org: the server must be functional, the stored token must equal the one sent (hash_equals), the payload must
// have `containers`. A push records the heartbeat (sentinel_updated_at, what sentinelStatus() and isSentinelLive() read)
// and then runs PushServerUpdateJob in the request: each application, preview, database and service part on the server
// gets the status its containers give — the scheduled check's GetContainersStatus (status-check.ts), from Sentinel's
// list instead of `docker inspect` — and what went from up to exited is confirmed after the delay by the server's
// Workflow ("check" with the stopped resources), as NotifyResourceStoppedJob is.
//
// Departures: every push is processed (Coolify dispatches the job only when the container state's hash changed, or
// every push_force_interval_seconds; Freeploy has no cache to keep the hash); the unpaid subscription check (isCloud()),
// rememberSentinelPushProblem() and the audit log of a refused push, the reported-version cache (DP-228 ports the
// version check itself, updateSentinelIfOutdated), ComplexStatusCheck of applications on several servers and the
// restart limit (the scheduled check enforces it from the restart counts this writes) are not ported.
//
// DP-233: the storage check (ServerStorageCheckJob from `filesystem_usage_root`, HighDiskUsage's throttle released when
// the usage recovers; the storage-check:{id} and storage-high:{id} entries are 920_deploy_server_storage_checks), and,
// from a complete snapshot, updateDatabaseStatus()'s TCP proxies of public standalone databases (StartDatabaseProxy,
// ContainerRestarted, StopDatabaseProxy of an orphan), updateProxyStatus() (CheckProxy and StartProxy as the proxy
// job's "check-start", or the stored status set to running) and checkLogDrainContainer() (StartLogDrain), each queued on
// a Workflow. The proxy-transition entry (isProxyTransitionInProgress()) is not kept: the proxy job's preparation
// itself skips a proxy stopped on purpose (force_stop), as CheckProxy does.
import type { MonitoredResourceRow, SentinelServerRow } from "@saas/db/deploy";
import { containersStatusChanges, type ServerCheckResult, type ServerContainer, type StatusUpdate } from "./status-check.js";
import { hashEquals, openSentinelToken, SENTINEL_VERSION, waitBeforeDoingSshCheck } from "./sentinel.js";
import { sentinelServerFunctional } from "./sentinel-job.js";
import { isFluentBitLogDrainEnabled, LOG_DRAIN_CONFIG_VERSION, LOG_DRAIN_CONFIG_VERSION_LABEL } from "./log-drain.js";
import { PROXY_CONFIG_VERSION, PROXY_CONFIG_VERSION_LABEL } from "../databases/proxy-plan.js";

export interface SentinelPushOrgStore {
  server(serverId: string): Promise<SentinelServerRow | null>;
  /** The stored sentinel_token, decrypted; null when it does not decrypt. */
  decryptToken(stored: string): Promise<string | null>;
  /** sentinel_waiting_since null, sentinelHeartbeat(); whether Sentinel was live before. */
  recordPush(serverId: string, liveSeconds: number): Promise<{ wasLive: boolean }>;
  resources(serverId: string): Promise<MonitoredResourceRow[]>;
  update(update: StatusUpdate): Promise<void>;
  /** DP-233: the storage-check:{id} and storage-high:{id} entries (920_deploy_server_storage_checks). */
  storageCheck?: {
    last(serverId: string): Promise<string | null>;
    put(serverId: string, percentage: string): Promise<void>;
    forget(serverId: string): Promise<void>;
    pullHigh(serverId: string): Promise<boolean>;
    /** NotificationThrottle::release($server, HighDiskUsage::class) */
    releaseThrottle(serverId: string): Promise<void>;
  };
  /** DP-233: updateProxyStatus()'s $server->proxy->set('status', 'running'). */
  setProxyRunning?(serverId: string): Promise<void>;
}

export interface SentinelPushDeps {
  secret: string | undefined;
  /** Server::where('uuid', …)->first() across orgs: its org and id. */
  findServerOrg(uuid: string): Promise<{ org_id: string; id: string } | null>;
  /** One transaction in the org. */
  inOrg<T>(orgId: string, fn: (store: SentinelPushOrgStore) => Promise<T>): Promise<T>;
  /** DP-228: updateSentinelIfOutdated()'s CheckAndStartSentinelJob::dispatch(), at most once an hour; absent without the Workflow. */
  updateOutdated?(orgId: string, server: { id: string; uuid: string }): Promise<void>;
  /** NotifyResourceStoppedJob::dispatchForStopped(): the server's Workflow confirms after the delay; absent without it. */
  confirmStopped?(orgId: string, server: { id: string; uuid: string }, stopped: ServerCheckResult["stopped"]): Promise<void>;
  /** DP-233: ServerStorageCheckJob::dispatch($server, $percentage): HighDiskUsage over the threshold, at most once an interval. */
  storageCheckJob?(orgId: string, server: SentinelServerRow, percentage: number): Promise<void>;
  /** DP-233: updateProxyStatus()'s CheckProxy::run() and StartProxy::run() (the proxy job's "check-start"). */
  startProxy?(orgId: string, server: { id: string; uuid: string }): Promise<void>;
  /** DP-233: checkLogDrainContainer()'s StartLogDrain::dispatch() — `refresh`: claimOutdatedRefresh(), once in ten minutes. */
  startLogDrain?(orgId: string, server: { id: string; uuid: string }, refresh: boolean): Promise<void>;
  /** DP-233: StartDatabaseProxy / StopDatabaseProxy of a standalone database (`refresh`: claimed once in ten minutes). */
  databaseProxy?(orgId: string, action: { job: "proxy-start" | "proxy-stop"; uuid: string; refresh: boolean }): Promise<boolean>;
  /** DP-233: ContainerRestarted("TCP Proxy for {name}") after a missing TCP proxy is started. */
  containerRestarted?(orgId: string, name: string, server: { uuid: string; name: string }): Promise<void>;
  now?: () => Date;
}

/** Coolify's answer: a status, its JSON body, its headers. */
export interface PushAnswer {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

const answer = (status: number, message: string, headers?: Record<string, string>): PushAnswer => ({ status, body: { message }, ...(headers ? { headers } : {}) });

/** A container as Sentinel sends it. */
interface PushedContainer {
  name?: unknown;
  state?: unknown;
  health_status?: unknown;
  labels?: unknown;
  restart_count?: unknown;
}

/**
 * PushServerUpdateJob's loop over Sentinel's containers: only Coolify's (coolify.managed), each with the State the
 * status check's containerStatus() reads ($containerStatus = state, or state:health unless exited).
 */
export function pushedContainers(containers: readonly unknown[]): ServerContainer[] {
  const out: ServerContainer[] = [];
  for (const raw of containers) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as PushedContainer;
    const labels = c.labels && typeof c.labels === "object" && !Array.isArray(c.labels) ? (c.labels as Record<string, unknown>) : {};
    if (!("coolify.managed" in labels)) continue;
    const state = c.state === undefined || c.state === null ? "exited" : String(c.state);
    out.push({
      name: String(c.name ?? ""),
      state: { Status: state, Health: c.health_status === undefined || c.health_status === null ? null : { Status: c.health_status } },
      labels,
      restartCount: Number(c.restart_count ?? 0) || 0,
    });
  }
  return out;
}

/** What the push changed: the statuses written, the resources sent to the confirmation. */
export interface PushProcessed {
  updated: number;
  stopped: ServerCheckResult["stopped"];
}

/** SentinelController::push(), then PushServerUpdateJob::handle(). */
/**
 * DP-228: updateSentinelIfOutdated()'s check — the X-Sentinel-Version header is an x.y.z version older than the one
 * Freeploy starts (version_compare). A Sentinel that sends no such header is left to the scheduled check.
 */
export function sentinelOutdated(runningVersion: string | null | undefined, latest: string = SENTINEL_VERSION): boolean {
  if (typeof runningVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(runningVersion)) return false;
  const a = runningVersion.split(".").map(Number);
  const b = latest.split(".").map((n) => Number(n) || 0);
  for (let i = 0; i < 3; i++) if (a[i] !== (b[i] ?? 0)) return a[i]! < (b[i] ?? 0);
  return false;
}

export async function sentinelPush(deps: SentinelPushDeps, authorization: string | null, body: unknown, sentinelVersion: string | null = null): Promise<PushAnswer> {
  if (!authorization) return answer(401, "Unauthorized");
  const naked = authorization.split("Bearer ").join("");
  const payload = deps.secret ? await openSentinelToken(deps.secret, naked) : null;
  // A Sentinel of another instance or of an old key cannot recover: it waits one hour.
  if (!payload) return answer(401, "Invalid token", { "Retry-After": "3600" });
  const uuid = payload.server_uuid;
  if (typeof uuid !== "string" || uuid === "") return answer(401, "Invalid token");
  const target = await deps.findServerOrg(uuid);
  // 410 and Retry-After make Sentinel wait one day before it pushes again.
  if (!target) return answer(410, "Server not found", { "Retry-After": "86400" });

  return deps.inOrg(target.org_id, async (store) => {
    const server = await store.server(target.id);
    if (!server) return answer(410, "Server not found", { "Retry-After": "86400" });
    // SSH checks mark the server reachable again, so pushes can wait 5 minutes.
    if (!sentinelServerFunctional(server)) return answer(401, "Server is not functional", { "Retry-After": "300" });
    const stored = server.sentinel_token ? await store.decryptToken(server.sentinel_token) : null;
    if (!hashEquals(stored ?? "", naked)) return answer(401, "Unauthorized");
    const all = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    if (!("containers" in all)) return { status: 422, body: { message: "Validation failed.", errors: { containers: ["The containers field must be present."] } } };
    // An array of containers: a JSON list, or an object (PHP's associative array).
    const list = Array.isArray(all.containers) ? all.containers : all.containers && typeof all.containers === "object" ? Object.values(all.containers as object) : null;
    if (list === null) return { status: 422, body: { message: "Validation failed.", errors: { containers: ["The containers field must be an array."] } } };

    // The heartbeat on every push: what isSentinelLive() and sentinelStatus() read.
    await store.recordPush(server.id, waitBeforeDoingSshCheck(server.sentinel_push_interval_seconds));
    // DP-228: updateSentinelIfOutdated() — an outdated Sentinel is found without SSH and restarted with the current image.
    if (sentinelOutdated(sentinelVersion) && deps.updateOutdated) {
      try {
        await deps.updateOutdated(target.org_id, { id: server.id, uuid: server.uuid });
      } catch {
        // The next push asks again.
      }
    }
    // DP-233: the storage check, on every push (before the snapshot's completeness is looked at, as Coolify's).
    await pushStorageCheck(deps, store, target.org_id, server, all);
    const processed = await processPush(store, server, list, all, deps.now?.() ?? new Date());
    // DP-233: the proxy, the log drain and the TCP proxies — only from a complete snapshot.
    const snapshot = all.snapshot && typeof all.snapshot === "object" ? (all.snapshot as Record<string, unknown>) : null;
    if (snapshot?.complete !== false) await pushExtrasRun(deps, store, target.org_id, server, list);
    if (processed.stopped.length && deps.confirmStopped) {
      try {
        await deps.confirmStopped(target.org_id, { id: server.id, uuid: server.uuid }, processed.stopped);
      } catch {
        // The next push or check notices it again.
      }
    }
    return answer(200, "ok");
  });
}

// ── DP-233: the push's extras ────────────────────────────────────────────────────────────────────────────────────────

/** HighDiskUsage::RECOVERY_MARGIN */
export const HIGH_DISK_USAGE_RECOVERY_MARGIN = 5;
export const HIGH_DISK_USAGE_NOTIFICATION = "App\\Notifications\\Server\\HighDiskUsage";

/** HighDiskUsage::hasRecovered() */
export const highDiskUsageRecovered = (usage: number, threshold: number): boolean => usage <= threshold - HIGH_DISK_USAGE_RECOVERY_MARGIN;

/** PHP's (string) cast of a decoded JSON number (85.0 decodes as a float, which PHP writes as "85"). */
const phpString = (value: number | string): string => String(value);

/**
 * PushServerUpdateJob::handle()'s storage check: what to do with the pushed `filesystem_usage_root.used_percentage`.
 * "check": at or above the threshold and not the percentage last checked — the entry is put (ten minutes), the high
 * usage marked, and ServerStorageCheckJob runs; "recovered": below it — the entry is forgotten, and when the usage has
 * recovered and was high, the HighDiskUsage throttle is released; null: nothing to do.
 */
export function storageCheckAction(percentage: unknown, threshold: number, last: string | null): { kind: "check"; percentage: number; key: string } | { kind: "below"; percentage: number } | null {
  if (typeof percentage !== "number" && !(typeof percentage === "string" && percentage.trim() !== "" && Number.isFinite(Number(percentage)))) return null;
  const value = Number(percentage);
  const key = phpString(percentage as number | string);
  if (value >= threshold && (last ?? "") !== key) return { kind: "check", percentage: value, key };
  if (value < threshold) return { kind: "below", percentage: value };
  return null;
}

const isRunning = (status: string): boolean => status.includes("running");
const isActiveOrTransient = (status: string): boolean => ["running", "restarting", "starting", "created", "paused"].some((s) => status.includes(s));
const filledLabel = (value: unknown): boolean => value !== null && value !== undefined && String(value).trim() !== "";

/** A pushed container with its status string as PushServerUpdateJob builds it ($containerStatus) and its labels. */
interface RawPushed {
  name: string;
  status: string;
  state: string;
  labels: Record<string, unknown>;
}

function rawContainers(list: readonly unknown[]): RawPushed[] {
  const out: RawPushed[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as PushedContainer;
    const state = c.state === undefined || c.state === null ? "exited" : String(c.state);
    const health = c.health_status === undefined || c.health_status === null ? "unknown" : String(c.health_status);
    const labels = c.labels && typeof c.labels === "object" && !Array.isArray(c.labels) ? (c.labels as Record<string, unknown>) : {};
    out.push({ name: String(c.name ?? ""), state, status: state !== "exited" ? `${state}:${health}` : state, labels });
  }
  return out;
}

/** What the extras of one complete push ask for. */
export interface PushExtras {
  /** updateProxyStatus(): the proxy should run and its container is not running — CheckProxy, then StartProxy. */
  startProxy: boolean;
  /** updateProxyStatus(): it runs but the stored status says otherwise. */
  proxyRunning: boolean;
  /** checkLogDrainContainer(): a Fluent Bit drain on, coolify-log-drain not running ("missing") or made with older files ("outdated"). */
  logDrain: "missing" | "outdated" | null;
  /** updateDatabaseStatus()'s TCP proxy part, for each standalone database container the push found. */
  databaseProxies: Array<{ database: MonitoredResourceRow; job: "proxy-start" | "proxy-stop"; refresh: boolean }>;
}

/**
 * PushServerUpdateJob's updateProxyStatus(), checkLogDrainContainer() and updateDatabaseStatus()'s TCP proxy, over the
 * pushed containers (only Coolify's, coolify.managed, not a Compose one-off) of a complete snapshot. Pure.
 */
export function pushExtras(server: Pick<SentinelServerRow, "proxy" | "is_build_server" | "server_role" | "is_logdrain_newrelic_enabled" | "is_logdrain_axiom_enabled" | "is_logdrain_custom_enabled">, list: readonly unknown[], resources: readonly MonitoredResourceRow[]): PushExtras {
  const all = rawContainers(list);
  const managed = all.filter((c) => "coolify.managed" in c.labels && !["1", "true", "on", "yes"].includes(String(c.labels["com.docker.compose.oneoff"] ?? "").toLowerCase()));
  const extras: PushExtras = { startProxy: false, proxyRunning: false, logDrain: null, databaseProxies: [] };

  // updateProxyStatus(): isProxyShouldRun() — a proxy type other than NONE, not a build server. Freeploy keeps no
  // proxy-transition entry (isProxyTransitionInProgress()); the proxy job's own preparation skips a proxy stopped on purpose.
  let proxy: Record<string, unknown> = {};
  try {
    const p = typeof server.proxy === "string" ? (JSON.parse(server.proxy) as unknown) : server.proxy;
    if (p && typeof p === "object" && !Array.isArray(p)) proxy = p as Record<string, unknown>;
  } catch {
    proxy = {};
  }
  const role = server.server_role;
  const buildServer = role === "build" || (role !== "deployment" && role !== "both" && server.is_build_server === true);
  if (String(proxy.type ?? "") !== "NONE" && !buildServer) {
    const found = managed.some((c) => c.name === "coolify-proxy" && isRunning(c.status));
    if (!found) extras.startProxy = true;
    else if (proxy.status !== "running") extras.proxyRunning = true;
  }

  // checkLogDrainContainer()
  if (isFluentBitLogDrainEnabled({ ...server, is_logdrain_cloudwatch_enabled: false })) {
    const drain = managed.find((c) => c.name === "coolify-log-drain" && isRunning(c.status));
    if (!drain) extras.logDrain = "missing";
    else if (String(drain.labels[LOG_DRAIN_CONFIG_VERSION_LABEL] ?? "") !== LOG_DRAIN_CONFIG_VERSION) extras.logDrain = "outdated";
  }

  // updateDatabaseStatus(): a standalone database's container (not an application's, not a service's).
  const databases = resources.filter((r) => r.kind === "database");
  for (const c of managed) {
    // isContainerOfType($labels, 'application' | 'service'), then the running service container Coolify passes over.
    if (filledLabel(c.labels["coolify.applicationUuid"]) || filledLabel(c.labels["coolify.applicationId"])) continue;
    if (filledLabel(c.labels["coolify.serviceUuid"]) || filledLabel(c.labels["coolify.serviceId"])) continue;
    if (String(c.labels["coolify.type"] ?? "") === "service") continue;
    const uuid = c.labels["com.docker.compose.service"];
    const database = filledLabel(uuid) ? databases.find((d) => d.uuid === String(uuid)) : undefined;
    if (!database || !isActiveOrTransient(c.status) || !isRunning(c.status)) continue;
    const tcpProxy = all.find((p) => p.name === `${database.uuid}-proxy` && p.state === "running");
    if (database.is_public) {
      if (!tcpProxy) extras.databaseProxies.push({ database, job: "proxy-start", refresh: false });
      else if (String(tcpProxy.labels[PROXY_CONFIG_VERSION_LABEL] ?? "") !== PROXY_CONFIG_VERSION) extras.databaseProxies.push({ database, job: "proxy-start", refresh: true });
    } else if (tcpProxy) {
      extras.databaseProxies.push({ database, job: "proxy-stop", refresh: false });
    }
  }
  return extras;
}

/** DP-233: PushServerUpdateJob::handle()'s storage check over the pushed root filesystem usage. A failure changes nothing. */
async function pushStorageCheck(deps: SentinelPushDeps, store: SentinelPushOrgStore, orgId: string, server: SentinelServerRow, data: Record<string, unknown>): Promise<void> {
  const cache = store.storageCheck;
  if (!cache) return;
  const usage = data.filesystem_usage_root && typeof data.filesystem_usage_root === "object" ? (data.filesystem_usage_root as Record<string, unknown>).used_percentage : undefined;
  const threshold = Number(server.server_disk_usage_notification_threshold ?? 80);
  try {
    const action = storageCheckAction(usage, threshold, usage === undefined || usage === null ? null : await cache.last(server.id));
    if (action?.kind === "check") {
      await cache.put(server.id, action.key);
      await deps.storageCheckJob?.(orgId, server, action.percentage);
    } else if (action?.kind === "below") {
      await cache.forget(server.id);
      // The storage check does not run below the threshold, so the next spike alerts again only when the throttle is
      // released here.
      if (highDiskUsageRecovered(action.percentage, threshold) && (await cache.pullHigh(server.id))) await cache.releaseThrottle(server.id);
    }
  } catch {
    // The next push checks again.
  }
}

/** DP-233: updateProxyStatus(), the TCP proxies and checkLogDrainContainer() of a complete push. Each failure is its own. */
async function pushExtrasRun(deps: SentinelPushDeps, store: SentinelPushOrgStore, orgId: string, server: SentinelServerRow, list: readonly unknown[]): Promise<void> {
  const quietly = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch {
      // The next push asks again.
    }
  };
  const extras = pushExtras(server, list, await store.resources(server.id));
  const ref = { id: server.id, uuid: server.uuid };
  for (const p of extras.databaseProxies) {
    await quietly(async () => {
      const queued = (await deps.databaseProxy?.(orgId, { job: p.job, uuid: p.database.uuid, refresh: p.refresh })) ?? false;
      // StartDatabaseProxy::dispatch($database) and ContainerRestarted("TCP Proxy for {name}") for a missing proxy.
      if (queued && p.job === "proxy-start" && !p.refresh) await deps.containerRestarted?.(orgId, `TCP Proxy for ${p.database.name}`, { uuid: server.uuid, name: server.name });
    });
  }
  if (extras.startProxy && deps.startProxy) await quietly(() => deps.startProxy!(orgId, ref));
  if (extras.proxyRunning && store.setProxyRunning) await quietly(() => store.setProxyRunning!(server.id));
  if (extras.logDrain && deps.startLogDrain) await quietly(() => deps.startLogDrain!(orgId, ref, extras.logDrain === "outdated"));
}

/** PushServerUpdateJob::handle() over the pushed containers. */
export async function processPush(store: SentinelPushOrgStore, server: Pick<SentinelServerRow, "id">, list: readonly unknown[], data: Record<string, unknown>, now: Date): Promise<PushProcessed> {
  const snapshot = data.snapshot && typeof data.snapshot === "object" ? (data.snapshot as Record<string, unknown>) : null;
  // isCompleteSnapshot(): data_get($data, 'snapshot.complete', true) !== false
  const complete = snapshot?.complete !== false;
  if (list.length === 0 && !complete) return { updated: 0, stopped: [] };
  const containers = pushedContainers(list);
  const resources = await store.resources(server.id);
  const changes = containersStatusChanges(containers, resources, now, complete);
  for (const u of changes.updates) await store.update(u);
  return { updated: changes.updates.filter((u) => u.changes.status !== undefined).length, stopped: changes.stopped.map((r) => ({ kind: r.kind, id: r.id })) };
}
