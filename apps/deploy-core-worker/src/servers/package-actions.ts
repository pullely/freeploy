// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Concerns/ManagesServerPackageUpdates.php (rebootServer,
// removeUnusedPackages, runUpdate, ensureManagedHere), app/Livewire/Server/Security/Patches.php (checkForUpdates,
// updateAllPackages, updatePackage, updateSelectedPackages) and app/Actions/Server/{UpdatePackage,RemoveUnusedPackages,
// RebootServer}.php (handle) (Apache-2.0), modified.
//
// DP-237: the package actions of a server's pages (the Patching page and the Vulnerabilities page's host section), in
// the request's transaction: Coolify's checks and toasts; what UpdatePackage and RemoveUnusedPackages queue
// (remote_process) is a "packages-update" instance of the server's Workflow, started after the commit; RebootServer's
// command runs here over the SSH executor and its later patch check is a "patch-check" instance that sleeps five
// minutes first; ServerPatchCheckJob::dispatchManual() is the running mark here and a "patch-check" instance after the
// commit. Without the SSH executor and the server's Workflow an action answers 501 once Coolify's own checks passed.
// The audit lines of a request that succeeded are request-audit.ts's (DP-252); a reboot that ran and failed is marked
// `failed`, and the handler records its `result: failed` line (DP-340, audit/action-lines.ts).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { instantRemoteProcess } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { serverSshOf } from "./connection-sql.js";
import { serverStatus } from "./connection.js";
import { PACKAGE_MESSAGES, rebootServerRun, removeUnusedCommands, removeUnusedPackagesRun, updatePackage } from "./package-updates.js";
import {
  dispatchPackagesUpdate,
  dispatchPatchCheck,
  markPackagesUpdateRunning,
  markPatchCheckRunning,
  REBOOT_CHECK_DELAY_SECONDS,
  type PackagesUpdateParams,
} from "./package-update-jobs.js";

export const PACKAGE_ACTION_MESSAGES = {
  managedElsewhere: "This server is managed by another Freeploy instance.",
  checkFirst: 'Run "Check for updates" first.',
  rebootStarted: "Reboot started. The server is back in a few minutes, and Freeploy then checks it again.",
  /** Patches::updatePackage() */
  noUpdate: "This package has no update in the last check.",
  /** Patches::updateSelectedPackages() */
  selectFirst: "Select the packages to update.",
  /** runUpdate(): UpdatePackage's array answer without an error. */
  somethingWrong: "Something went wrong.",
} as const;

/** One server as the actions read it in the request. */
export interface PackageActionServer {
  id: string;
  uuid: string;
  transferredAway: boolean;
  functional: boolean;
  /** server_settings.patch_check_result */
  patchResult: Record<string, unknown> | null;
}

export type PackageActionAnswer =
  /**
   * A toast of a 200 (the dispatch('success' | 'error') of the component); DP-340: `failed` when the action ran and
   * failed (RebootServer::run() threw), which writes its `result: failed` line.
   */
  | { kind: "toast"; type: "success" | "error"; message: string; failed?: true }
  /** The update or the check started: what runs after the commit; the page shows its progress. */
  | { kind: "started"; after: () => Promise<void> }
  /** A 501: the step needs the SSH executor and the server's Workflow. */
  | { kind: "unavailable" };

