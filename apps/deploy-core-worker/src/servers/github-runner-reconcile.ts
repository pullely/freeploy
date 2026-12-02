// Derived from coollabsio/coolify@91b7e3e:app/Jobs/{ReconcileGithubRunnersJob,DeregisterGithubRunnerJob}.php,
// app/Models/GithubRunnerExecution.php (deleteAndDeregister) and app/Console/Kernel.php (->everyMinute()->onOneServer())
// (Apache-2.0), modified.
//
// DP-224: ReconcileGithubRunnersJob — the runner containers of each runner server compared with its executions
// (stopped and orphaned runners cleaned up; the provisioning, idle and job timeouts applied), the runners of deleted
// servers removed, and the queued executions' wait timeout applied before their provisioning is started again — as a
// "github-runners-reconcile" instance of the server's Workflow. Coolify schedules it every minute; Freeploy's cron fires
// every two, so each occurrence's instance reconciles twice, a minute apart (->onOneServer(): the instance is named by
// its occurrence). DeregisterGithubRunnerJob is a "github-runner-deregister" instance: best effort, logged.
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { perStatement } from "./install-sql.js";
import { OCCUPYING_STATUSES, type RunnerStatus } from "./github-runners.js";
import { RUNNER_LIST_COMMAND, runnerCleanupCommands, runnerContainerName } from "./github-runner-container.js";
import { CONFIG_COLUMNS, configRow, EXECUTION_COLUMNS, executionRow, finishExecution } from "./github-runners-sql.js";
import type { RunnerConfigRow, RunnerExecutionRow } from "./github-runners-page.js";
import { apiOfRunnerApp, dispatchDeregister, dispatchQueuedRunners, dispatchRunnerJob, remoteOnServer, type DeregisterParams, type GithubRunnerJobDeps } from "./github-runner-jobs.js";

export type { DeregisterParams };

/** Kernel: ->everyMinute(). */
export const RECONCILE_SCHEDULE = "* * * * *";
const PROVISIONING_TIMEOUT_MINUTES = 20;
/** Freeploy's cron fires every two minutes: two passes a minute apart keep Coolify's cadence. */
export const RECONCILE_PASSES = 2;
const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];

export interface ReconcileParams {
  kind: "github-runners-reconcile";
}

export interface ReconcileDeps extends GithubRunnerJobDeps {
  now?: () => Date;
}

export interface ReconcileSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

export const RECONCILE_MESSAGES = {
  provisioning: `Provisioning did not finish in ${PROVISIONING_TIMEOUT_MINUTES} minutes.`,
  stopped: "The runner container stopped before GitHub reported a job result.",
  idle: (minutes: number) => `No job was assigned to the runner within ${minutes} minutes.`,
  job: (minutes: number) => `The job ran longer than ${minutes} minutes.`,
  capacity: (minutes: number) => `No runner server had free capacity within ${minutes} minutes.`,
} as const;

async function withDb<T>(deps: Pick<GithubRunnerJobDeps, "db">, fn: (db: TransactionalSqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await fn(db);
  } finally {
    await db.dispose();
  }
}

/** A UTC "Y-m-d H:i:s" column as an instant. */
const instant = (v: string | null): number | null => (v ? Date.parse(`${v.replace(" ", "T")}Z`) : null);

