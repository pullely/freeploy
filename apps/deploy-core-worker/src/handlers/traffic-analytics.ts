// Derived from coollabsio/coolify@91b7e3e:routes/web.php (analytics, server.analytics, project.application.analytics,
// project.service.analytics), app/Livewire/Analytics.php, app/Livewire/Server/Analytics/Show.php,
// app/Livewire/Server/TrafficAnalyticsSettings.php, app/Livewire/Project/Shared/ResourceTrafficAnalytics.php,
// app/Actions/Server/ConfigureTrafficAnalytics.php and app/Models/ServerSetting.php (the updated hook's Sentinel
// restart) (Apache-2.0), modified.
//
// DP-323: the Analytics pages.
//
//   GET   /v1/organizations/{org}/deploy/analytics?range=&server=&app=     Analytics: the team's traffic
//   GET   …/servers/{uuid}/analytics?range=&app=    Server/Analytics/Show: the server's traffic, and (writers) its
//                                                   TrafficAnalyticsSettings
//   PATCH …/servers/{uuid}/analytics                TrafficAnalyticsSettings::saveTrafficAnalyticsSettings: saved;
//                                                   Sentinel restarted while it is on
//   POST  …/servers/{uuid}/analytics/toggle         TrafficAnalyticsSettings::toggleTrafficAnalytics —
//                                                   ConfigureTrafficAnalytics: the proxy configuration updated and
//                                                   saved over SSH, the setting saved, Caddy's managed labels
//                                                   regenerated, then the proxy and Sentinel restarted in the server's
//                                                   Workflow (501 without SSH_SESSION and the Workflow)
//   GET   …/applications/{uuid}/analytics?range=    Project/Application/Analytics (with the Configuration frame)
//   GET   …/services/{uuid}/analytics?range=        Project/Service/Analytics (likewise)
//
// The traffic is read from each server's Sentinel over SSH (servers/traffic.ts). Coolify's policy: the pages ask
// 'view' (team member), the settings and the toggle 'update' (team admin); here deploy.resource.read and
// deploy.resource.write. A denial answers 404.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { findServerByUuid, withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse, validationError } from "../http.js";
import { authorizeDeploy, columnCipher, readJson } from "./cloud-tokens.js";
import { frameOf } from "./image-scan-pages.js";
import { canQueueSentinel, queueSentinelRestart, serverSettingsContextOf } from "./server-settings.js";
import { labelSqlContext } from "./application-labels.js";
import { findServer, isBuildServer, isSwarm, proxyOf, saveSettings, type Found } from "../api-v1/server-settings.js";
import { rowValue } from "../api-v1/models.js";
import { resetDefaultLabels } from "../applications/labels-service.js";
import { proxyDispatcherOf } from "../servers/connection-sql.js";
import { applyTrafficAnalyticsToProxyConfiguration, getProxyConfiguration, saveProxyConfiguration } from "../servers/proxy.js";
import { sqlProxyDeps } from "../servers/proxy-sql.js";
import { serverShow } from "../servers/service.js";
import { runWithSentinelToken } from "../servers/settings.js";
import { validateTrafficSettings, type TrafficSettingsInput } from "../servers/settings-validation.js";
import { ipModeOf, trafficCommand, trafficRange, TRAFFIC_REMOTE_TIMEOUT_SECONDS } from "../servers/traffic.js";
import { listTrafficResources, listTrafficServers, readonlyLabelApplicationsOn } from "../servers/traffic-sql.js";
import {
  hasTrafficAnalyticsProxy,
  resourceTrafficView,
  toggleMessage,
  TRAFFIC_MESSAGES,
  trafficAnalyticsUnsupportedReason,
  trafficView,
  type TrafficDeps,
} from "../servers/traffic-analytics.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

/** …/{uuid}/analytics of an application or a service. */
export const isResourceAnalyticsRoute = (segments: string[]): boolean => segments.length === 2 && segments[1] === "analytics" && UUID_RE.test(segments[0] ?? "");

/** …/servers/{uuid}/analytics[/toggle]. */
export const isServerAnalyticsRoute = (segments: string[]): boolean =>
  UUID_RE.test(segments[0] ?? "") && segments[1] === "analytics" && (segments.length === 2 || (segments.length === 3 && segments[2] === "toggle"));

/** A refusal as handleError() shows it. */
class AnalyticsError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

