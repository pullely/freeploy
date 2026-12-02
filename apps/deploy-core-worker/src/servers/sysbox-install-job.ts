// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/InstallSysbox.php (handle: remote_process of
// installCommands()) and bootstrap/helpers/remoteProcess.php (remote_process) (Apache-2.0), modified.
//
// DP-222: the installation InstallSysbox::run() hands to remote_process() — an Activity that CoolifyTask runs — is a
// "sysbox-install" instance of the server's Workflow, one step: InstallSysbox's commands over the server's SshSession.
// The page's checks ran first (servers/github-runners-page.ts installSysbox()); the instance carries the architecture
// and the daemon configuration they found, nothing secret. Its outcome is what the page's Sysbox check reads next.
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sysboxInstallCommands } from "./github-runners.js";

export interface SysboxInstallParams {
  kind: "sysbox-install";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  architecture: string;
  daemonConfig: string | null;
}

export interface SysboxInstallDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
}

/** remote_process()'s timeout: config('constants.ssh.command_timeout'). */
export const SYSBOX_INSTALL_TIMEOUT_SECONDS = 3600;

export interface SysboxInstallSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
}

/** What the step answers: whether the commands ran, and why not. */
export interface SysboxInstallResult {
  ran: boolean;
  message: string | null;
}

export async function runSysboxInstallJob(steps: SysboxInstallSteps, deps: SysboxInstallDeps, params: SysboxInstallParams): Promise<SysboxInstallResult> {
  const answer = await steps.do("install sysbox", async () => {
    const db = deps.db();
    let loaded: Awaited<ReturnType<typeof loadServerConnection>>;
    try {
      loaded = await withOrg(db, params.orgId, (tx) => loadServerConnection(tx, params.orgId, deps.secret, params.serverId));
    } finally {
      await db.dispose();
    }
    if (!loaded) return JSON.stringify({ ran: false, message: "The server has no private key." });
    try {
      await instantRemoteProcess(deps.executorFetch(loaded.serverUuid), loaded.conn, sysboxInstallCommands(params.architecture, params.daemonConfig), { throwError: true, timeout: SYSBOX_INSTALL_TIMEOUT_SECONDS });
      return JSON.stringify({ ran: true, message: null });
    } catch (e) {
      return JSON.stringify({ ran: false, message: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
    }
  });
  return JSON.parse(answer) as SysboxInstallResult;
}

type ServerWorkflow = { create(options: { id: string; params: SysboxInstallParams }): Promise<unknown> };

/** One installation per server and minute. */
export const sysboxInstallInstanceId = (serverUuid: string, at: Date): string => `sysbox-install-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

export async function dispatchSysboxInstall(workflow: ServerWorkflow | undefined, serverUuid: string, params: SysboxInstallParams, at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  try {
    await workflow.create({ id: sysboxInstallInstanceId(serverUuid, at), params });
    return true;
  } catch {
    return false;
  }
}
