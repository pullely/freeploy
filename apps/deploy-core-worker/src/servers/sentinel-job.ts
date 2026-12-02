// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{StartSentinel,StopSentinel}.php, app/Jobs/
// CheckAndStartSentinelJob.php, app/Models/Server.php (restartSentinel, isSentinelEnabled, isFunctional) and
// app/Models/ServerSetting.php (ensureValidSentinelToken, ensureSentinelUrl) (Apache-2.0), modified.
//
// DP-178: Sentinel on a server. StartSentinel::dispatch() / restartSentinel() and StopSentinel::dispatch() are a
// "sentinel" instance of the server's Workflow (SERVER_INSTALL_WORKFLOW), one step; CheckAndStartSentinelJob runs inside
// the scheduled status check's step (status-check.ts), over the containers it read. Each read and write is its own
// transaction in the server's org. The token and the GeoIP licence are decrypted inside the step and travel only inside
// the SSH batch (the env file's content); no step answers them, and the Workflow's params hold ids only.
//
// Departures: the start lock (Cache::lock) is the Workflow instance id (one start per server and minute); the
// SentinelRestarted / SentinelSynchronized broadcasts are not sent (the console reads the status when it loads the page).
import { findSentinelServer, markSentinelStarted, resetSentinelHeartbeat, setSentinelCustomUrl, setSentinelToken, withOrg, type SentinelServerRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { loadServerConnection } from "../deployments/sql.js";
import { effectiveServerRole, isTransferredAway } from "./service.js";
import {
  generateSentinelToken,
  SENTINEL_URL_MISSING,
  SENTINEL_VERSION,
  sentinelNeedsStart,
  sentinelPushUrl,
  startSentinelCommands,
  STOP_SENTINEL_COMMAND,
  tokenNamesServer,
} from "./sentinel.js";

export interface SentinelParams {
  kind: "sentinel";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  action: "start" | "restart" | "stop";
}

export interface SentinelDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  /** DEPLOY_CONSOLE_URL: the push endpoint is derived from it (sentinel.ts). */
  consoleUrl: string | undefined;
}

/** What a step answers: never the token. */
export interface SentinelResult {
  action: SentinelParams["action"] | "check";
  ran: boolean;
  /** Why nothing ran, or what failed (the remote error's message, without the batch). */
  reason: string | null;
  version?: string;
}

