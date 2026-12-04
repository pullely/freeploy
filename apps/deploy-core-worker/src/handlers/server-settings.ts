// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{Advanced,DockerCleanup,LogDrains,Swarm,Sentinel}.php,
// app/Livewire/Server/Sentinel/Show.php and app/Policies/ServerPolicy.php (update, viewSentinel,
// manageSentinel) (Apache-2.0), modified.
//
// /v1/organizations/{org}/deploy/servers/{uuid}/… — the server settings pages
// that only read and write deploy.server_settings. Routed and authorized by
// handleServers (servers.ts):
//
//   GET   /advanced                         Advanced
//   PATCH /advanced                         Advanced::submit, or instantSave with { instantSave: true }
//   GET   /docker-cleanup                   DockerCleanup
//   PATCH /docker-cleanup                   DockerCleanup::submit / instantSave
//   POST  /docker-cleanup/run               DockerCleanup::manualCleanup — DP-146: a "cleanup" instance of the
//                                           server's Workflow where SSH_SESSION and it are bound; else 501
//   GET   /log-drains                       LogDrains (keys and Fluent Bit config only for writers)
//   PATCH /log-drains                       LogDrains::submit, or instantSave (the Status listboxes): the fields
//                                           saved; stopping the drain (and enabling CloudWatch) runs over SSH
//                                           (DP-151), and so does starting a Fluent Bit drain (DP-179: StartLogDrain;
//                                           its refusal or failure rolls the enabled flags back, 422); anything
//                                           without SSH_SESSION: the enabled flags rolled back, 501
//   GET   /swarm                            Swarm
//   PATCH /swarm                            Swarm::instantSave
//   GET   /sentinel                         Sentinel/Show + Sentinel (viewSentinel: writers only)
//   PATCH /sentinel                         Sentinel::submit / instantSave: saved; Sentinel restarted while it is on (DP-178)
//   POST  /sentinel/restart                 Sentinel::restartSentinel — a "sentinel" Workflow instance (DP-178; 501 without)
//   POST  /sentinel/regenerate-token        Sentinel::regenerateSentinelToken: saved; restarted while it is on (DP-178)
//   POST  /sentinel/restore-defaults        Sentinel::restoreDefaultConfiguration: saved; restarted (DP-178)
//   GET   /metrics[?interval=N]             Charts::mount + loadData: the settings and Sentinel's series over N minutes,
//                                           read over SSH (DP-178)
//   PATCH /metrics                          Charts::saveMetricsSettings: saved; Sentinel restarted while it is on (DP-178)
//   POST  /metrics/toggle                   Charts::toggleMetrics: Sentinel started or restarted (DP-178; 501 without)
//   GET   /swap                             DP-333 (Freeploy's): the swap settings (deploy.server_swap_settings)
//   PATCH /swap                             { swapOnInstall, swapSizeMb }: saved
//   POST  /swap/create                      the swap script run now over SSH_SESSION (servers/swap.ts; 501 without)
//
// DP-330: GET /servers/fleet-metrics?range=24h|7d|30d[&server=uuid] (fleetMetricsRoute(): the global Metrics page).
import type { Env } from "../env.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg, loadKek, orgDek, decryptField, encryptField, findServerByUuid, findServerSettings, updateServerSettings, orgUsesSwarm, listDockerCleanupExecutions, listLogDrainServiceNetworks, listMetricsServers, findServerSwapSettings, saveServerSwapSettings, type OrgDek } from "@saas/db/deploy";
import { errorResponse, successResponse, validationError } from "../http.js";
import { dispatchDockerCleanup } from "../servers/docker-cleanup.js";
import { serverRemoteOf } from "../servers/remote.js";
import { dispatchSentinel } from "../servers/sentinel-job.js";
import {
  logDrainFlags,
  readFleetServer,
  METRICS_MAX_INTERVAL_MINUTES,
  saveMetricsSettings,
  showMetrics,
  toggleMetrics,
  regenerateSentinelToken,
  restartSentinel,
  restoreSentinelDefaults,
  runDockerCleanup,
  saveAdvanced,
  saveDockerCleanup,
  saveLogDrains,
  saveSentinel,
  saveSwarm,
  showAdvanced,
  showDockerCleanup,
  showLogDrains,
  showSentinel,
  showSwarm,
  type FieldCipher,
  type ServerSettingsContext,
  type ServerSettingsStore,
} from "../servers/settings.js";
import { fleetPage, fleetRange, mapBounded, type FleetMetricsPage } from "../servers/fleet-metrics.js";
import { createSwapNow, saveSwap, showSwap, validateSwap } from "../servers/swap.js";
import { validateAdvanced, validateDockerCleanup, validateLogDrains, validateMetricsSettings, validateSentinel, validateSwarm } from "../servers/settings-validation.js";

