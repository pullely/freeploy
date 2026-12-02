// Derived from coollabsio/coolify@91b7e3e:app/Jobs/{ProvisionGithubRunnerJob,CleanupGithubRunnerJob}.php and
// app/Models/{GithubRunnerConfig,GithubRunnerExecution}.php (occupiedRunnerCount, finish) (Apache-2.0), modified.
//
// DP-223: ProvisionGithubRunnerJob and CleanupGithubRunnerJob as "github-runner" instances of the server's Workflow.
// A provision instance reserves the least busy matching server (one transaction, the execution's and the App's
// configuration rows locked), prepares the runner's network, images and Docker sidecar in one step, and registers and
// starts it in the next: the JIT configuration (and the installation token that asks for it) exists only inside that
// step — it is never a step's answer, never in the instance's params, never logged. A failed attempt is cleaned up and
// queued again after 30 seconds × the attempt (a sleep of the same instance), at most MAX_ATTEMPTS times. Coolify's
// CleanupGithubRunnerJob::dispatch() from inside these jobs runs as a step of the same instance.
import { withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { remove_iip } from "../helpers/remote-process.js";
import type { SourceHttp } from "../sources/github.js";
import { perStatement } from "./install-sql.js";
import { isFunctional, isTransferredAway } from "./service.js";
import { isActiveStatus, matchesLabels, OCCUPYING_STATUSES, registeredLabels, type GithubRunnerApi } from "./github-runners.js";
import { RunnerContainer, runnerCleanupCommands, runnerContainerName } from "./github-runner-container.js";
import { CONFIG_COLUMNS, configRow, EXECUTION_COLUMNS, executionRow, finishExecution, RUNNER_NOW, sqlRunnerApi } from "./github-runners-sql.js";
import type { RunnerConfigRow, RunnerExecutionRow } from "./github-runners-page.js";

export const PROVISION_MAX_ATTEMPTS = 3;
const RETRY_DELAY_SECONDS = 30;
const DOCKER_READY_ATTEMPTS = 60;
/** ProvisionGithubRunnerJob::$timeout: the preparation's commands may pull images. */
export const PROVISION_TIMEOUT_SECONDS = 900;

export const RUNNER_JOB_MESSAGES = {
  transferred: "The server was transferred to another Freeploy instance.",
  dockerNotReady: `The Docker sidecar did not start within ${DOCKER_READY_ATTEMPTS} seconds.`,
  afterAttempts: (attempt: number, message: string) => `Could not start a runner after ${attempt} attempts: ${message}`,
  attemptFailed: (attempt: number, message: string) => `Attempt ${attempt} of ${PROVISION_MAX_ATTEMPTS} failed: ${message}`,
} as const;

export interface GithubRunnerJobParams {
  kind: "github-runner";
  /** The org's uuid. */
  orgId: string;
  job: "provision" | "cleanup";
  executionId: string;
}

/** DP-224: DeregisterGithubRunnerJob's arguments. */
export interface DeregisterParams {
  kind: "github-runner-deregister";
  /** The org's uuid. */
  orgId: string;
  githubAppId: string;
  runnerId: string;
}

export type RunnerWorkflow = { create(options: { id: string; params: GithubRunnerJobParams | DeregisterParams }): Promise<unknown> };

/** DP-224: DeregisterGithubRunnerJob::dispatch() */
export async function dispatchDeregister(workflow: RunnerWorkflow | undefined, params: DeregisterParams, at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  try {
    await workflow.create({ id: `runner-deregister-${params.githubAppId}-${params.runnerId}-${at.getTime().toString(36)}`, params });
    return true;
  } catch {
    return false;
  }
}

export interface GithubRunnerJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  http: SourceHttp;
  /** Where dispatch() and dispatchQueued() start instances; absent, nothing is dispatched. */
  workflow?: RunnerWorkflow;
  /** Sleep::for(1)->second() between the sidecar's readiness checks; replaceable for tests. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** The runner API of an App (its installation token asked for by each call); replaceable for tests. */
  api?(tx: SqlExecutor, orgId: string, githubAppId: string | number): Promise<GithubRunnerApi | null>;
}

export interface RunnerJobSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** The server row's columns the jobs read. */
interface RunnerServerRow extends Record<string, unknown> {
  id: string | number;
  uuid: string;
  ip: string;
  user: string;
  server_metadata: unknown;
  is_reachable: boolean | null;
  is_usable: boolean | null;
  force_disabled: boolean | null;
  server_role: string | null;
  is_build_server: boolean | null;
}