async function inOrg<T>(deps: Pick<SentinelDeps, "db">, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const isSwarm = (s: SentinelServerRow): boolean => Boolean(s.is_swarm_manager) || Boolean(s.is_swarm_worker);
const isBuildServer = (s: SentinelServerRow): boolean => effectiveServerRole({ server_role: s.server_role, is_build_server: s.is_build_server }) === "build";

/** Server::isSentinelEnabled(): Sentinel is on every server but build servers, Swarm, disabled and transferred-away ones. */
export const sentinelEnabledFor = (s: SentinelServerRow): boolean => !isBuildServer(s) && !isSwarm(s) && !s.force_disabled && !isTransferredAway({ server_metadata: s.server_metadata });
/** Server::isFunctional() */
export const sentinelServerFunctional = (s: Pick<SentinelServerRow, "is_reachable" | "is_usable" | "force_disabled" | "ip">): boolean =>
  Boolean(s.is_reachable) && Boolean(s.is_usable) && !s.force_disabled && !["1.2.3.4", "0.0.0.0", "::"].includes(s.ip);

const proxyType = (proxy: unknown): string | null => {
  const p = typeof proxy === "string" ? (() => { try { return JSON.parse(proxy) as unknown; } catch { return null; } })() : proxy;
  const type = p && typeof p === "object" ? (p as { type?: unknown }).type : null;
  return typeof type === "string" ? type : null;
};

interface Loaded {
  server: SentinelServerRow;
  conn: ExecutorConn | null;
}

async function load(deps: SentinelDeps, orgId: string, serverId: string): Promise<Loaded | null> {
  return inOrg(deps, orgId, async (tx) => {
    const server = await findSentinelServer(tx, serverId);
    if (!server) return null;
    const connection = await loadServerConnection(tx, orgId, deps.secret, server.id);
    return { server, conn: connection?.conn ?? null };
  });
}

/** StopSentinel: `docker rm -f coolify-sentinel` (throwError false), then the heartbeat reset. */
async function stop(deps: SentinelDeps, orgId: string, l: Loaded): Promise<void> {
  if (l.conn) await instantRemoteProcess(deps.executorFetch(l.server.uuid), l.conn, [STOP_SENTINEL_COMMAND], { throwError: false });
  await inOrg(deps, orgId, (tx) => resetSentinelHeartbeat(tx, l.server.id, false));
}

/**
 * StartSentinel::handle() / start(): nothing on a Swarm or build server; a restart stops it first; the token made valid
 * (and naming the server: Freeploy's), the push URL saved when it was blank, the heartbeat reset and waiting, the batch,
 * then is_sentinel_enabled. Throws what the batch throws.
 */
export async function startSentinel(deps: SentinelDeps, orgId: string, serverId: string, restart: boolean): Promise<SentinelResult> {
  const action = restart ? "restart" : "start";
  const l = await load(deps, orgId, serverId);
  if (!l) return { action, ran: false, reason: "Server not found." };
  if (isSwarm(l.server) || isBuildServer(l.server)) return { action, ran: false, reason: "Sentinel does not run on Swarm or build servers." };
  if (!l.conn) return { action, ran: false, reason: "The server has no private key." };
  if (!deps.secret) return { action, ran: false, reason: "DEPLOY_ENCRYPTION_KEY is not set." };
  const secret = deps.secret;
  if (restart) await stop(deps, orgId, l);
  const prepared = await inOrg(deps, orgId, async (tx) => {
    // $server->refresh(): the settings saved meanwhile.
    const s = (await findSentinelServer(tx, serverId))!;
    const tokenCipher = columnCipher(tx, orgId, secret, "server_settings.sentinel_token");
    let stored: string | null = null;
    try {
      stored = s.sentinel_token ? await tokenCipher.decrypt(s.sentinel_token) : null;
    } catch {
      stored = null;
    }
    let token: string;
    if (stored !== null && (await tokenNamesServer(secret, stored, s.uuid))) token = stored;
    else {
      token = await generateSentinelToken(secret, s.uuid);
      await setSentinelToken(tx, s.id, await tokenCipher.encrypt(token));
    }
    const pushUrl = sentinelPushUrl(s.sentinel_custom_url, deps.consoleUrl);
    if (pushUrl === null) return null;
    if (!s.sentinel_custom_url) await setSentinelCustomUrl(tx, s.id, pushUrl);
    let license: string | null = null;
    if (s.geoip_maxmind_license_key) {
      try {
        license = await columnCipher(tx, orgId, secret, "server_settings.geoip_maxmind_license_key").decrypt(s.geoip_maxmind_license_key);
      } catch {
        license = null;
      }
    }
    const commands = startSentinelCommands({
      token,
      pushUrl,
      proxyType: proxyType(s.proxy),
      isBuildServer: isBuildServer(s),
      isSwarm: isSwarm(s),
      isLocalhost: s.ip === "host.docker.internal",
      settings: { ...s, geoip_maxmind_license_key: license },
      version: SENTINEL_VERSION,
    });
    await resetSentinelHeartbeat(tx, s.id, true);
    return commands;
  });
  if (prepared === null) return { action, ran: false, reason: SENTINEL_URL_MISSING };
  await instantRemoteProcess(deps.executorFetch(l.server.uuid), l.conn, prepared, { throwError: true });
  await inOrg(deps, orgId, (tx) => markSentinelStarted(tx, serverId));
  return { action, ran: true, reason: null, version: SENTINEL_VERSION };
}

/** StopSentinel::run() */
export async function stopSentinel(deps: SentinelDeps, orgId: string, serverId: string): Promise<SentinelResult> {
  const l = await load(deps, orgId, serverId);
  if (!l) return { action: "stop", ran: false, reason: "Server not found." };
  await stop(deps, orgId, l);
  return { action: "stop", ran: true, reason: null };
}

/**
 * CheckAndStartSentinelJob::handle() inside a status check: when Sentinel is on for the functional server, it is started
 * again when its container (as the check read it) is missing, not running, unhealthy, or it stalled. Never throws: a
 * failed start waits for the next check.
 */
export async function checkAndStartSentinel(deps: SentinelDeps, orgId: string, serverId: string, state: { Status?: unknown; Health?: { Status?: unknown } | null } | null, now = Date.now()): Promise<SentinelResult> {
  try {
    const server = await inOrg(deps, orgId, (tx) => findSentinelServer(tx, serverId));
    if (!server || !sentinelEnabledFor(server) || !sentinelServerFunctional(server)) return { action: "check", ran: false, reason: "Sentinel is not enabled." };
    const why = sentinelNeedsStart(state, server, now);
    if (why === null) return { action: "check", ran: false, reason: null };
    const started = await startSentinel(deps, orgId, serverId, true);
    return { ...started, action: "check", reason: started.ran ? why : started.reason };
  } catch (e) {
    return { action: "check", ran: false, reason: e instanceof Error ? e.message.slice(0, 200) : "failed" };
  }
}

export interface SentinelSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
}

/** One "sentinel" instance of the server's Workflow: the action, one step. */
export async function runSentinelJob(steps: SentinelSteps, deps: SentinelDeps, params: SentinelParams): Promise<SentinelResult> {
  return JSON.parse(
    await steps.do(`sentinel ${params.action}`, async () =>
      JSON.stringify(params.action === "stop" ? await stopSentinel(deps, params.orgId, params.serverId) : await startSentinel(deps, params.orgId, params.serverId, params.action === "restart")),
    ),
  ) as SentinelResult;
}

type ServerWorkflow = { create(options: { id: string; params: SentinelParams }): Promise<unknown> };

/** The instance id: one Sentinel action per server and minute (StartSentinel's lock). */
export const sentinelInstanceId = (serverUuid: string, action: SentinelParams["action"], at: Date): string => `sentinel-${action}-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`;

/** StartSentinel::dispatch() / StopSentinel::dispatch(): false without the Workflow, or when one is already queued this minute. */
export async function dispatchSentinel(workflow: ServerWorkflow | undefined, serverUuid: string, params: SentinelParams, at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  try {
    await workflow.create({ id: sentinelInstanceId(serverUuid, params.action, at), params });
    return true;
  } catch {
    return false;
  }
}
