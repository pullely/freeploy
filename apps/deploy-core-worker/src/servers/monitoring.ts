// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ServerManagerJob.php (handle, getServerIds, dispatchConnectionChecks,
// processServerTasks, getBackoffCycleInterval, shouldSkipDueToBackoff) and app/Console/Kernel.php (the every-minute
// ServerManagerJob) (Apache-2.0), modified.
//
// DP-142: the cron of deploy-core-worker (wrangler.template.jsonc "triggers", stage and prod) is Coolify's
// ServerManagerJob. Every MONITORING_INTERVAL_MINUTES it lists the servers to check — as the platform operator, the
// one read across orgs, and only their id, uuid, org and failed-check count — and starts one "check" instance of the
// server's Workflow (SERVER_INSTALL_WORKFLOW, servers/status-check.ts) for each, at most DISPATCH_CONCURRENCY creates
// at a time. A check reads its server over SSH and writes only in that server's org. A server that keeps failing is
// checked less often (getBackoffCycleInterval), spread across cycles by its id. Each instance's id names its server
// and cycle, so a cron that fires twice in a cycle starts no second check. Without SSH_SESSION or the Workflow (local,
// dev) the cron does nothing.
import { asPlatformAdmin, listServersToCheck, type ServerToCheckRow } from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import type { ServerCheckParams } from "./status-check.js";

/** ServerManagerJob's $checkFrequency on Coolify Cloud is every 5 minutes, on a self-hosted instance every minute. */
export const MONITORING_INTERVAL_MINUTES = 2;
export const MONITORING_CRON = `*/${MONITORING_INTERVAL_MINUTES} * * * *`;
/** How many Workflow instances the cron creates at once. */
export const DISPATCH_CONCURRENCY = 10;

/** Freeploy's: the SSH executor, the server's Workflow and the database are bound (stage, prod). */
export const canRunServerChecks = (env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">): boolean => Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW && env.PLATFORM_DB);

/** getBackoffCycleInterval(): 0–2 failed checks every cycle, 3–5 every 3rd, 6–11 every 6th, then every 12th. */
export function backoffCycleInterval(unreachableCount: number): number {
  if (unreachableCount <= 2) return 1;
  if (unreachableCount <= 5) return 3;
  if (unreachableCount <= 11) return 6;
  return 12;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** PHP's crc32() of a string. */
export function crc32(text: string): number {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** The cycle of a time: minutes since the hour, in cycles (intdiv($minute, $cyclePeriodMinutes)). */
export const cycleIndex = (time: Date): number => Math.floor(time.getUTCMinutes() / MONITORING_INTERVAL_MINUTES);

/** shouldSkipDueToBackoff() */
export function shouldSkipDueToBackoff(serverId: string, unreachableCount: number, cycle: number): boolean {
  const interval = backoffCycleInterval(unreachableCount);
  if (interval <= 1) return false;
  return (cycle + crc32(serverId)) % interval !== 0;
}

/** The id of a server's check in a cycle. */
export function serverCheckInstanceId(serverUuid: string, time: Date): string {
  return `server-check-${serverUuid}-${Math.floor(time.getTime() / (MONITORING_INTERVAL_MINUTES * 60_000)).toString(36)}`;
}

export interface MonitoringDispatchDeps {
  /** The servers to check, read as the platform operator. */
  servers(): Promise<ServerToCheckRow[]>;
  create(options: { id: string; params: ServerCheckParams }): Promise<unknown>;
}

export interface MonitoringDispatchSummary {
  dispatched: number;
  skipped: number;
  failed: number;
}

/** Runs fn over the items, `limit` at a time. */
async function pooled<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  });
  await Promise.all(workers);
}

/** ServerManagerJob::handle(): one check per server that is due, at most DISPATCH_CONCURRENCY creates at a time. */
export async function dispatchServerChecks(deps: MonitoringDispatchDeps, time: Date): Promise<MonitoringDispatchSummary> {
  const summary: MonitoringDispatchSummary = { dispatched: 0, skipped: 0, failed: 0 };
  const servers = await deps.servers();
  const cycle = cycleIndex(time);
  await pooled(servers, DISPATCH_CONCURRENCY, async (server) => {
    if (shouldSkipDueToBackoff(server.id, Number(server.unreachable_count) || 0, cycle)) {
      summary.skipped++;
      return;
    }
    try {
      await deps.create({ id: serverCheckInstanceId(server.uuid, time), params: { kind: "check", orgId: server.org_id, serverId: server.id } });
      summary.dispatched++;
    } catch {
      // An instance with this id exists: the cycle's check already runs.
      summary.failed++;
    }
  });
  return summary;
}

/** The scheduled() handler's work: nothing without the executor and the Workflow. */
export async function runMonitoringCron(env: Env, time: Date): Promise<MonitoringDispatchSummary | null> {
  if (!canRunServerChecks(env)) return null;
  const workflow = env.SERVER_INSTALL_WORKFLOW!;
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await dispatchServerChecks({ servers: () => asPlatformAdmin(db, (tx) => listServersToCheck(tx)), create: (options) => workflow.create(options) }, time);
  } finally {
    await db.dispose();
  }
}
