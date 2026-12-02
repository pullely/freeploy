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
// version check itself, updateSentinelIfOutdated), the disk usage notification (ServerStorageCheckJob), the proxy's restart when its container is missing
// (updateProxyStatus), the log drain's restart (checkLogDrainContainer), ComplexStatusCheck of applications on several
// servers and the restart limit (the scheduled check enforces it from the restart counts this writes) are not ported.
import type { MonitoredResourceRow, SentinelServerRow } from "@saas/db/deploy";
import { containersStatusChanges, type ServerCheckResult, type ServerContainer, type StatusUpdate } from "./status-check.js";
import { hashEquals, openSentinelToken, SENTINEL_VERSION, waitBeforeDoingSshCheck } from "./sentinel.js";
import { sentinelServerFunctional } from "./sentinel-job.js";

export interface SentinelPushOrgStore {
  server(serverId: string): Promise<SentinelServerRow | null>;
  /** The stored sentinel_token, decrypted; null when it does not decrypt. */
  decryptToken(stored: string): Promise<string | null>;
  /** sentinel_waiting_since null, sentinelHeartbeat(); whether Sentinel was live before. */
  recordPush(serverId: string, liveSeconds: number): Promise<{ wasLive: boolean }>;
  resources(serverId: string): Promise<MonitoredResourceRow[]>;
  update(update: StatusUpdate): Promise<void>;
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
    const processed = await processPush(store, server, list, all, deps.now?.() ?? new Date());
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