const SERVER_SQL = `SELECT s.id, s.uuid, s.ip, s."user", s.server_metadata, ss.is_reachable, ss.is_usable, ss.force_disabled, ss.server_role, ss.is_build_server
  FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.deleted_at IS NULL AND s.id = $1`;

export async function loadRunnerServer(tx: SqlExecutor, serverId: string | number | null): Promise<RunnerServerRow | null> {
  if (serverId === null) return null;
  return (await tx.execute<RunnerServerRow>(SERVER_SQL, [serverId])).rows[0] ?? null;
}

export async function loadExecution(tx: SqlExecutor, id: string | number): Promise<RunnerExecutionRow | null> {
  const r = await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE id = $1`, [id]);
  return r.rows[0] ? executionRow(r.rows[0]) : null;
}

async function loadConfig(tx: SqlExecutor, id: string | number | null): Promise<RunnerConfigRow | null> {
  if (id === null) return null;
  const r = await tx.execute<Record<string, unknown>>(`SELECT ${CONFIG_COLUMNS} FROM deploy.github_runner_configs WHERE id = $1`, [id]);
  return r.rows[0] ? configRow(r.rows[0]) : null;
}

/** ServerSetting::effectiveServerRole()->canBuild() */
const canBuild = (s: Pick<RunnerServerRow, "server_role" | "is_build_server">): boolean => (s.server_role === "deployment" || s.server_role === "build" || s.server_role === "both" ? s.server_role !== "deployment" : Boolean(s.is_build_server));
/** Server::isLocalhost() */
const isLocalhost = (s: Pick<RunnerServerRow, "id" | "ip">): boolean => s.ip === "host.docker.internal" || String(s.id) === "0";

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const instanceSuffix = (at: Date): string => `${at.getTime().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36).padStart(4, "0")}`;

/** CleanupGithubRunnerJob::dispatch() / ProvisionGithubRunnerJob::dispatch(): one instance each time. */
export async function dispatchRunnerJob(workflow: RunnerWorkflow | undefined, params: GithubRunnerJobParams, executionUuid: string, at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  try {
    await workflow.create({ id: `runner-${params.job}-${executionUuid}-${instanceSuffix(at)}`, params });
    return true;
  } catch {
    return false;
  }
}

/** ProvisionGithubRunnerJob::dispatchQueued(): the oldest queued executions of the App, ten at most. */
export async function dispatchQueuedRunners(workflow: RunnerWorkflow | undefined, tx: SqlExecutor, orgId: string, githubAppId: string | number, limit = 10): Promise<number> {
  if (!workflow) return 0;
  const r = await tx.execute<{ id: string | number; uuid: string }>("SELECT id, uuid FROM deploy.github_runner_executions WHERE github_app_id = $1 AND status = 'queued' ORDER BY id LIMIT $2", [githubAppId, limit]);
  let n = 0;
  for (const row of r.rows) if (await dispatchRunnerJob(workflow, { kind: "github-runner", orgId, job: "provision", executionId: String(row.id) }, row.uuid)) n++;
  return n;
}

async function withDb<T>(deps: GithubRunnerJobDeps, fn: (db: TransactionalSqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await fn(db);
  } finally {
    await db.dispose();
  }
}

const apiOf = (deps: GithubRunnerJobDeps, tx: SqlExecutor, orgId: string, githubAppId: string | number): Promise<GithubRunnerApi | null> =>
  deps.api ? deps.api(tx, orgId, githubAppId) : sqlRunnerApi(tx, orgId, deps.secret, deps.http, githubAppId).api();
/** DP-224: the runner API of an App, for DeregisterGithubRunnerJob. */
export const apiOfRunnerApp = apiOf;

/** The server's commands as instant_remote_process() runs them; null when the server has no private key. */
export async function remoteOnServer(deps: GithubRunnerJobDeps, tx: SqlExecutor, orgId: string, serverId: string | number) {
  const loaded = await loadServerConnection(tx, orgId, deps.secret, serverId);
  if (!loaded) return null;
  const fetcher = deps.executorFetch(loaded.serverUuid);
  return (commands: string[], options: { throwError?: boolean; timeout?: number } = {}) => instantRemoteProcess(fetcher, loaded.conn, commands, options).then((r) => r.output);
}

// ── CleanupGithubRunnerJob ─────────────────────────────────────────────────────────────────────────────────

/**
 * CleanupGithubRunnerJob::handle(): the runner's Docker resources removed, the runner removed from GitHub (best effort),
 * and the free capacity given to the App's queued executions. A transferred server's runners are never touched.
 */
export async function cleanupRunner(deps: GithubRunnerJobDeps, orgId: string, executionId: string | number): Promise<{ cleaned: boolean }> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, orgId);
    const execution = await loadExecution(tx, executionId);
    if (!execution) return { cleaned: false };
    const server = await loadRunnerServer(tx, execution.server_id);
    if (server && isTransferredAway(server)) {
      console.warn(`Skipped GitHub runner cleanup: the server was transferred to another instance (${execution.uuid})`);
      await dispatchQueuedRunners(deps.workflow, tx, orgId, execution.github_app_id);
      return { cleaned: false };
    }
    if (server) {
      const run = await remoteOnServer(deps, tx, orgId, server.id);
      if (run) await run(runnerCleanupCommands(execution.uuid), { throwError: false });
    }
    if (execution.runner_id !== null) {
      try {
        const api = await apiOf(deps, tx, orgId, execution.github_app_id);
        if (api) await api.deleteRunner(execution.runner_id);
      } catch (e) {
        console.warn(`Could not remove GitHub runner (${execution.uuid}): ${errorText(e).slice(0, 300)}`);
      }
    }
    await dispatchQueuedRunners(deps.workflow, tx, orgId, execution.github_app_id);
    return { cleaned: true };
  });
}

// ── ProvisionGithubRunnerJob ───────────────────────────────────────────────────────────────────────────────

/**
 * reserveServer(): the least busy matching server, the execution moved to "provisioning". The execution's row and the
 * App's enabled configurations are locked, so parallel instances cannot overbook a server.
 */
export async function reserveRunnerServer(tx: SqlExecutor, executionId: string | number): Promise<{ attempt: number } | null> {
  const execution = (await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE id = $1 FOR UPDATE`, [executionId])).rows[0];
  if (!execution) return null;
  const e = executionRow(execution);
  if (e.status !== "queued") return null;
  const configs = await tx.execute<Record<string, unknown>>(
    `SELECT ${CONFIG_COLUMNS.split(", ").map((c) => `c.${c}`).join(", ")}, s.id AS s_id, s.ip AS s_ip, ss.is_reachable, ss.is_usable, ss.force_disabled, ss.server_role, ss.is_build_server
      FROM deploy.github_runner_configs c LEFT JOIN deploy.servers s ON s.id = c.server_id AND s.deleted_at IS NULL LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE c.github_app_id = $1 AND c.is_enabled ORDER BY c.id FOR UPDATE OF c`,
    [e.github_app_id],
  );
  let best: { config: RunnerConfigRow; occupied: number } | null = null;
  for (const row of configs.rows) {
    const config = configRow(row);
    if (row.s_id === null || row.s_id === undefined) continue;
    const server = { id: row.s_id as string, ip: String(row.s_ip), is_reachable: row.is_reachable as boolean | null, is_usable: row.is_usable as boolean | null, force_disabled: row.force_disabled as boolean | null, server_role: row.server_role as string | null, is_build_server: row.is_build_server as boolean | null };
    if (!matchesLabels(config.labels, e.labels ?? []) || !(config.allow_pull_requests || !e.is_pull_request) || !canBuild(server) || isLocalhost(server) || !isFunctional(server)) continue;
    const occupied = Number((await tx.execute<{ n: string | number }>("SELECT count(*) AS n FROM deploy.github_runner_executions WHERE github_runner_config_id = $1 AND status = ANY($2::text[])", [config.id, OCCUPYING_STATUSES])).rows[0]?.n ?? 0);
    // ->filter(occupied < max_runners)->sortBy('occupied')->first(): the least busy, the first of equals.
    if (occupied < config.max_runners && (best === null || occupied < best.occupied)) best = { config, occupied };
  }
  if (!best) return null;
  const attempt = e.provision_attempts + 1;
  await tx.execute(
    `UPDATE deploy.github_runner_executions SET github_runner_config_id = $2, server_id = $3, status = 'provisioning', runner_name = $4, provision_attempts = $5, updated_at = ${RUNNER_NOW} WHERE id = $1`,
    [executionId, best.config.id, best.config.server_id, runnerContainerName(e.uuid), attempt],
  );
  return { attempt };
}