/** Runs fn with one org's server settings store, in one transaction confined to that org. */
export type ServerSettingsRunner = <T>(env: Env, orgId: string, fn: (ctx: ServerSettingsContext) => Promise<T>) => Promise<T>;

function sqlStore(tx: SqlExecutor, orgId: string): ServerSettingsStore {
  return {
    // DP-333
    swapSettings: (id) => findServerSwapSettings(tx, id),
    saveSwapSettings: (id, s) => saveServerSwapSettings(tx, orgId, id, s),
    findServer: (uuid) => findServerByUuid(tx, uuid),
    settings: (id) => findServerSettings(tx, id),
    update: (id, changes) => updateServerSettings(tx, id, changes),
    usesSwarm: () => orgUsesSwarm(tx),
    cleanupExecutions: (id) => listDockerCleanupExecutions(tx, id),
    logDrainServiceNetworks: (id) => listLogDrainServiceNetworks(tx, id),
    metricsServers: () => listMetricsServers(tx),
  };
}

/** The org's data key, looked up on first use; each value bound to its column. */
function sqlCipher(tx: SqlExecutor, orgId: string, secret: string | undefined): FieldCipher {
  let dek: Promise<OrgDek> | null = null;
  const key = () => (dek ??= loadKek(secret).then((kek) => orgDek(tx, orgId, kek)));
  return {
    encrypt: async (column, plaintext) => encryptField(await key(), column, plaintext),
    decrypt: async (column, stored) => decryptField(await key(), column, stored),
  };
}

/** One org's server settings context over its transaction (DP-212: also the resource metrics' and the canvas usage's). */
export function serverSettingsContextOf(tx: SqlExecutor, orgId: string, env: Env): ServerSettingsContext {
  return {
    store: sqlStore(tx, orgId),
    cipher: sqlCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY),
    remote: serverRemoteOf(tx, orgId, env),
    sentinel: { secret: env.DEPLOY_ENCRYPTION_KEY, consoleUrl: env.DEPLOY_CONSOLE_URL, canRestart: canQueueSentinel(env) },
  };
}

export const runServerSettingsInOrg: ServerSettingsRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn(serverSettingsContextOf(tx, orgId, env)));
  } finally {
    await db.dispose();
  }
};

/** Charts::$interval and Metrics::$interval: minutes, 5 unless the page asks for another (1 to 30 days). */
export function metricsInterval(query: URLSearchParams | undefined): number {
  const asked = Number(query?.get("interval") ?? "5");
  return Number.isInteger(asked) && asked >= 1 && asked <= METRICS_MAX_INTERVAL_MINUTES ? asked : 5;
}

/** DP-178: a Sentinel start, restart or stop can be queued (the SSH executor and the server's Workflow are bound). */
export const canQueueSentinel = (env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW);

/** DP-178: StartSentinel::dispatch($server, true) once the save's transaction is done. */
export async function queueSentinelRestart(env: Env, orgId: string, restart: { serverId: string; serverUuid: string } | undefined): Promise<void> {
  if (!restart) return;
  await dispatchSentinel(env.SERVER_INSTALL_WORKFLOW, restart.serverUuid, { kind: "sentinel", orgId, serverId: restart.serverId, action: "restart" });
}