const error = (message: string): PackageActionAnswer => ({ kind: "toast", type: "error", message });
const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Whether the worker can run a package job: the SSH executor and the server's Workflow are bound. */
export const canRunPackageJobs = (env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">): boolean => Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW && env.PLATFORM_DB);

const savedPackageManager = (server: PackageActionServer): string | null => (typeof server.patchResult?.package_manager === "string" ? server.patchResult.package_manager : null);

/** serverStatus() of the server, in the request. */
async function reachable(tx: SqlExecutor, orgId: string, env: Env, serverId: string): Promise<boolean> {
  const ssh = await serverSshOf(tx, orgId, env)?.(serverId);
  return ssh ? serverStatus(ssh) : false;
}

function startUpdate(tx: SqlExecutor, orgId: string, env: Env, server: PackageActionServer, params: Omit<PackagesUpdateParams, "kind" | "orgId" | "serverId">): PackageActionAnswer {
  return {
    kind: "started",
    after: async () => {
      await dispatchPackagesUpdate(env.SERVER_INSTALL_WORKFLOW!, server.uuid, { kind: "packages-update", orgId, serverId: server.id, ...params });
    },
  };
}

/** runUpdate(): ensureManagedHere(), the saved check's package manager and OS, then UpdatePackage::run(). */
export async function runUpdate(tx: SqlExecutor, orgId: string, env: Env, server: PackageActionServer, update: { all: boolean; packages: string[] }): Promise<PackageActionAnswer> {
  if (server.transferredAway) return error(PACKAGE_ACTION_MESSAGES.managedElsewhere);
  const packageManager = savedPackageManager(server);
  const osId = server.patchResult?.osId;
  if (!packageManager || typeof osId !== "string" || osId === "" || osId === "0") return error(PACKAGE_ACTION_MESSAGES.checkFirst);
  if (!canRunPackageJobs(env)) return { kind: "unavailable" };
  const plan = await updatePackage(() => reachable(tx, orgId, env, server.id), packageManager, update.packages, update.all);
  if ("error" in plan) return error(plan.error);
  await markPackagesUpdateRunning(tx, orgId, server.id);
  return startUpdate(tx, orgId, env, server, { action: "update", packages: plan.packages, all: update.all, packageManager });
}

/** removeUnusedPackages(): ensureManagedHere(), then RemoveUnusedPackages::run() with the saved check's package manager. */
export async function removeUnusedPackages(tx: SqlExecutor, orgId: string, env: Env, server: PackageActionServer): Promise<PackageActionAnswer> {
  if (server.transferredAway) return error(PACKAGE_ACTION_MESSAGES.managedElsewhere);
  const packageManager = savedPackageManager(server);
  if (removeUnusedCommands(packageManager) === null) return error(PACKAGE_MESSAGES.removeUnsupported);
  if (!canRunPackageJobs(env)) return { kind: "unavailable" };
  let run: Awaited<ReturnType<typeof removeUnusedPackagesRun>>;
  try {
    run = await removeUnusedPackagesRun(() => reachable(tx, orgId, env, server.id), packageManager);
  } catch (e) {
    return error(errorMessage(e));
  }
  if ("error" in run) return error(run.error);
  await markPackagesUpdateRunning(tx, orgId, server.id);
  return startUpdate(tx, orgId, env, server, { action: "remove_unused", packages: [], all: false, packageManager: packageManager! });
}

/**
 * rebootServer(): ensureManagedHere(), then RebootServer::run() — assertNotTransferredAway(), isFunctional(), the
 * command (its marker, or "The reboot could not be started."), then the check five minutes later.
 */
export async function rebootServer(tx: SqlExecutor, orgId: string, env: Env, server: PackageActionServer): Promise<PackageActionAnswer> {
  if (server.transferredAway) return error(PACKAGE_ACTION_MESSAGES.managedElsewhere);
  // DP-340: from here on RebootServer::run() runs, and its exception writes `ui.server.reboot_requested` with
  // `result: failed` (ensureManagedHere() above is outside its try).
  const runFailed = (message: string): PackageActionAnswer => ({ kind: "toast", type: "error", message, failed: true });
  if (!server.functional) return runFailed(PACKAGE_MESSAGES.notReady);
  if (!canRunPackageJobs(env)) return { kind: "unavailable" };
  let failed: string | null;
  try {
    const connection = await loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, server.id);
    if (connection === null) return runFailed("The server has no private key.");
    const fetch = sessionFetch(env.SSH_SESSION!, connection.serverUuid);
    failed = await rebootServerRun(server, async (commands, throwError) => (await instantRemoteProcess(fetch, connection.conn, commands, { throwError })).output);
  } catch (e) {
    failed = errorMessage(e);
  }
  if (failed !== null) return runFailed(failed);
  const at = new Date();
  return {
    kind: "started",
    after: async () => {
      await dispatchPatchCheck(env.SERVER_INSTALL_WORKFLOW!, server.uuid, { kind: "patch-check", orgId, serverId: server.id, manual: true, delaySeconds: REBOOT_CHECK_DELAY_SECONDS }, at);
    },
  };
}

/** Patches::checkForUpdates(): ensureManagedHere(), then ServerPatchCheckJob::dispatchManual(). */
export async function checkForUpdates(tx: SqlExecutor, orgId: string, env: Env, server: PackageActionServer): Promise<PackageActionAnswer> {
  if (server.transferredAway) return error(PACKAGE_ACTION_MESSAGES.managedElsewhere);
  if (!canRunPackageJobs(env)) return { kind: "unavailable" };
  await markPatchCheckRunning(tx, orgId, server.uuid);
  return {
    kind: "started",
    after: async () => {
      await dispatchPatchCheck(env.SERVER_INSTALL_WORKFLOW!, server.uuid, { kind: "patch-check", orgId, serverId: server.id, manual: true });
    },
  };
}