/** Runs fn in one transaction confined to the org; replaceable for tests. */
export type TrafficAnalyticsRunner = <T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

export const runTrafficAnalyticsInOrg: TrafficAnalyticsRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
};

/** The views' data over one org's transaction: Sentinel asked over SSH with the server's token. */
export function trafficDepsOf(tx: SqlExecutor, orgId: string, env: Env): TrafficDeps {
  const ctx = serverSettingsContextOf(tx, orgId, env);
  return {
    servers: () => listTrafficServers(tx),
    resources: () => listTrafficResources(tx),
    ask: async (serverUuid, url) => (await runWithSentinelToken(ctx, serverUuid, (token) => trafficCommand(token, url), TRAFFIC_REMOTE_TIMEOUT_SECONDS)) ?? undefined,
  };
}

const failure = (e: unknown, requestId: string): Response =>
  e instanceof AnalyticsError ? errorResponse(e.status === 501 ? "unsupported" : "validation_failed", e.message, e.status, requestId) : errorResponse("internal_error", "Service unavailable", 503, requestId);

/** GET /deploy/analytics: Analytics, the team's view. */
export async function handleTeamAnalytics(env: Env, requestId: string, actor: ActorContext, orgId: string, segments: string[], request: Request, runner: TrafficAnalyticsRunner = runTrafficAnalyticsInOrg): Promise<Response> {
  if (segments.length !== 0) return errorResponse("not_found", "Not found", 404, requestId);
  if (request.method !== "GET") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, false);
  if (!auth.ok) return auth.response;
  const q = new URL(request.url).searchParams;
  const query = { range: trafficRange(q.get("range")), serverUuid: q.get("server") ?? "", appUuid: q.get("app") ?? "" };
  try {
    const view = await runner(env, orgId, (tx) => trafficView(trafficDepsOf(tx, orgId, env), query, null, new Date()));
    return successResponse({ ...view, range: query.range }, requestId);
  } catch (e) {
    return failure(e, requestId);
  }
}

/** GET …/applications|services/{uuid}/analytics: ResourceTrafficAnalytics with the Configuration frame. */
export async function handleResourceAnalytics(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  kind: "application" | "service",
  segments: string[],
  request: Request,
  runner: TrafficAnalyticsRunner = runTrafficAnalyticsInOrg,
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, false);
  if (!auth.ok) return auth.response;
  const uuid = segments[0]!;
  const range = trafficRange(new URL(request.url).searchParams.get("range"));
  try {
    const page = await runner(env, orgId, async (tx) => {
      const frame = await frameOf(tx, env, orgId, kind, uuid, auth.canWrite);
      if (!frame) return null;
      const analytics = await resourceTrafficView(trafficDepsOf(tx, orgId, env), kind, uuid, range, new Date());
      return analytics ? { ...frame, analytics: { ...analytics, range } } : null;
    });
    return page ? successResponse(page, requestId) : errorResponse("not_found", "Not found", 404, requestId);
  } catch (e) {
    return failure(e, requestId);
  }
}

// ── a server's page and its settings ──────────────────────────────────────

/** TrafficAnalyticsSettings's properties. */
export interface TrafficSettings extends TrafficSettingsInput {
  isTrafficAnalyticsEnabled: boolean;
}

const setting = (f: Found, k: string): unknown => rowValue(f.settings, k);
const proxyTypeOf = (f: Found): string | null => {
  const type = proxyOf(f).type;
  return typeof type === "string" && type !== "" ? type.toUpperCase() : null;
};
const num = (v: unknown, fallback: number): number => (v === null || v === undefined || v === "" ? fallback : Number(v));
const LICENSE_COLUMN = "server_settings.geoip_maxmind_license_key";

async function licenseOf(tx: SqlExecutor, orgId: string, env: Env, f: Found): Promise<string | null> {
  const stored = setting(f, "geoip_maxmind_license_key");
  if (stored === null || stored === undefined || stored === "") return null;
  try {
    return await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, LICENSE_COLUMN).decrypt(String(stored));
  } catch {
    return null;
  }
}

