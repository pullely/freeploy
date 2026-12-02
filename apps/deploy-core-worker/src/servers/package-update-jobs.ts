// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ServerPatchCheckJob.php (whole), app/Listeners/
// FinishServerPackagesUpdate.php, app/Actions/Server/{UpdatePackage,RemoveUnusedPackages,RebootServer}.php (the
// remote_process() they start, the check after a reboot) and bootstrap/helpers/remoteProcess.php (remote_process)
// (Apache-2.0), modified.
//
// DP-237: the server Workflow's package jobs.
//
// - A "patch-check" instance is ServerPatchCheckJob: WithoutOverlapping per server (600 seconds, not released: an
//   overlapping check is dropped), then handle() — a server another instance manages is skipped; a server that is not
//   functional stores "Server is not reachable or not ready." for a manual check only; else CheckUpdates
//   (servers/package-updates.ts) over the server's SshSession, the result saved (saveResult(): an error keeps only the
//   osId and the package manager), ServerPatchCheck to the org's channels when the check fails after one that did not,
//   or when a scheduled check finds updates. The "running" mark of a manual check is forgotten when it ends. The check
//   after a reboot is the same instance with a five-minute sleep first.
// - A "packages-update" instance is the remote_process() that UpdatePackage and RemoveUnusedPackages start (an
//   Activity that CoolifyTask runs): their commands over the server's SshSession, one step, then
//   FinishServerPackagesUpdate — a new manual patch check and, where the server can be scanned, a manual host scan.
//   Coolify's activity log is the server's `server-packages-update:{id}` cache entry: the outcome, the exit code and
//   the end of the output, which the Patching page shows; its "running" mark is the page's progress.
//
// Departures: ServerPatchCheckFinished and ServerPackagesUpdateFinished are not broadcast (the pages show the result
// when they are loaded again) and the audit lines (`ui.server.packages_update_finished`) are not written (DP-241's
// audit sink is not wired to them yet). Nothing secret is in a step's result or the instance's params: the steps answer a word.
import {
  addImageScanCache,
  findServerPatchState,
  findServerSshState,
  forgetImageScanCache,
  forgetImageScanCacheIf,
  putImageScanCache,
  saveServerPatchCheck,
  withOrg,
  type DeployServerSshStateRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { execBatch, instantRemoteProcess, remoteErrorMessage, sudoCommands, type ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { escapeshellarg } from "../deployments/php.js";
import { sqlServerSsh } from "./connection-sql.js";
import { serverStatus, serverTransferredAway } from "./connection.js";
import { isFunctional } from "./service.js";
import { checkUpdates, PACKAGE_MESSAGES, patchCheckJob, patchCheckSave, removeUnusedCommands, updatePackageCommands, type PatchCheckOutcome, type PatchResult } from "./package-updates.js";
import { dispatchManualHostScan } from "../image-scan/host-scan.js";
import { scanEnvOf } from "../image-scan/scan-jobs.js";
import type { NotificationInput } from "../notifications/payloads.js";
import type { PatchData } from "../notifications/payloads-servers.js";

export interface PatchCheckParams {
  kind: "patch-check";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  /** A check a user started (the Patching page, after an update or a reboot): saved for a server that is not functional, never notified for its updates. */
  manual: boolean;
  /** RebootServer: the check waits until the server is back. */
  delaySeconds?: number;
}

export interface PackagesUpdateParams {
  kind: "packages-update";
  orgId: string;
  serverId: string;
  /** UpdatePackage ("update") or RemoveUnusedPackages ("remove_unused"). */
  action: "update" | "remove_unused";
  /** The checked package names (UpdatePackage's), none for all. */
  packages: string[];
  all: boolean;
  packageManager: string;
}

export type PackageJobParams = PatchCheckParams | PackagesUpdateParams;

type ServerWorkflow = { create(options: { id: string; params: import("./install-sql.js").ServerWorkflowParams }): Promise<unknown> };

export interface PackageJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  /** The server's Workflow, for the checks that follow an update; absent, nothing follows. */
  workflow?: ServerWorkflow;
  /** Team::notify() of ServerPatchCheck (its channels' `server_patch` toggles decide); absent, nothing is sent. */
  notify?(orgId: string, input: NotificationInput): Promise<void>;
  now?: () => Date;
}

export interface PackageJobSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** ServerPatchCheckJob::runningCacheKey() */
export const patchCheckRunningKey = (serverUuid: string): string => `server-patch-check-running:${serverUuid}`;
/** dispatchManual(): the mark lives 15 minutes. */
export const PATCH_CHECK_RUNNING_SECONDS = 15 * 60;
/** WithoutOverlapping('server-patch-check-'.uuid)->expireAfter(600) */
const overlapKey = (serverUuid: string): string => `server-patch-check-${serverUuid}`;
const OVERLAP_SECONDS = 600;
/** RebootServer: ServerPatchCheckJob::dispatch($server, true)->delay(now()->addMinutes(5)) */
export const REBOOT_CHECK_DELAY_SECONDS = 300;

/** The activity of a package update: its outcome, its exit code and the end of its output. */
export const packagesUpdateKey = (serverId: string | number): string => `server-packages-update:${serverId}`;
/** While a package update runs (the activity monitor's progress). */
export const packagesUpdateRunningKey = (serverId: string | number): string => `server-packages-update-running:${serverId}`;
/** remote_process()'s timeout: config('constants.ssh.command_timeout'). */
export const PACKAGES_UPDATE_TIMEOUT_SECONDS = 3600;
const ACTIVITY_SECONDS = 7 * 24 * 3600;
const OUTPUT_TAIL = 8000;

export interface PackagesUpdateActivity {
  action: "update" | "remove_unused";
  packages: string[] | "all" | "unused";
  status: "finished" | "failed";
  exit_code: number | null;
  output: string;
  finished_at: string;
}

async function inOrg<T>(deps: PackageJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** An executor whose every statement is one transaction in the org: nothing stays open while a command runs. */
function perStatement(db: TransactionalSqlExecutor, orgId: string): SqlExecutor {
  return { execute: (sql: string, params?: unknown[]) => withOrg(db, orgId, (tx) => tx.execute(sql, params)) } as SqlExecutor;
}

const functional = (row: DeployServerSshStateRow): boolean => isFunctional({ is_reachable: row.is_reachable, is_usable: row.is_usable, force_disabled: row.force_disabled, ip: row.ip } as Parameters<typeof isFunctional>[0]);

/** saveResult(): the JSON the `array` cast writes ([] for an empty array). */
const resultJson = (result: PatchResult | []): string => JSON.stringify(result);

/** ServerPatchCheckJob::handle() of one server, under WithoutOverlapping. */
export async function patchCheck(deps: PackageJobDeps, params: PatchCheckParams): Promise<"checked" | "skipped" | "overlapping" | "gone"> {
  const db = deps.db();
  try {
    const tx = perStatement(db, params.orgId);
    const state = await findServerSshState(tx, params.serverId);
    if (state === null) return "gone";
    const token = crypto.randomUUID();
    if (!(await addImageScanCache(tx, params.orgId, overlapKey(state.uuid), { owner: token }, OVERLAP_SECONDS))) return "overlapping";
    try {
      let outcome: PatchCheckOutcome;
      try {
        const previousError = (await findServerPatchState(tx, params.serverId))?.patch_check_error ?? null;
        outcome = await patchCheckJob({ transferredAway: serverTransferredAway(state), functional: functional(state), previousError }, params.manual, async () => {
          const ssh = await sqlServerSsh(tx, params.orgId, deps.secret, (uuid) => deps.executorFetch(uuid))(params.serverId);
          const connection = await loadServerConnection(tx, params.orgId, deps.secret, params.serverId);
          return checkUpdates(
            async () => (ssh === null ? false : serverStatus(ssh)),
            async (commands, throwError) => {
              if (connection === null) throw new Error("The server has no private key.");
              return (await instantRemoteProcess(deps.executorFetch(connection.serverUuid), connection.conn, commands, { throwError })).output;
            },
          );
        });
      } catch (e) {
        outcome = { save: patchCheckSave({ error: e instanceof Error ? e.message : String(e) }), notify: null };
      }
      if (outcome.save !== null) await saveServerPatchCheck(tx, params.serverId, resultJson(outcome.save.result), outcome.save.error);
      try {
        if (outcome.notify !== null) await deps.notify?.(params.orgId, { class: "ServerPatchCheck", input: { server: { uuid: state.uuid, name: state.name }, patchData: outcome.notify as PatchData } });
      } catch (e) {
        // handle()'s catch: what failed is the check's error.
        const failed = patchCheckSave({ error: e instanceof Error ? e.message : String(e) });
        await saveServerPatchCheck(tx, params.serverId, resultJson(failed.result), failed.error);
      }
      return outcome.save === null ? "skipped" : "checked";
    } finally {
      await forgetImageScanCache(tx, patchCheckRunningKey(state.uuid));
      await forgetImageScanCacheIf(tx, overlapKey(state.uuid), "owner", token);
    }
  } finally {
    await db.dispose();
  }
}

export async function runPatchCheckJob(steps: PackageJobSteps, deps: PackageJobDeps, params: PatchCheckParams): Promise<string> {
  if (params.delaySeconds !== undefined && params.delaySeconds > 0) await steps.sleep("wait for the server", params.delaySeconds);
  return steps.do("check for updates", () => patchCheck(deps, params));
}

/** The instance id: one check per server and minute (a reboot's own), so a second request in the minute joins the first. */
export const patchCheckInstanceId = (serverUuid: string, at: Date, afterReboot = false): string => `patch-check-${afterReboot ? "reboot-" : ""}${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

export async function dispatchPatchCheck(workflow: ServerWorkflow, serverUuid: string, params: PatchCheckParams, at: Date = new Date()): Promise<void> {
  try {
    await workflow.create({ id: patchCheckInstanceId(serverUuid, at, params.delaySeconds !== undefined), params });
  } catch {
    // Queued already.
  }
}

/** dispatchManual(): marked as running (in the caller's transaction), so the Patching page shows the progress. */
export async function markPatchCheckRunning(tx: SqlExecutor, orgId: string, serverUuid: string): Promise<void> {
  await putImageScanCache(tx, orgId, patchCheckRunningKey(serverUuid), true, PATCH_CHECK_RUNNING_SECONDS);
}

// ── the package update ──────────────────────────────────────────────────────

/** The commands of an update or a removal, from its params (the request checked them). */
export function packagesUpdateCommands(params: Pick<PackagesUpdateParams, "action" | "packages" | "all" | "packageManager">): string[] | null {
  if (params.action === "remove_unused") return removeUnusedCommands(params.packageManager);
  return updatePackageCommands(params.packageManager, params.all ? null : params.packages.map(escapeshellarg).join(" "));
}

/** The remote_process() of the update: the commands, then the activity stored. */
export async function runPackagesUpdate(deps: PackageJobDeps, params: PackagesUpdateParams): Promise<"finished" | "failed" | "gone"> {
  const loaded = await inOrg(deps, params.orgId, (tx) => loadServerConnection(tx, params.orgId, deps.secret, params.serverId));
  const commands = packagesUpdateCommands(params);
  const record = (activity: Omit<PackagesUpdateActivity, "action" | "packages" | "finished_at">) =>
    inOrg(deps, params.orgId, (tx) =>
      putImageScanCache(
        tx,
        params.orgId,
        packagesUpdateKey(params.serverId),
        { action: params.action, packages: params.action === "remove_unused" ? "unused" : params.all ? "all" : params.packages, ...activity, finished_at: (deps.now ?? (() => new Date()))().toISOString() } satisfies PackagesUpdateActivity,
        ACTIVITY_SECONDS,
      ),
    );
  if (loaded === null || commands === null) {
    await record({ status: "failed", exit_code: null, output: loaded === null ? "The server has no private key." : PACKAGE_MESSAGES.osNotSupported });
    return loaded === null ? "gone" : "failed";
  }
  let status: "finished" | "failed" = "failed";
  let exitCode: number | null = null;
  let output = "";
  try {
    const r = await execBatch(deps.executorFetch(loaded.serverUuid), loaded.conn, sudoCommands(loaded.conn, commands), PACKAGES_UPDATE_TIMEOUT_SECONDS);
    exitCode = r.error ? null : r.exitCode;
    output = [...r.stdout, ...r.stderr].join("\n");
    if (r.error) output = `${output}\n${r.error}`.trim();
    else if (r.exitCode !== 0 && output.trim() === "") output = remoteErrorMessage("", r.exitCode);
    status = !r.error && r.exitCode === 0 ? "finished" : "failed";
  } catch (e) {
    output = e instanceof Error ? e.message : String(e);
  }
  await record({ status, exit_code: exitCode, output: output.length > OUTPUT_TAIL ? output.slice(-OUTPUT_TAIL) : output });
  return status;
}

/** FinishServerPackagesUpdate: the update's mark forgotten, a new manual patch check and, where it can run, a manual host scan. */
export async function finishPackagesUpdate(deps: PackageJobDeps, params: PackagesUpdateParams): Promise<"ok" | "gone"> {
  const at = (deps.now ?? (() => new Date()))();
  const server = await inOrg(deps, params.orgId, async (tx) => {
    await forgetImageScanCache(tx, packagesUpdateRunningKey(params.serverId));
    const state = await findServerSshState(tx, params.serverId);
    if (state === null) return null;
    if (deps.workflow) await markPatchCheckRunning(tx, params.orgId, state.uuid);
    return state;
  });
  if (server === null) return "gone";
  if (!deps.workflow) return "ok";
  await dispatchPatchCheck(deps.workflow, server.uuid, { kind: "patch-check", orgId: params.orgId, serverId: params.serverId, manual: true }, at);
  // ImageRescanJob::canRunOn($server): scanning on, managed here, functional.
  const scan = await scanEnvOf(deps, params.orgId, params.serverId);
  if (scan !== null && scan.server.settings.is_image_scan_enabled === true && !scan.server.transferredAway && scan.server.functional) {
    await dispatchManualHostScan(scan.store, deps.workflow, { ...scan.server, uuid: server.uuid }, { kind: "host-scan", orgId: params.orgId, serverId: params.serverId }, at);
  }
  return "ok";
}

export async function runPackagesUpdateJob(steps: PackageJobSteps, deps: PackageJobDeps, params: PackagesUpdateParams): Promise<string> {
  let outcome = "failed";
  try {
    outcome = await steps.do("update packages", () => runPackagesUpdate(deps, params));
  } finally {
    await steps.do("finish the update", () => finishPackagesUpdate(deps, params));
  }
  return outcome;
}

/** One update per server and minute. */
export const packagesUpdateInstanceId = (serverUuid: string, at: Date): string => `packages-update-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

/** remote_process()'s dispatch: false when it did not start (another update of the server started this minute). */
export async function dispatchPackagesUpdate(workflow: ServerWorkflow, serverUuid: string, params: PackagesUpdateParams, at: Date = new Date()): Promise<boolean> {
  try {
    await workflow.create({ id: packagesUpdateInstanceId(serverUuid, at), params });
    return true;
  } catch {
    return false;
  }
}

/** The running mark of an update, set in the request's transaction (as long as the update may run, and a little longer). */
export async function markPackagesUpdateRunning(tx: SqlExecutor, orgId: string, serverId: string | number): Promise<void> {
  await putImageScanCache(tx, orgId, packagesUpdateRunningKey(serverId), true, PACKAGES_UPDATE_TIMEOUT_SECONDS + 600);
}
