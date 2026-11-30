// The rows and the executor behind servers/connection.ts (DP-126): one server of one org, in the caller's
// transaction, reached through its SshSession. The connection itself (address, decrypted key, pinned host key) is
// deployments/sql.ts's loadServerConnection(), which deployments and databases use too.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findServerSshState, mergeServerMetadata, pinServerSshHostKey, setServerPrivateKey, setServerSshHostKeyPending, updateServerSshSettings, updateServerValidation } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import type { ExecutorFetch } from "../executor.js";
import { validateServer, type ServerSsh, type ValidationOutcome } from "./connection.js";
import { sqlValidationLimiter, ValidationThrottled } from "./validation-limit.js";
import { installInstanceId, type InstallJob } from "./install.js";

/** One server's ServerSsh by its id; null when the server is not the org's. */
export type ServerSshAccess = (serverId: string | number) => Promise<ServerSsh | null>;

/** What starts the installation Workflow for a server (env.SERVER_INSTALL_WORKFLOW, DP-128). */
export type InstallStarter = (server: { id: string | number; uuid: string }, job: InstallJob) => Promise<void>;

export function sqlServerSsh(tx: SqlExecutor, orgId: string, secret: string | undefined, fetcherOf: (serverUuid: string) => ExecutorFetch, startInstall?: InstallStarter): ServerSshAccess {
  return async (serverId) => {
    const first = await findServerSshState(tx, serverId);
    if (!first) return null;
    return {
      fetcher: fetcherOf(first.uuid),
      limiter: sqlValidationLimiter(tx),
      ...(startInstall ? { installer: (job: InstallJob) => startInstall({ id: first.id, uuid: first.uuid }, job) } : {}),
      store: {
        load: async () => {
          const row = await findServerSshState(tx, serverId);
          if (!row) return null;
          const connection = row.private_key ? await loadServerConnection(tx, orgId, secret, serverId) : null;
          return { row, conn: connection?.conn ?? null };
        },
        saveSettings: (changes) => updateServerSshSettings(tx, serverId, changes),
        pinHostKey: (key, source) => pinServerSshHostKey(tx, serverId, key, source),
        setPendingHostKey: (key) => setServerSshHostKeyPending(tx, serverId, key),
        saveServer: (changes) => updateServerValidation(tx, serverId, changes),
        mergeMetadata: (metadata) => mergeServerMetadata(tx, serverId, metadata),
        setPrivateKey: async (keyId) => {
          await setServerPrivateKey(tx, serverId, keyId);
        },
      },
    };
  };
}

/**
 * The ServerSshAccess of an org's transaction when the worker has the SSH executor (env.SSH_SESSION); else none. With
 * the installation Workflow (env.SERVER_INSTALL_WORKFLOW) a validation with installation starts one instance of it.
 */
export function serverSshOf(tx: SqlExecutor, orgId: string, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY" | "SERVER_INSTALL_WORKFLOW">): ServerSshAccess | undefined {
  const namespace = env.SSH_SESSION;
  if (!namespace) return undefined;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const startInstall: InstallStarter | undefined = workflow
    ? async (server, job) => {
        await workflow.create({ id: installInstanceId(server.uuid, new Date()), params: { orgId, serverId: String(server.id), ...job } });
      }
    : undefined;
  return sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, (uuid) => sessionFetch(namespace, uuid), startInstall);
}

/**
 * The API's ValidateServer::dispatch() (`flow` "action") and ValidateAndInstallServerJob::dispatch() ("job"), run
 * now rather than queued: the answer is the outcome, which validation_logs keeps. Null without the SSH executor or
 * when the server is gone; a failure of the executor itself is an outcome too, as a failed job is.
 */
export async function validateServerInOrg(tx: SqlExecutor, orgId: string, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY" | "SERVER_INSTALL_WORKFLOW">, serverId: string | number, flow: "action" | "job", install: boolean): Promise<ValidationOutcome | null> {
  const ssh = await serverSshOf(tx, orgId, env)?.(serverId);
  if (!ssh) return null;
  try {
    return await validateServer(ssh, flow, install);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), status: 422 };
  }
}

/**
 * Server::throttleValidation($teamId, $ip) where no server's steps run yet (the API's validate, instant_validate on
 * create and update, DP-127): the seconds of Retry-After when a limit is reached, else null (one attempt counted).
 * Nothing is counted without the SSH executor: nothing connects then.
 */
export async function throttleValidationInOrg(tx: SqlExecutor, env: Pick<Env, "SSH_SESSION">, ip: string | null | undefined): Promise<number | null> {
  if (!env.SSH_SESSION) return null;
  try {
    await sqlValidationLimiter(tx).throttle(ip);
    return null;
  } catch (e) {
    if (e instanceof ValidationThrottled) return e.seconds;
    throw e;
  }
}