export const SETTINGS_SECTIONS = ["advanced", "docker-cleanup", "log-drains", "swarm", "sentinel", "metrics", "swap"] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** The POST actions below a section. */
export const SETTINGS_ACTIONS: Readonly<Record<string, readonly string[]>> = {
  "docker-cleanup": ["run"],
  sentinel: ["restart", "regenerate-token", "restore-defaults"],
  metrics: ["toggle"],
  // DP-333: Create swap now.
  swap: ["create"],
};

/** Which policy action a settings route needs: Sentinel is viewSentinel / manageSentinel (team admin). */
export function settingsNeedsWrite(section: SettingsSection, method: string): boolean {
  return method !== "GET" || section === "sentinel";
}

export interface SettingsCall {
  env: Env;
  orgId: string;
  requestId: string;
  uuid: string;
  section: SettingsSection;
  action: string | null;
  body: Record<string, unknown>;
  method: string;
  canWrite: boolean;
  notFound: () => Response;
  /** DP-178: the query string (the metrics' `interval`). */
  query?: URLSearchParams;
}

/** One settings route, once handleServers has authorized it. */
export async function serverSettingsRoute(c: SettingsCall, runner: ServerSettingsRunner): Promise<Response> {
  const { env, orgId, requestId, uuid, body } = c;
  const run = <T>(fn: (ctx: ServerSettingsContext) => Promise<T>) => runner(env, orgId, fn);
  const ok = <T>(data: T | null | false, extra: Record<string, unknown> = {}) => (data ? successResponse({ ...(data as object), ...extra }, requestId) : c.notFound());
  const instant = body.instantSave === true;

  if (c.action === "run") {
    // DP-146: DockerCleanupJob::dispatch() once the transaction is done.
    const queued = await run((ctx) => runDockerCleanup(ctx, uuid, Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW)));
    if (!queued) return c.notFound();
    const q = queued.queue;
    await dispatchDockerCleanup(env.SERVER_INSTALL_WORKFLOW, q.serverUuid, { kind: "cleanup", orgId, serverId: q.serverId, trigger: "manual", deleteUnusedVolumes: q.deleteUnusedVolumes, deleteUnusedNetworks: q.deleteUnusedNetworks });
    // DP-267: what ui.server.docker_cleanup_started records (the stored switches the cleanup runs with).
    return ok({ message: queued.message, deleteUnusedVolumes: q.deleteUnusedVolumes, deleteUnusedNetworks: q.deleteUnusedNetworks });
  }
  // DP-178: each queues its restart after the transaction.
  const restarted = async <T extends { restart?: { serverId: string; serverUuid: string } }>(saved: T | null | false): Promise<T | null | false> => {
    if (saved) await queueSentinelRestart(env, orgId, saved.restart);
    return saved;
  };
  if (c.action === "toggle") return ok(await restarted(await run((ctx) => toggleMetrics(ctx, uuid))));
  if (c.action === "restart") return ok(await restarted(await run((ctx) => restartSentinel(ctx, uuid))));
  if (c.action === "regenerate-token") return ok(await restarted(await run((ctx) => regenerateSentinelToken(ctx, uuid))));
  if (c.action === "restore-defaults") return ok(await restarted(await run((ctx) => restoreSentinelDefaults(ctx, uuid))));
  if (c.action === "create") {
    // DP-333: the swap script over SSH_SESSION on the server, now.
    const r = await run((ctx) => createSwapNow(ctx, uuid));
    if (!r) return c.notFound();
    if ("error" in r) return errorResponse(r.status === 501 ? "unsupported" : "validation_failed", r.error, r.status, requestId);
    return ok(r.created);
  }

  const read = c.method === "GET";
  switch (c.section) {
    case "advanced": {
      if (read) return ok(await run((ctx) => showAdvanced(ctx, uuid)), { canUpdate: c.canWrite });
      const v = validateAdvanced(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await run((ctx) => saveAdvanced(ctx, uuid, v.input, instant)));
    }
    case "docker-cleanup": {
      if (read) return ok(await run((ctx) => showDockerCleanup(ctx, uuid)), { canUpdate: c.canWrite });
      const v = validateDockerCleanup(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await run((ctx) => saveDockerCleanup(ctx, uuid, v.input, instant)));
    }
    case "log-drains": {
      if (read) return ok(await run((ctx) => showLogDrains(ctx, uuid, c.canWrite)), { canUpdate: c.canWrite });
      // customValidation() reads the stored enabled flags for those the body leaves out.
      const r = await run(async (ctx) => {
        const flags = await logDrainFlags(ctx, uuid);
        if (!flags) return null;
        const v = validateLogDrains(body, flags);
        return v.ok ? { saved: await saveLogDrains(ctx, uuid, v.input, instant) } : { invalid: v.errors };
      });
      if (r && "invalid" in r) return validationError(requestId, r.invalid);
      // Starting or stopping the drain failed (needs SSH; DP-179: or StartLogDrain refused or failed): Coolify's error
      // toast, the flags as they were.
      if (r?.saved?.failed && r.saved.error !== undefined) return errorResponse("validation_failed", r.saved.error, 422, requestId);
      if (r?.saved?.failed) return errorResponse("unsupported", r.saved.unavailable ?? "", 501, requestId);
      return ok(r?.saved ?? null);
    }
    case "swarm": {
      if (read) return ok(await run((ctx) => showSwarm(ctx, uuid)), { canUpdate: c.canWrite });
      const v = validateSwarm(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await run((ctx) => saveSwarm(ctx, uuid, v.input)));
    }
    case "sentinel": {
      if (read) return ok(await run((ctx) => showSentinel(ctx, uuid)), { canUpdate: c.canWrite });
      const v = validateSentinel(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await restarted(await run((ctx) => saveSentinel(ctx, uuid, v.input, instant))));
    }
    case "metrics": {
      if (read) {
        const interval = metricsInterval(c.query);
        return ok(await run((ctx) => showMetrics(ctx, uuid, interval)), { canUpdate: c.canWrite });
      }
      const v = validateMetricsSettings(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await restarted(await run((ctx) => saveMetricsSettings(ctx, uuid, v.input))));
    }
    case "swap": {
      // DP-333: the swap file's size and the installation's opt-out.
      if (read) return ok(await run((ctx) => showSwap(ctx, uuid)), { canUpdate: c.canWrite });
      const v = validateSwap(body);
      if (!v.ok) return validationError(requestId, v.errors);
      return ok(await run((ctx) => saveSwap(ctx, uuid, v.input)));
    }
  }
}