/** DeregisterGithubRunnerJob::handle(): best effort — a failure is logged and never blocks a deletion. */
export async function deregisterRunner(deps: GithubRunnerJobDeps, params: DeregisterParams): Promise<{ removed: boolean }> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, params.orgId);
    try {
      const api = await apiOfRunnerApp(deps, tx, params.orgId, params.githubAppId);
      if (!api) return { removed: false };
      await api.deleteRunner(params.runnerId);
      return { removed: true };
    } catch (e) {
      console.warn(`Could not remove GitHub runner (app ${params.githubAppId}, runner ${params.runnerId}): ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
      return { removed: false };
    }
  });
}

/**
 * serversToReconcile(): servers with enabled runners or with executions that still occupy a runner (a disabled server
 * is reconciled until its last runner is done), across orgs, the functional ones.
 */
export async function serversToReconcile(tx: SqlExecutor): Promise<Array<{ orgId: string; serverId: string }>> {
  const r = await tx.execute<{ org_id: string; id: string | number }>(
    `SELECT s.org_id::text AS org_id, s.id FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.deleted_at IS NULL AND s.id IN (SELECT server_id FROM deploy.github_runner_configs WHERE is_enabled UNION SELECT server_id FROM deploy.github_runner_executions WHERE status = ANY($1::text[]))
        AND ss.is_reachable AND ss.is_usable AND ss.force_disabled = false AND NOT (s.ip = ANY($2::text[])) ORDER BY s.id`,
    [OCCUPYING_STATUSES, PLACEHOLDER_IPS],
  );
  return r.rows.map((row) => ({ orgId: row.org_id, serverId: String(row.id) }));
}

/** parseContainers(): execution uuid => [container name => state]. */
export function parseRunnerContainers(output: string): Map<string, Map<string, string>> {
  const containers = new Map<string, Map<string, string>>();
  for (const line of output.trim().split(/\r\n|\n|\r/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 3 || !/^[a-z0-9]+$/.test(parts[0]!)) continue;
    const [uuid, name, state] = parts as [string, string, string];
    const states = containers.get(uuid) ?? new Map<string, string>();
    states.set(name, state);
    containers.set(uuid, states);
  }
  return containers;
}

/** failureFor(): the status and message an execution ends with, or null while it is fine. */
export function runnerFailure(execution: RunnerExecutionRow, config: Pick<RunnerConfigRow, "idle_timeout" | "job_timeout"> | null, states: Map<string, string> | undefined, now: Date): [RunnerStatus, string] | null {
  const minutesAgo = (m: number) => now.getTime() - m * 60_000;
  const updated = instant(execution.updated_at) ?? 0;
  if (execution.status === "provisioning") return updated < minutesAgo(PROVISIONING_TIMEOUT_MINUTES) ? ["failed", RECONCILE_MESSAGES.provisioning] : null;
  const state = states?.get(runnerContainerName(execution.uuid));
  if (state !== "running" && state !== "restarting" && state !== "paused") return ["failed", RECONCILE_MESSAGES.stopped];
  if (execution.status === "idle" && config && (instant(execution.ready_at) ?? updated) < minutesAgo(config.idle_timeout)) return ["cancelled", RECONCILE_MESSAGES.idle(config.idle_timeout)];
  if (execution.status === "running" && config && (instant(execution.started_at) ?? updated) < minutesAgo(config.job_timeout)) return ["timed_out", RECONCILE_MESSAGES.job(config.job_timeout)];
  return null;
}

/** reconcileServer(): the runner containers against the executions; stopped or timed out runners and orphans removed. */
export async function reconcileRunnerServer(deps: ReconcileDeps, orgId: string, serverId: string): Promise<{ finished: number; orphans: number }> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, orgId);
    const run = await remoteOnServer(deps, tx, orgId, serverId);
    const output = run ? await run([RUNNER_LIST_COMMAND], { throwError: false }) : null;
    if (output === null) return { finished: 0, orphans: 0 };
    const containers = parseRunnerContainers(output);
    const executions = (await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE server_id = $1 AND status = ANY($2::text[]) ORDER BY id`, [serverId, OCCUPYING_STATUSES])).rows.map(executionRow);
    const configs = new Map<string, RunnerConfigRow>();
    for (const id of new Set(executions.map((e) => e.github_runner_config_id).filter((id) => id !== null))) {
      const row = (await tx.execute<Record<string, unknown>>(`SELECT ${CONFIG_COLUMNS} FROM deploy.github_runner_configs WHERE id = $1`, [id])).rows[0];
      if (row) configs.set(String(id), configRow(row));
    }
    const now = (deps.now ?? (() => new Date()))();
    let finished = 0;
    for (const execution of executions) {
      const failure = runnerFailure(execution, execution.github_runner_config_id === null ? null : (configs.get(String(execution.github_runner_config_id)) ?? null), containers.get(execution.uuid), now);
      if (!failure) continue;
      await finishExecution(tx, execution.id, failure[0], failure[1]);
      await dispatchRunnerJob(deps.workflow, { kind: "github-runner", orgId, job: "cleanup", executionId: String(execution.id) }, execution.uuid);
      finished++;
    }
    const known = new Set(executions.map((e) => e.uuid));
    let orphans = 0;
    for (const uuid of containers.keys()) {
      if (known.has(uuid)) continue;
      await run!(runnerCleanupCommands(uuid), { throwError: false });
      orphans++;
    }
    return { finished, orphans };
  });
}

/**
 * removeRunnersOfDeletedServers(): executions that still occupy a runner of a server that is gone — deregistered at
 * GitHub (best effort) and deleted, because they block deleting the GitHub App.
 */
export async function removeRunnersOfDeletedServers(deps: ReconcileDeps): Promise<number> {
  return withDb(deps, async (db) => {
    const gone = await asPlatformAdmin(db, async (tx) => {
      const r = await tx.execute<{ org_id: string; id: string | number; github_app_id: string | number; runner_id: string | number | null }>(
        `SELECT e.org_id::text AS org_id, e.id, e.github_app_id, e.runner_id FROM deploy.github_runner_executions e
          WHERE e.status = ANY($1::text[]) AND (e.server_id IS NULL OR NOT EXISTS (SELECT 1 FROM deploy.servers s WHERE s.id = e.server_id)) ORDER BY e.id`,
        [OCCUPYING_STATUSES],
      );
      if (r.rows.length > 0) await tx.execute("DELETE FROM deploy.github_runner_executions WHERE id = ANY($1::bigint[])", [r.rows.map((row) => String(row.id))]);
      return r.rows;
    });
    for (const row of gone) {
      if (row.runner_id !== null) await dispatchDeregister(deps.workflow, { kind: "github-runner-deregister", orgId: row.org_id, githubAppId: String(row.github_app_id), runnerId: String(row.runner_id) });
    }
    return gone.length;
  });
}

