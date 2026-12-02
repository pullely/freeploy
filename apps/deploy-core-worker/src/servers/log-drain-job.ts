// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{StartLogDrain,StopLogDrain}.php (their dispatch from
// app/Http/Controllers/Api/ServerLogDrainsController.php) and app/Jobs/ServerCheckJob.php (checkLogDrainContainer)
// (Apache-2.0), modified.
//
// DP-179: StartLogDrain::dispatch() / StopLogDrain::dispatch() are a "log-drain" instance of the server's Workflow, one
// step; checkLogDrainContainer runs inside the scheduled status check's step (status-check.ts), over the container it
// read. The keys and the custom configuration are decrypted inside the step and travel only in the SSH batch; no step
// answers them, and the Workflow's params hold ids only.
import { findLogDrainServer, listLogDrainServiceNetworks, withOrg, type LogDrainServerRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorFetch } from "../executor.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { loadServerConnection } from "../deployments/sql.js";
import { isLogDrainEnabled, logDrainNeedsStart, startLogDrainPlan, STOP_LOG_DRAIN_COMMAND, type LogDrainInput } from "./log-drain.js";
import { sentinelServerFunctional } from "./sentinel-job.js";

export interface LogDrainParams {
  kind: "log-drain";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  action: "start" | "stop";
}

export interface LogDrainDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
}

/** What a step answers: never a key. */
export interface LogDrainResult {
  action: LogDrainParams["action"] | "check";
  ran: boolean;
  message: string | null;
}

/** StartLogDrain's commands may pull Fluent Bit: Coolify's command timeout. */
export const LOG_DRAIN_TIMEOUT_SECONDS = 600;

async function inOrg<T>(deps: Pick<LogDrainDeps, "db">, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** A settings column decrypted; null when empty or it does not decrypt. */
async function reveal(tx: SqlExecutor, orgId: string, secret: string | undefined, column: string, stored: string | null): Promise<string | null> {
  if (stored === null || stored === "") return null;
  try {
    return await columnCipher(tx, orgId, secret, `server_settings.${column}`).decrypt(stored);
  } catch {
    return null;
  }
}

/** StartLogDrain's input from the server's row: the keys and the custom configuration decrypted, its services' networks. */
export async function logDrainInputOf(tx: SqlExecutor, orgId: string, secret: string | undefined, s: LogDrainServerRow): Promise<LogDrainInput> {
  return {
    ...s,
    serverName: s.name,
    logdrain_newrelic_license_key: await reveal(tx, orgId, secret, "logdrain_newrelic_license_key", s.logdrain_newrelic_license_key),
    logdrain_axiom_api_key: await reveal(tx, orgId, secret, "logdrain_axiom_api_key", s.logdrain_axiom_api_key),
    logdrain_custom_config: await reveal(tx, orgId, secret, "logdrain_custom_config", s.logdrain_custom_config),
    serviceNetworks: await listLogDrainServiceNetworks(tx, s.id),
  };
}

/** StartLogDrain::run() / StopLogDrain::run() on the server as it is stored now. Throws what they throw. */
export async function runLogDrain(deps: LogDrainDeps, orgId: string, serverId: string, action: LogDrainParams["action"]): Promise<LogDrainResult> {
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const server = await findLogDrainServer(tx, serverId);
    if (!server) return null;
    const connection = await loadServerConnection(tx, orgId, deps.secret, server.id);
    return { server, conn: connection?.conn ?? null, input: action === "start" ? await logDrainInputOf(tx, orgId, deps.secret, server) : null };
  });
  if (!loaded) return { action, ran: false, message: "Server not found." };
  if (!loaded.conn) return { action, ran: false, message: "The server has no private key." };
  const fetcher = deps.executorFetch(loaded.server.uuid);
  if (action === "stop") {
    await instantRemoteProcess(fetcher, loaded.conn, [STOP_LOG_DRAIN_COMMAND], { throwError: false });
    return { action, ran: true, message: null };
  }
  const plan = startLogDrainPlan(loaded.input!);
  if (plan.kind === "none") return { action, ran: false, message: plan.message };
  if (plan.kind === "stop") {
    await instantRemoteProcess(fetcher, loaded.conn, [STOP_LOG_DRAIN_COMMAND], { throwError: false });
    return { action, ran: true, message: plan.message };
  }
  await instantRemoteProcess(fetcher, loaded.conn, plan.commands, { throwError: true, timeout: LOG_DRAIN_TIMEOUT_SECONDS });
  return { action, ran: true, message: null };
}

/**
 * ServerCheckJob::checkLogDrainContainer() inside a status check: on a functional server with a Fluent Bit drain on, the
 * drain started again when coolify-log-drain is missing, not running or outdated. Never throws.
 */
export async function checkLogDrainContainer(deps: LogDrainDeps, orgId: string, serverId: string, container: Parameters<typeof logDrainNeedsStart>[1]): Promise<LogDrainResult> {
  try {
    const server = await inOrg(deps, orgId, (tx) => findLogDrainServer(tx, serverId));
    if (!server || !sentinelServerFunctional(server) || logDrainNeedsStart(server, container) === null) return { action: "check", ran: false, message: null };
    const started = await runLogDrain(deps, orgId, serverId, "start");
    return { ...started, action: "check" };
  } catch (e) {
    return { action: "check", ran: false, message: e instanceof Error ? e.message.slice(0, 200) : "failed" };
  }
}

export interface LogDrainSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
}

/** One "log-drain" instance of the server's Workflow: the action, one step. */
export async function runLogDrainJob(steps: LogDrainSteps, deps: LogDrainDeps, params: LogDrainParams): Promise<LogDrainResult> {
  return JSON.parse(await steps.do(`log drain ${params.action}`, async () => JSON.stringify(await runLogDrain(deps, params.orgId, params.serverId, params.action)))) as LogDrainResult;
}

type ServerWorkflow = { create(options: { id: string; params: LogDrainParams }): Promise<unknown> };

/** The instance id: one action per server and minute (the API's saves of one minute run the drain once). */
export const logDrainInstanceId = (serverUuid: string, action: LogDrainParams["action"], at: Date): string => `log-drain-${action}-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

/** ServerLogDrainsController's StartLogDrain::dispatch() or StopLogDrain::dispatch(), as the saved flags say. */
export async function dispatchLogDrain(workflow: ServerWorkflow | undefined, serverUuid: string, orgId: string, serverId: string, flags: Parameters<typeof isLogDrainEnabled>[0], at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  const action = isLogDrainEnabled(flags) ? "start" : "stop";
  try {
    await workflow.create({ id: logDrainInstanceId(serverUuid, action, at), params: { kind: "log-drain", orgId, serverId, action } });
    return true;
  } catch {
    return false;
  }
}
