// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/remoteProcess.php (instant_remote_process) (Apache-2.0),
// modified.
//
// One server's commands from a request (DP-150): what a Livewire method or an API controller runs with
// instant_remote_process() and waits for — creating or removing a Docker network, `docker login`, writing a file. The
// batch goes to the server's SshSession (apps/ssh-executor) as the deployments' and the proxy's do; anything long
// (pulling images, scans) runs in the server's Workflow instead. Content a command reads — a password, a certificate —
// travels inside the batch (base64 on the remote shell's stdin, as Coolify writes it), never as an SSH argument, and
// is never logged. DP-162: a server reached as an SSH user that is not root gets each command with sudo, as
// instant_remote_process() and DockerRegistryLogins give it.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findServerSshState } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { execBatch, instantRemoteProcess, RemoteProcessError, sudoCommands, type ExecResult, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { SERVER_CONNECTION_MESSAGES } from "./connection.js";

export interface ServerRemote {
  /**
   * instant_remote_process($commands, $server, $throwError, $no_sudo): the trimmed output, or the error it throws.
   * DP-162: with sudo for a non-root SSH user, unless `noSudo`.
   */
  run(commands: string[], throwError?: boolean, timeout?: number, noSudo?: boolean): Promise<string | null>;
  /** Process::run() of one SSH batch, as DockerRegistryLogins::run() reads it: stdout, stderr and the exit code. */
  exec(commands: string[], timeout?: number): Promise<ExecResult>;
}

/** A server's ServerRemote by its id; null when the server is not the org's. */
export type ServerRemoteOf = (serverId: string | number) => Promise<ServerRemote | null>;

/**
 * The ServerRemote of one connection. Without a connection (the server has no private key) a batch that must succeed
 * fails with Coolify's message and one that may fail gives null, as instant_remote_process() would.
 */
export function serverRemote(fetcher: ExecutorFetch, connection: () => Promise<ExecutorConn | null>): ServerRemote {
  const conn = connection;
  return {
    async run(commands, throwError = true, timeout, noSudo = false) {
      const c = await conn();
      if (!c) {
        if (!throwError) return null;
        throw new RemoteProcessError(SERVER_CONNECTION_MESSAGES.noPrivateKey, 255);
      }
      return (await instantRemoteProcess(fetcher, c, commands, { throwError, noSudo, ...(timeout ? { timeout } : {}) })).output;
    },
    async exec(commands, timeout) {
      const c = await conn();
      if (!c) return { stdout: [], stderr: [], exitCode: 255, hostKey: null, error: SERVER_CONNECTION_MESSAGES.noPrivateKey };
      // DP-162: DockerRegistryLogins::run(): parseCommandsByLineForSudo() for a non-root SSH user.
      return execBatch(fetcher, c, sudoCommands(c, commands), timeout);
    },
  };
}

/** The ServerRemoteOf an org's transaction when the worker has the SSH executor (env.SSH_SESSION); else null. */
export function serverRemoteOf(tx: SqlExecutor, orgId: string, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">): ServerRemoteOf | null {
  const namespace = env.SSH_SESSION;
  if (!namespace) return null;
  return async (serverId) => {
    const uuid = (await findServerSshState(tx, serverId))?.uuid;
    if (uuid === undefined) return null;
    let loaded: Promise<ExecutorConn | null> | null = null;
    return serverRemote(sessionFetch(namespace, uuid), () => (loaded ??= loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverId).then((l) => l?.conn ?? null)));
  };
}
