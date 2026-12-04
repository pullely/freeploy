// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/InstallSysbox.php (handle: remote_process of
// installCommands()) and bootstrap/helpers/remoteProcess.php (remote_process) (Apache-2.0), modified.
//
// DP-222: the installation InstallSysbox::run() hands to remote_process() — an Activity that CoolifyTask runs — is a
// "sysbox-install" instance of the server's Workflow, one step: InstallSysbox's commands over the server's SshSession.
// The page's checks ran first (servers/github-runners-page.ts installSysbox()); the instance carries the architecture
// and the daemon configuration they found, nothing secret. Its outcome is what the page's Sysbox check reads next.
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { execBatch, remoteErrorMessage, sudoCommands, type ExecutorFetch } from "../executor.js";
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
  /**
   * DP-269: the Activity's log — the commands' output lines in the order they came (stdout and stderr), the last
   * SYSBOX_INSTALL_LOG_LIMIT characters; absent from an instance that ran before it.
   */
  output?: string;
}

/** What the activity monitor keeps of the log (a Workflow step's answer is bounded). */
export const SYSBOX_INSTALL_LOG_LIMIT = 200_000;

/** The log's last `limit` characters. */
export const sysboxInstallLog = (lines: string[], limit = SYSBOX_INSTALL_LOG_LIMIT): string => {
  const text = lines.join("\n");
  return text.length > limit ? text.slice(text.length - limit) : text;
};

export async function runSysboxInstallJob(steps: SysboxInstallSteps, deps: SysboxInstallDeps, params: SysboxInstallParams): Promise<SysboxInstallResult> {
  const answer = await steps.do("install sysbox", async () => {
    const db = deps.db();
    let loaded: Awaited<ReturnType<typeof loadServerConnection>>;
    try {
      loaded = await withOrg(db, params.orgId, (tx) => loadServerConnection(tx, params.orgId, deps.secret, params.serverId));
    } finally {
      await db.dispose();
    }
    if (!loaded) return JSON.stringify({ ran: false, message: "The server has no private key.", output: "" });
    // remote_process(): the commands as instant_remote_process() runs them, each output line kept for the activity log.
    const lines: string[] = [];
    try {
      const r = await execBatch(deps.executorFetch(loaded.serverUuid), loaded.conn, sudoCommands(loaded.conn, sysboxInstallCommands(params.architecture, params.daemonConfig)), SYSBOX_INSTALL_TIMEOUT_SECONDS, (_stream, line) => void lines.push(line));
      const message = r.error ?? (r.exitCode !== 0 ? remoteErrorMessage(r.stderr.join("\n"), r.exitCode) : null);
      return JSON.stringify({ ran: message === null, message: message === null ? null : message.slice(0, 500), output: sysboxInstallLog(lines) });
    } catch (e) {
      return JSON.stringify({ ran: false, message: (e instanceof Error ? e.message : String(e)).slice(0, 500), output: sysboxInstallLog(lines) });
    }
  });
  return JSON.parse(answer) as SysboxInstallResult;
}

type ServerWorkflow = {
  create(options: { id: string; params: SysboxInstallParams }): Promise<unknown>;
  get?(id: string): Promise<{ status(): Promise<{ status: string; output?: unknown; error?: unknown }> }>;
};

/** One installation per server and minute. */
export const sysboxInstallInstanceId = (serverUuid: string, at: Date): string => `sysbox-install-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

/** The installation's Activity: the instance id (DP-269: the activity monitor asks for it), or null when it did not start. */
export async function dispatchSysboxInstall(workflow: ServerWorkflow | undefined, serverUuid: string, params: SysboxInstallParams, at: Date = new Date()): Promise<string | null> {
  if (!workflow) return null;
  try {
    const id = sysboxInstallInstanceId(serverUuid, at);
    await workflow.create({ id, params });
    return id;
  } catch {
    return null;
  }
}

/** The activity monitor's view of the installation: Coolify's Activity status (ProcessStatus) and its log. */
export interface SysboxInstallActivity {
  /** queued, in_progress, finished, error (ProcessStatus); killed for a terminated instance. */
  status: "queued" | "in_progress" | "finished" | "error" | "killed";
  output: string;
  /** Whether the activity ended: the monitor stops polling and the page checks Sysbox again ('sysboxInstalled'). */
  done: boolean;
}

/** An activity id of this server's installations only. */
export const isSysboxInstallOf = (serverUuid: string, id: string): boolean =>
  id.startsWith(`sysbox-install-${serverUuid}-`) && /^[0-9a-z]{1,12}$/.test(id.slice(`sysbox-install-${serverUuid}-`.length));

/** The installation's Activity, from its Workflow instance; null when it is not known. */
export async function sysboxInstallActivity(workflow: ServerWorkflow | undefined, id: string): Promise<SysboxInstallActivity | null> {
  if (!workflow?.get) return null;
  let s: { status: string; output?: unknown; error?: unknown };
  try {
    s = await (await workflow.get(id)).status();
  } catch {
    return null;
  }
  const result = s.output && typeof s.output === "object" ? (s.output as Partial<SysboxInstallResult>) : null;
  switch (s.status) {
    case "queued":
    case "waiting":
      return { status: "queued", output: "", done: false };
    case "complete": {
      const log = result?.output ?? "";
      const failure = result && !result.ran && result.message ? result.message : null;
      return { status: result?.ran === false ? "error" : "finished", output: failure && !log.includes(failure) ? (log ? `${log}\n${failure}` : failure) : log, done: true };
    }
    case "errored":
      return { status: "error", output: typeof s.error === "object" && s.error && "message" in s.error ? String((s.error as { message: unknown }).message) : "", done: true };
    case "terminated":
      return { status: "killed", output: "", done: true };
    case "unknown":
      return null;
    default:
      return { status: "in_progress", output: "", done: false };
  }
}