/**
 * stopIfFinished(): true when the execution is gone (its runner removed from GitHub), finished, or its server was
 * transferred away (then cancelled); a finished one is cleaned up.
 */
async function stopIfFinished(deps: GithubRunnerJobDeps, tx: SqlExecutor, orgId: string, before: RunnerExecutionRow): Promise<{ stop: boolean; execution: RunnerExecutionRow | null; server: RunnerServerRow | null }> {
  const execution = await loadExecution(tx, before.id);
  if (!execution) {
    // The execution is deleted together with its server: DeregisterGithubRunnerJob::dispatch() (DP-224).
    if (before.runner_id !== null) await dispatchDeregister(deps.workflow, { kind: "github-runner-deregister", orgId, githubAppId: String(before.github_app_id), runnerId: String(before.runner_id) });
    return { stop: true, execution: null, server: null };
  }
  const server = await loadRunnerServer(tx, execution.server_id);
  if (isActiveStatus(execution.status) && !(server && isTransferredAway(server))) return { stop: false, execution, server };
  if (isActiveStatus(execution.status)) await finishExecution(tx, execution.id, "cancelled", RUNNER_JOB_MESSAGES.transferred);
  await cleanupRunner(deps, orgId, execution.id);
  return { stop: true, execution, server };
}

type Prepared = { outcome: "stop" } | { outcome: "ready"; runnerGroupId: number };