/** TrafficAnalyticsSettings::syncData(): the stored values (the column defaults when none). */
async function trafficSettingsOf(tx: SqlExecutor, orgId: string, env: Env, f: Found): Promise<TrafficSettings> {
  return {
    isTrafficAnalyticsEnabled: setting(f, "is_traffic_analytics_enabled") === true,
    trafficTopn: num(setting(f, "traffic_topn"), 50),
    trafficSampleThreshold: num(setting(f, "traffic_sample_threshold"), 0),
    trafficRetention1hDays: num(setting(f, "traffic_retention_1h_days"), 30),
    trafficRetention1dDays: num(setting(f, "traffic_retention_1d_days"), 395),
    isGeoipEnabled: setting(f, "is_geoip_enabled") !== false,
    geoipRefreshDays: num(setting(f, "geoip_refresh_days"), 30),
    geoipMaxmindLicenseKey: await licenseOf(tx, orgId, env, f),
    trafficIpMode: ipModeOf(setting(f, "traffic_ip_mode")),
  };
}

/** ConfigureTrafficAnalytics::proxyIsStopped() */
function proxyIsStopped(proxy: Record<string, unknown>): boolean {
  return Boolean(proxy.force_stop) || ["exited", "stopped", "stopping", "dead"].includes(String(proxy.status ?? ""));
}

/** The work ConfigureTrafficAnalytics queues once the transaction is done. */
interface Queued {
  server: { id: string | number; uuid: string };
  restartProxy: boolean;
  restartSentinel: boolean;
}

/**
 * ConfigureTrafficAnalytics::handle(): the proxy configuration (when the server has a Traefik or Caddy proxy) updated
 * and saved first, so a failure leaves both unchanged; then the setting; Caddy's managed labels regenerated (a
 * deployment uses the stored labels). The proxy restart (unless the user stopped it) and the Sentinel restart (when
 * turning on, or when Sentinel was on) are queued by the caller.
 */
async function toggle(tx: SqlExecutor, orgId: string, env: Env, f: Found): Promise<{ message: string; isTrafficAnalyticsEnabled: boolean; queued: Queued }> {
  const enable = setting(f, "is_traffic_analytics_enabled") !== true;
  const proxyType = proxyTypeOf(f);
  if (enable) {
    const reason = trafficAnalyticsUnsupportedReason({ swarm: isSwarm(f), buildServer: isBuildServer(f), proxyType });
    if (reason !== null) throw new AnalyticsError(reason);
  }
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW) throw new AnalyticsError(TRAFFIC_MESSAGES.toggleUnavailable, 501);
  const id = rowValue(f.server, "id") as string | number;
  const sentinelWasEnabled = setting(f, "is_sentinel_enabled") === true;
  const hasProxy = hasTrafficAnalyticsProxy(proxyType);
  if (hasProxy) {
    const deps = await sqlProxyDeps(tx, orgId, env, id);
    const s = deps ? await deps.store.load() : null;
    if (!deps || !s) throw new AnalyticsError(TRAFFIC_MESSAGES.toggleUnavailable, 501);
    try {
      const configuration = await getProxyConfiguration(deps, s);
      // The configuration is built with the new setting; the setting is stored only after the save.
      s.trafficAnalytics = enable;
      await saveProxyConfiguration(deps, s, applyTrafficAnalyticsToProxyConfiguration(s, configuration));
    } catch (e) {
      throw new AnalyticsError(e instanceof Error ? e.message : String(e));
    }
  }
  await saveSettings(tx, f, { is_traffic_analytics_enabled: enable });
  if (proxyType === "CADDY") {
    const labels = labelSqlContext(tx, orgId, env.DEPLOY_ENCRYPTION_KEY);
    for (const uuid of await readonlyLabelApplicationsOn(tx, id)) await resetDefaultLabels(labels, uuid);
  }
  const restartProxy = hasProxy && !proxyIsStopped(proxyOf(f));
  return {
    message: toggleMessage(enable, restartProxy, proxyType),
    isTrafficAnalyticsEnabled: enable,
    queued: { server: { id, uuid: String(rowValue(f.server, "uuid")) }, restartProxy, restartSentinel: enable || sentinelWasEnabled },
  };
}

/**
 * saveTrafficAnalyticsSettings(): the fields saved (the licence encrypted); ServerSetting's updated hook restarts
 * Sentinel when one changed and Sentinel is on — refused before anything is saved when it cannot be queued.
 */