/** reconcileQueued(): queued executions that waited longer than the App's longest wait timed out, then dispatchQueued(). */
export async function reconcileQueuedRunners(deps: ReconcileDeps): Promise<{ timedOut: number; apps: number }> {
  return withDb(deps, async (db) => {
    const queued = await asPlatformAdmin(db, async (tx) => {
      const r = await tx.execute<{ org_id: string; id: string | number; github_app_id: string | number; waiting_since: string | null }>(
        `SELECT e.org_id::text AS org_id, e.id, e.github_app_id, to_char(COALESCE(e.queued_at, e.created_at), 'YYYY-MM-DD HH24:MI:SS') AS waiting_since FROM deploy.github_runner_executions e WHERE e.status = 'queued' ORDER BY e.id`,
      );
      return r.rows;
    });
    // ->groupBy('github_app_id'): the Apps in the order of their first queued execution.
    const byApp = new Map<string, typeof queued>();
    for (const row of queued) byApp.set(String(row.github_app_id), [...(byApp.get(String(row.github_app_id)) ?? []), row]);
    const now = (deps.now ?? (() => new Date()))();
    let timedOut = 0;
    for (const [appId, executions] of byApp) {
      const orgId = executions[0]!.org_id;
      await withOrg(db, orgId, async (tx) => {
        const max = (await tx.execute<{ m: number | string | null }>("SELECT max(capacity_wait_timeout) AS m FROM deploy.github_runner_configs WHERE github_app_id = $1 AND is_enabled", [appId])).rows[0]?.m;
        const timeout = Number(max ?? 0);
        for (const e of executions) {
          if ((instant(e.waiting_since) ?? 0) < now.getTime() - timeout * 60_000) {
            await finishExecution(tx, e.id, "timed_out", RECONCILE_MESSAGES.capacity(timeout));
            timedOut++;
          }
        }
        await dispatchQueuedRunners(deps.workflow, tx, orgId, appId);
      });
    }
    return { timedOut, apps: byApp.size };
  });
}

/** One pass of ReconcileGithubRunnersJob::handle(). */
async function reconcilePass(steps: ReconcileSteps, deps: ReconcileDeps, pass: number): Promise<void> {
  const servers = await steps.do(`servers ${pass}`, () => withDb(deps, (db) => asPlatformAdmin(db, (tx) => serversToReconcile(tx))));
  for (const { orgId, serverId } of servers) {
    await steps.do(`server ${serverId} ${pass}`, async () => {
      try {
        return await reconcileRunnerServer(deps, orgId, serverId);
      } catch (e) {
        console.error(`ReconcileGithubRunnersJob failed for server ${serverId}: ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
        return { finished: 0, orphans: 0 };
      }
    });
  }
  await steps.do(`deleted servers ${pass}`, () => removeRunnersOfDeletedServers(deps));
  await steps.do(`queued ${pass}`, () => reconcileQueuedRunners(deps));
}

/** One "github-runners-reconcile" instance: RECONCILE_PASSES passes, a minute apart. */
export async function runReconcileJob(steps: ReconcileSteps, deps: ReconcileDeps): Promise<void> {
  for (let pass = 1; pass <= RECONCILE_PASSES; pass++) {
    if (pass > 1) await steps.sleep(`minute ${pass}`, 60);
    await reconcilePass(steps, deps, pass);
  }
}

/** The scheduled() handler's start of the reconcile: one instance per occurrence; null when nothing can run. */
export async function runGithubRunnersReconcileCron(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">, at: Date): Promise<{ dispatched: boolean } | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const occurrence = dueCronOccurrence(RECONCILE_SCHEDULE, at, "UTC", CATCH_UP_WINDOW_MINUTES);
  if (!occurrence) return null;
  // Nothing to reconcile without a runner row: no instance.
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    const any = await asPlatformAdmin(db, async (tx) => (await tx.execute("SELECT 1 FROM deploy.github_runner_executions WHERE status = ANY($1::text[]) OR status = 'queued' UNION ALL SELECT 1 FROM deploy.github_runner_configs WHERE is_enabled LIMIT 1", [OCCUPYING_STATUSES])).rows.length > 0);
    if (!any) return { dispatched: false };
  } finally {
    await db.dispose();
  }
  try {
    await env.SERVER_INSTALL_WORKFLOW.create({ id: `github-runners-reconcile-${occurrence.getTime().toString(36)}`, params: { kind: "github-runners-reconcile" } });
    return { dispatched: true };
  } catch {
    return { dispatched: false };
  }
}