/** The preparation: the runner group, the network, images and sidecar, the sidecar's readiness. */
async function prepareRunner(deps: GithubRunnerJobDeps, orgId: string, executionId: string): Promise<Prepared> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, orgId);
    const execution = await loadExecution(tx, executionId);
    const config = execution ? await loadConfig(tx, execution.github_runner_config_id) : null;
    const server = execution ? await loadRunnerServer(tx, execution.server_id) : null;
    if (!execution || !config || !server) throw new Error("The runner's configuration or server is gone.");
    const api = await apiOf(deps, tx, orgId, execution.github_app_id);
    if (!api) throw new Error("No query results for model [App\\Models\\GithubApp].");
    const groupRow = (await tx.execute<{ runner_group_id: string | number | null }>("SELECT runner_group_id FROM deploy.github_apps WHERE id = $1", [execution.github_app_id])).rows[0];
    const stored = groupRow?.runner_group_id ?? null;
    const runnerGroupId = stored !== null && Number(stored) !== 0 ? Number(stored) : (await api.ensureRunnerGroup()).id;
    const container = new RunnerContainer(execution.uuid, config, server.user);
    const run = await remoteOnServer(deps, tx, orgId, server.id);
    if (!run) throw new Error("The server has no private key.");
    await run(container.prepareCommands(), { timeout: PROVISION_TIMEOUT_SECONDS });
    if (container.usesDind()) {
      const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
      let ready = false;
      for (let attempt = 0; attempt < DOCKER_READY_ATTEMPTS && !ready; attempt++) {
        const version = await run([container.dockerReadyCommand()], { throwError: false });
        if (version !== null && version.trim() !== "") ready = true;
        else await sleep(1000);
      }
      if (!ready) throw new Error(RUNNER_JOB_MESSAGES.dockerNotReady);
    }
    if ((await stopIfFinished(deps, tx, orgId, execution)).stop) return { outcome: "stop" };
    return { outcome: "ready", runnerGroupId };
  });
}

/**
 * The start: the runner registered at GitHub (generateJitConfig) and started with its JIT configuration, then idle.
 * The JIT configuration stays in this function: the step answers only the outcome.
 */
async function startRunner(deps: GithubRunnerJobDeps, orgId: string, executionId: string, runnerGroupId: number): Promise<{ outcome: "stop" | "idle" }> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, orgId);
    let execution = await loadExecution(tx, executionId);
    const config = execution ? await loadConfig(tx, execution.github_runner_config_id) : null;
    if (!execution || !config) throw new Error("The runner's configuration is gone.");
    const api = await apiOf(deps, tx, orgId, execution.github_app_id);
    if (!api) throw new Error("No query results for model [App\\Models\\GithubApp].");
    const runner = await api.generateJitConfig(runnerContainerName(execution.uuid), registeredLabels(config.labels), runnerGroupId);
    await tx.execute(`UPDATE deploy.github_runner_executions SET runner_id = $2, updated_at = ${RUNNER_NOW} WHERE id = $1`, [execution.id, runner.runner_id]);
    execution = { ...execution, runner_id: runner.runner_id };
    let check = await stopIfFinished(deps, tx, orgId, execution);
    if (check.stop) return { outcome: "stop" };
    // stopIfFinished() reloaded the server, so a transfer that just finished stops the start command.
    const server = check.server;
    if (!server) throw new Error("The runner's server is gone.");
    const run = await remoteOnServer(deps, tx, orgId, server.id);
    if (!run) throw new Error("The server has no private key.");
    await run(new RunnerContainer(execution.uuid, config, server.user).startCommands(runner.encoded_jit_config));
    check = await stopIfFinished(deps, tx, orgId, check.execution!);
    if (check.stop) return { outcome: "stop" };
    await tx.execute(`UPDATE deploy.github_runner_executions SET ready_at = ${RUNNER_NOW}, updated_at = ${RUNNER_NOW} WHERE id = $1 AND status = ANY($2::text[])`, [execution.id, OCCUPYING_STATUSES]);
    await tx.execute(`UPDATE deploy.github_runner_executions SET status = 'idle', updated_at = ${RUNNER_NOW} WHERE id = $1 AND status = 'provisioning'`, [execution.id]);
    return { outcome: "idle" };
  });
}