async function saveTrafficSettings(tx: SqlExecutor, orgId: string, env: Env, f: Found, input: TrafficSettingsInput): Promise<{ message: string; settings: TrafficSettings; queued: Queued | null }> {
  const before = await trafficSettingsOf(tx, orgId, env, f);
  const fields: Array<keyof TrafficSettingsInput> = ["trafficTopn", "trafficSampleThreshold", "trafficRetention1hDays", "trafficRetention1dDays", "isGeoipEnabled", "geoipRefreshDays", "geoipMaxmindLicenseKey", "trafficIpMode"];
  const changed = fields.some((k) => before[k] !== input[k]);
  const restart = changed && setting(f, "is_sentinel_enabled") === true;
  if (restart && !canQueueSentinel(env)) throw new AnalyticsError("Restarting Sentinel needs the SSH executor, which is not available yet.", 501);
  const license = input.geoipMaxmindLicenseKey;
  await saveSettings(tx, f, {
    traffic_topn: input.trafficTopn,
    traffic_sample_threshold: input.trafficSampleThreshold,
    traffic_retention_1h_days: input.trafficRetention1hDays,
    traffic_retention_1d_days: input.trafficRetention1dDays,
    is_geoip_enabled: input.isGeoipEnabled,
    geoip_refresh_days: input.geoipRefreshDays,
    geoip_maxmind_license_key: license === null || license === "" ? null : await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, LICENSE_COLUMN).encrypt(license),
    traffic_ip_mode: input.trafficIpMode,
  });
  const id = rowValue(f.server, "id") as string | number;
  return {
    message: TRAFFIC_MESSAGES.settingsUpdated,
    settings: { ...input, isTrafficAnalyticsEnabled: before.isTrafficAnalyticsEnabled },
    queued: restart ? { server: { id, uuid: String(rowValue(f.server, "uuid")) }, restartProxy: false, restartSentinel: true } : null,
  };
}

/** …/servers/{uuid}/analytics[/toggle], once handleServers has matched it. */
export async function handleServerAnalytics(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  uuid: string,
  segments: string[],
  request: Request,
  runner: TrafficAnalyticsRunner = runTrafficAnalyticsInOrg,
): Promise<Response> {
  const method = request.method;
  const action = segments[2] === "toggle" ? "toggle" : null;
  if (action === "toggle" ? method !== "POST" : method !== "GET" && method !== "PATCH") return methodNotAllowed(requestId);
  const write = method !== "GET";
  const auth = await authorizeDeploy(env, requestId, actor, orgId, write);
  if (!auth.ok) return auth.response;
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  const body = method === "PATCH" ? await readJson(request) : {};
  const v = method === "PATCH" ? validateTrafficSettings(body) : null;
  if (v && !v.ok) return validationError(requestId, v.errors);
  const q = new URL(request.url).searchParams;
  try {
    const answer = await runner(env, orgId, async (tx) => {
      const f = await findServer(tx, uuid);
      const row = f ? await findServerByUuid(tx, uuid) : null;
      if (!f || !row) return null;
      if (action === "toggle") return toggle(tx, orgId, env, f);
      if (v?.ok) return saveTrafficSettings(tx, orgId, env, f, v.input);
      const query = { range: trafficRange(q.get("range")), serverUuid: uuid, appUuid: q.get("app") ?? "" };
      const view = await trafficView(trafficDepsOf(tx, orgId, env), query, uuid, new Date());
      const proxyType = proxyTypeOf(f);
      return {
        server: serverShow(row),
        canUpdate: auth.canWrite,
        // TrafficAnalyticsSettings: rendered for 'update' only (the licence is a secret).
        settings: auth.canWrite ? await trafficSettingsOf(tx, orgId, env, f) : null,
        unsupportedReason: trafficAnalyticsUnsupportedReason({ swarm: isSwarm(f), buildServer: isBuildServer(f), proxyType }),
        caddyRedeployNote: proxyType === "CADDY" ? TRAFFIC_MESSAGES.caddyRedeployNote : null,
        isTrafficAnalyticsEnabled: setting(f, "is_traffic_analytics_enabled") === true,
        range: query.range,
        ...view,
      };
    });
    if (!answer) return notFound();
    if ("queued" in answer) {
      const { queued, ...rest } = answer;
      if (queued?.restartProxy) await proxyDispatcherOf(orgId, env)?.(queued.server, "restart");
      if (queued?.restartSentinel) await queueSentinelRestart(env, orgId, { serverId: String(queued.server.id), serverUuid: queued.server.uuid });
      return successResponse(rest, requestId);
    }
    return successResponse(answer, requestId);
  } catch (e) {
    return failure(e, requestId);
  }
}
