// The rows and the executor behind servers/connection.ts (DP-126): one server of one org, in the caller's
// transaction, reached through its SshSession. The connection itself (address, decrypted key, pinned host key) is
// deployments/sql.ts's loadServerConnection(), which deployments and databases use too.
import { createSqlExecutor, type SqlExecutor, type TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { findServerSshState, mergeServerMetadata, pinServerSshHostKey, setServerPrivateKey, setServerSshHostKeyPending, updateServerSshSettings, updateServerValidation, withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import type { ExecutorFetch } from "../executor.js";
import { validateServer, type ServerSsh, type ValidationOutcome } from "./connection.js";
import { sqlValidationLimiter, ValidationThrottled } from "./validation-limit.js";
import { installInstanceId, type InstallJob } from "./install.js";
import { startProxyAfterValidation, type ProxyAction } from "./proxy.js";
import { sqlProxyStore } from "./proxy-sql.js";

/** One server's ServerSsh by its id; null when the server is not the org's. */
export type ServerSshAccess = (serverId: string | number) => Promise<ServerSsh | null>;

/** What starts the installation Workflow for a server (env.SERVER_INSTALL_WORKFLOW, DP-128). */
export type InstallStarter = (server: { id: string | number; uuid: string }, job: InstallJob) => Promise<void>;

/** What starts the proxy after a validation (DP-129): ServerSsh.startProxy of the server. */
export type ProxyStarter = (ssh: ServerSsh, server: { id: string | number; uuid: string }) => Promise<void>;

export function sqlServerSsh(tx: SqlExecutor, orgId: string, secret: string | undefined, fetcherOf: (serverUuid: string) => ExecutorFetch, startInstall?: InstallStarter, startProxy?: ProxyStarter): ServerSshAccess {
  return async (serverId) => {
    const first = await findServerSshState(tx, serverId);
    if (!first) return null;
    const ssh: ServerSsh = {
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
    if (startProxy) ssh.startProxy = () => startProxy(ssh, { id: first.id, uuid: first.uuid });
    return ssh;
  };
}

/** A proxy Workflow instance's id: the server's uuid, the action and the time (at most 64 characters of [A-Za-z0-9_-]). */
export const proxyInstanceId = (serverUuid: string, action: ProxyAction, now: Date): string => `proxy-${action}-${serverUuid}-${now.getTime()}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

/** Starts the proxy's Workflow instance for an action (StartProxy::dispatch, RestartProxyJob::dispatch, StopProxy::dispatch). */
export type ProxyDispatcher = (server: { id: string | number; uuid: string }, action: ProxyAction) => Promise<void>;

export function proxyDispatcherOf(orgId: string, env: Pick<Env, "SERVER_INSTALL_WORKFLOW">): ProxyDispatcher | undefined {
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  if (!workflow) return undefined;
  return async (server, action) => {
    await workflow.create({ id: proxyInstanceId(server.uuid, action, new Date()), params: { kind: "proxy", orgId, serverId: String(server.id), action } });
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
  const dispatch = proxyDispatcherOf(orgId, env);
  // ValidateAndInstall / ValidateAndInstallServerJob: CheckProxy, the networks, then StartProxy::dispatch().
  const startProxy: ProxyStarter | undefined = dispatch ? (ssh, server) => startProxyAfterValidation({ ssh, store: sqlProxyStore(tx, server.id) }, () => dispatch(server, "start")).then(() => undefined) : undefined;
  return sqlServerSsh(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, (uuid) => sessionFetch(namespace, uuid), startInstall, startProxy);
}

/**
 * An executor whose every statement is one transaction confined to the org. DP-290: what a validation runs over, so
 * that no transaction stays open while a command runs on the server — a server that answers slowly then holds no row
 * lock, and what the validation saved (the cleared logs, is_reachable, is_usable) is kept even when it is cut short.
 */
export function perStatement(db: TransactionalSqlExecutor, orgId: string): SqlExecutor {
  return { execute: (sql, params) => withOrg(db, orgId, (tx) => tx.execute(sql, params)) } as SqlExecutor;
}

/** DP-290: validateServerInOrg() over its own per-statement executor (the API's validate), never inside a transaction. */
export async function validateServerPerStatement(
  env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">,
  orgId: string,
  serverId: string | number,
  flow: "action" | "job",
  install: boolean,
  /** The database to use (tests); by default one of its own, disposed after. */
  given?: TransactionalSqlExecutor,
): Promise<ValidationOutcome | null> {
  if (given) return validateServerInOrg(perStatement(given, orgId), orgId, env, serverId, flow, install);
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await validateServerInOrg(perStatement(db, orgId), orgId, env, serverId, flow, install);
  } finally {
    await db.dispose();
  }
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