/** DP-330: how many servers' Sentinels the fleet page asks at the same time (one SSH batch and transaction each). */
export const FLEET_CONCURRENCY = 4;

/**
 * DP-330: Fleet\Metrics::loadData() — the org's servers whose metrics are on, each one's Sentinel read over SSH (at most
 * FLEET_CONCURRENCY at a time, each in its own transaction), and the fleet's KPIs, rows and combined charts. `server`
 * scopes the page to one of them (an unknown one is "All servers", as refreshServers() resets it).
 */
export async function fleetMetricsRoute(env: Env, orgId: string, requestId: string, query: URLSearchParams, runner: ServerSettingsRunner, now = new Date()): Promise<Response> {
  const range = fleetRange(query.get("range"));
  const servers = await runner(env, orgId, async (ctx) => (ctx.store.metricsServers ? await ctx.store.metricsServers() : []));
  const asked = query.get("server") ?? "";
  const serverUuid = servers.some((s) => s.uuid === asked) ? asked : "";
  const targets = serverUuid === "" ? servers : servers.filter((s) => s.uuid === serverUuid);
  const reads = (await mapBounded(targets, FLEET_CONCURRENCY, (s) => runner(env, orgId, (ctx) => readFleetServer(ctx, s.uuid, range, now)))).filter((r) => r !== null);
  const page: FleetMetricsPage = fleetPage(servers, reads, range, serverUuid);
  return successResponse(page, requestId);
}