/** handleFailure(): the attempt cleaned up and queued again (the seconds to wait), or failed after the last one (null). */
async function handleProvisionFailure(deps: GithubRunnerJobDeps, orgId: string, executionId: string, message: string): Promise<{ retryInSeconds: number | null }> {
  return withDb(deps, async (db) => {
    const tx = perStatement(db, orgId);
    const execution = await loadExecution(tx, executionId);
    // Deleted with its server while it started: nothing to clean up here.
    if (!execution) return { retryInSeconds: null };
    if ((await stopIfFinished(deps, tx, orgId, execution)).stop) return { retryInSeconds: null };
    const attempt = execution.provision_attempts;
    if (attempt >= PROVISION_MAX_ATTEMPTS) {
      await tx.execute(`UPDATE deploy.github_runner_executions SET status = 'failed', error_message = $2, completed_at = ${RUNNER_NOW}, updated_at = ${RUNNER_NOW} WHERE id = $1 AND status = 'provisioning'`, [
        execution.id,
        remove_iip(RUNNER_JOB_MESSAGES.afterAttempts(attempt, message)),
      ]);
      await cleanupRunner(deps, orgId, execution.id);
      return { retryInSeconds: null };
    }
    // The retry keeps the execution uuid, so its Docker resources must be gone before it starts again.
    await cleanupRunner(deps, orgId, execution.id);
    const retried = await tx.execute(
      `UPDATE deploy.github_runner_executions SET status = 'queued', github_runner_config_id = NULL, server_id = NULL, runner_name = NULL, runner_id = NULL, ready_at = NULL, error_message = $2, updated_at = ${RUNNER_NOW}
        WHERE id = $1 AND status = 'provisioning' RETURNING id`,
      [execution.id, remove_iip(RUNNER_JOB_MESSAGES.attemptFailed(attempt, message))],
    );
    return { retryInSeconds: retried.rows.length > 0 ? RETRY_DELAY_SECONDS * attempt : null };
  });
}

/** One ProvisionGithubRunnerJob, with its retries: what each round ended with. */
export async function runProvisionJob(steps: RunnerJobSteps, deps: GithubRunnerJobDeps, params: GithubRunnerJobParams): Promise<string[]> {
  const rounds: string[] = [];
  for (let round = 1; round <= PROVISION_MAX_ATTEMPTS + 1; round++) {
    const reserved = await steps.do(`reserve ${round}`, () => withDb(deps, (db) => withOrg(db, params.orgId, (tx) => reserveRunnerServer(tx, params.executionId))));
    if (!reserved) {
      rounds.push("not reserved");
      return rounds;
    }
    let failure: string;
    try {
      const prepared = await steps.do(`prepare ${round}`, () => prepareRunner(deps, params.orgId, params.executionId));
      if (prepared.outcome === "stop") {
        rounds.push("stopped");
        return rounds;
      }
      const started = await steps.do(`start ${round}`, () => startRunner(deps, params.orgId, params.executionId, prepared.runnerGroupId));
      rounds.push(started.outcome === "idle" ? "idle" : "stopped");
      return rounds;
    } catch (e) {
      failure = errorText(e);
    }
    const handled = await steps.do(`failure ${round}`, () => handleProvisionFailure(deps, params.orgId, params.executionId, failure));
    rounds.push(handled.retryInSeconds === null ? "failed" : "queued again");
    if (handled.retryInSeconds === null) return rounds;
    await steps.sleep(`retry ${round}`, handled.retryInSeconds);
  }
  return rounds;
}

/** One "github-runner" instance of the server's Workflow. */
export async function runGithubRunnerJob(steps: RunnerJobSteps, deps: GithubRunnerJobDeps, params: GithubRunnerJobParams): Promise<string[]> {
  if (params.job === "cleanup") return [(await steps.do("cleanup", () => cleanupRunner(deps, params.orgId, params.executionId))).cleaned ? "cleaned" : "skipped"];
  return runProvisionJob(steps, deps, params);
}
