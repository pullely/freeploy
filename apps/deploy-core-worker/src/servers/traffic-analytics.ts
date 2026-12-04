// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Analytics.php (mount, refreshAppOptions, targetServers,
// loadData, appMeta), app/Livewire/Project/Shared/ResourceTrafficAnalytics.php (mount, loadData),
// app/Livewire/Server/TrafficAnalyticsSettings.php (render, toggleMessage) and app/Models/Server.php
// (trafficAnalyticsUnsupportedReason, hasTrafficAnalyticsProxy) (Apache-2.0), modified.
//
// DP-323: the Analytics views — the team's (/analytics, with its server and application filters), a server's (the same
// view scoped to it) and an application's or a service's — over the org's servers and resources and one request to
// each queried server's Sentinel (servers/traffic.ts). Pure: what to ask and what the page shows. The chart
// derivations of Coolify's BuildsTrafficChartPayload (sparklines, device donut, globe markers) are the console's.
import type { TrafficServer } from "./traffic-sql.js";
import {
  breakdownDimensions,
  candidateOwnerUuids,
  dashboardUrl,
  domainForKey,
  ipModeForServers,
  parseBundle,
  primaryDomain,
  rangeWindow,
  topByRequests,
  TrafficAggregator,
  type TrafficBreakdownRow,
  type TrafficIpMode,
  type TrafficOverview,
  type TrafficRange,
  type TrafficResourceModel,
  type TrafficSeriesBucket,
  type TrafficTopPath,
} from "./traffic.js";

/** Copy shown to the user: Coolify's, word for word, then Freeploy's. */
export const TRAFFIC_MESSAGES = {
  /** Server::trafficAnalyticsUnsupportedReason() */
  unsupportedSwarmOrBuild: "Traffic analytics is not supported on Swarm/Build servers.",
  needsProxy: "Traffic analytics needs the Traefik or Caddy proxy.",
  /** SentinelTrafficClient::ensureRemoteAvailable() */
  notReachable: "Server is not reachable.",
  /** TrafficAnalyticsSettings::caddyRedeployNote() */
  caddyRedeployNote: "Caddy logs a resource only after you redeploy it.",
  settingsUpdated: "Traffic analytics settings updated. Restarting Sentinel.",
  /** Freeploy's: no SSH executor to ask Sentinel with. */
  unavailable: "Reading traffic analytics from Sentinel needs the SSH executor, which is not available yet.",
  /** Freeploy's: Sentinel answered without the traffic routes (a Sentinel from before traffic analytics). */
  noTrafficRoutes: "Sentinel on this server does not serve traffic analytics yet. Restart Sentinel to update it.",
  /** Freeploy's: turning it on or off restarts the proxy and Sentinel in the server's Workflow. */
  toggleUnavailable: "Turning traffic analytics on or off needs the SSH executor, which is not available yet.",
  /** TrafficAnalyticsSettings::proxyToggleMessage() */
  toggled: (enabled: boolean, proxyRestarted: boolean, hasProxy: boolean): string => {
    const state = enabled ? "enabled" : "disabled";
    if (proxyRestarted) return `Traffic analytics ${state}. Restarting proxy and Sentinel.`;
    if (hasProxy) return `Traffic analytics ${state}. The proxy is stopped, so the new configuration applies the next time you start it.`;
    return `Traffic analytics ${state}.`;
  },
} as const;

/** Server::hasTrafficAnalyticsProxy() */
export const hasTrafficAnalyticsProxy = (proxyType: string | null): boolean => proxyType === "TRAEFIK" || proxyType === "CADDY";

/** Server::trafficAnalyticsUnsupportedReason(): why analytics cannot be turned on, or null. */
export function trafficAnalyticsUnsupportedReason(s: Pick<TrafficServer, "swarm" | "buildServer" | "proxyType">): string | null {
  if (s.swarm || s.buildServer) return TRAFFIC_MESSAGES.unsupportedSwarmOrBuild;
  if (!hasTrafficAnalyticsProxy(s.proxyType)) return TRAFFIC_MESSAGES.needsProxy;
  return null;
}

/** TrafficAnalyticsSettings::toggleMessage(): with Caddy's redeploy note when it was turned on. */
export function toggleMessage(enabled: boolean, proxyRestarted: boolean, proxyType: string | null): string {
  const message = TRAFFIC_MESSAGES.toggled(enabled, proxyRestarted, hasTrafficAnalyticsProxy(proxyType));
  return enabled && proxyType === "CADDY" ? `${message} ${TRAFFIC_MESSAGES.caddyRedeployNote}` : message;
}

export interface TrafficDeps {
  servers(): Promise<TrafficServer[]>;
  resources(): Promise<TrafficResourceModel[]>;
  /** One request to the server's Sentinel (its answer); undefined without the SSH executor. Throws what fails. */
  ask(serverUuid: string, url: string): Promise<string | undefined>;
}

/** A leaderboard row: a team resource (its keys folded in), or a key no resource of the org owns (`kind` null). */
export interface TrafficAppRow {
  uuid: string;
  name: string;
  domain: string | null;
  kind: "application" | "service" | null;
  projectUuid: string | null;
  environmentUuid: string | null;
  requests: number;
  bandwidth: number;
}

export interface TrafficHostRow {
  /** "" for the keys without a configured domain ("Unknown host"). */
  host: string;
  requests: number;
  bandwidth: number;
}

/** What loadData() leaves on the component. */
export interface TrafficData {
  range: TrafficRange;
  /** The effective TrafficIpMode of the queried servers: how the IP breakdown reads. */
  ipMode: TrafficIpMode;
  /** Null: no queried server answered. */
  overview: TrafficOverview | null;
  latencyApproximate: boolean;
  uniquesApproximate: boolean;
  topApps: TrafficAppRow[];
  topHosts: TrafficHostRow[];
  topPaths: TrafficTopPath[];
  breakdowns: Record<string, TrafficBreakdownRow[]>;
  attribution: string | null;
  series: TrafficSeriesBucket[];
  /** The servers that could not be read and why (the team's view skips them, as Coolify's does). */
  errors: Array<{ server: string; message: string }>;
}

interface AppMeta {
  uuid: string;
  name: string;
  domain: string | null;
  rowDomain: string | null;
  kind: TrafficAppRow["kind"];
  projectUuid: string | null;
  environmentUuid: string | null;
}

/** Analytics::appMeta(): a key named by the org's resource that owns it; a key no resource owns stays raw. */
function metaResolver(resources: Map<string, TrafficResourceModel>): (key: string) => AppMeta {
  const cache = new Map<string, AppMeta>();
  return (key) => {
    const cached = cache.get(key);
    if (cached) return cached;
    const owner = candidateOwnerUuids(key)
      .map((c) => resources.get(c))
      .find((r) => r !== undefined);
    const meta: AppMeta = owner
      ? { uuid: owner.uuid, name: owner.name, domain: domainForKey(owner, key), rowDomain: primaryDomain(owner), kind: owner.kind, projectUuid: owner.projectUuid, environmentUuid: owner.environmentUuid }
      : { uuid: key, name: key, domain: null, rowDomain: null, kind: null, projectUuid: null, environmentUuid: null };
    cache.set(key, meta);
    return meta;
  };
}

const emptyData = (range: TrafficRange, ipMode: TrafficIpMode, errors: TrafficData["errors"] = []): TrafficData => ({
  range,
  ipMode,
  overview: null,
  latencyApproximate: false,
  uniquesApproximate: false,
  topApps: [],
  topHosts: [],
  topPaths: [],
  breakdowns: {},
  attribution: null,
  series: [],
  errors,
});

/**
 * Analytics::loadData() and ResourceTrafficAnalytics::loadData(): each server's bundle — server-wide, or the
 * `resource`'s scope — merged. A server that cannot be read is skipped and listed in `errors`.
 */
export async function loadTrafficData(deps: TrafficDeps, servers: TrafficServer[], resources: TrafficResourceModel[], resource: TrafficResourceModel | null, range: TrafficRange, now: Date): Promise<TrafficData> {
  const ipMode = ipModeForServers(servers.map((s) => s.ipMode));
  const aggregator = new TrafficAggregator(breakdownDimensions(ipMode));
  const meta = metaResolver(new Map(resources.map((r) => [r.uuid, r])));
  const domainOf = resource ? (key: string) => domainForKey(resource, key) : (key: string) => meta(key).domain;
  const [from, to] = rangeWindow(range, now);
  const url = dashboardUrl(resource?.uuid ?? null, from, to, range);
  const appRows = new Map<string, TrafficAppRow>();
  const hosts = new Map<string, TrafficHostRow>();
  const errors: TrafficData["errors"] = [];

  // prefetchServerWideConcurrently(): every server at the same time.
  const answers = await Promise.all(
    servers.map(async (server) => {
      if (!server.functional) return { server, error: TRAFFIC_MESSAGES.notReachable };
      try {
        const output = await deps.ask(server.uuid, url);
        if (output === undefined) return { server, error: TRAFFIC_MESSAGES.unavailable };
        const bundle = parseBundle(output);
        return bundle ? { server, bundle } : { server, error: TRAFFIC_MESSAGES.noTrafficRoutes };
      } catch (e) {
        return { server, error: e instanceof Error && e.message ? e.message : TRAFFIC_MESSAGES.notReachable };
      }
    }),
  );
  for (const a of answers) {
    if (!("bundle" in a) || !a.bundle) {
      errors.push({ server: a.server.name, message: a.error! });
      continue;
    }
    aggregator.add(a.bundle, domainOf);
    if (resource) continue;
    // The leaderboard: every key folded into its owning resource; the hosts by the key's served domain.
    for (const app of a.bundle.apps) {
      const m = meta(app.key);
      const requests = app.overview.requests;
      const bandwidth = app.overview.bytesIn + app.overview.bytesOut;
      let row = appRows.get(m.uuid);
      if (!row) appRows.set(m.uuid, (row = { uuid: m.uuid, name: m.name, domain: m.rowDomain, kind: m.kind, projectUuid: m.projectUuid, environmentUuid: m.environmentUuid, requests: 0, bandwidth: 0 }));
      row.requests += requests;
      row.bandwidth += bandwidth;
      const host = m.domain ?? "";
      let h = hosts.get(host);
      if (!h) hosts.set(host, (h = { host, requests: 0, bandwidth: 0 }));
      h.requests += requests;
      h.bandwidth += bandwidth;
    }
  }
  if (!aggregator.hasOverview()) return emptyData(range, ipMode, errors);
  const result = aggregator.overview();
  return {
    range,
    ipMode,
    overview: result.overview,
    latencyApproximate: result.latencyApproximate,
    uniquesApproximate: result.uniquesApproximate,
    topApps: topByRequests([...appRows.values()]),
    topHosts: topByRequests([...hosts.values()]),
    topPaths: aggregator.topPaths(),
    breakdowns: aggregator.breakdowns(),
    attribution: aggregator.attribution(),
    series: aggregator.series(),
    errors,
  };
}

/** The application/service filter's options, a header per project (refreshAppOptions()'s appGroupedOptions). */
export interface TrafficAppGroup {
  project: string;
  options: Array<{ uuid: string; label: string }>;
}

function appGroups(resources: TrafficResourceModel[]): TrafficAppGroup[] {
  const byProject = new Map<string, TrafficResourceModel[]>();
  for (const r of resources) {
    const project = r.projectName || "Ungrouped";
    byProject.set(project, [...(byProject.get(project) ?? []), r]);
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...byProject.keys()].sort(cmp).map((project) => ({
    project,
    options: byProject
      .get(project)!
      .sort((a, b) => cmp(a.name, b.name))
      .map((r) => ({ uuid: r.uuid, label: r.kind === "service" ? `${r.name} (Service)` : r.name })),
  }));
}

export interface TrafficViewQuery {
  range: TrafficRange;
  /** ?server= (the team's view only). */
  serverUuid: string;
  /** ?app= */
  appUuid: string;
}

export interface TrafficView {
  /** The traffic-enabled servers ($serverOptions). */
  servers: Array<{ uuid: string; name: string }>;
  appOptions: TrafficAppGroup[];
  /** Servers that could collect traffic but do not: the nudge (the team's view only). */
  eligibleDisabledServers: Array<{ uuid: string; name: string }>;
  /** The filters as they apply (a stale ?server= or ?app= dropped). */
  serverUuid: string;
  appUuid: string;
  /** Null when no server has analytics on. */
  data: TrafficData | null;
}

/**
 * Analytics::mount() and loadData(): the team's view (`scoped` null) or a server's (the server's uuid; null when the
 * server is not the org's).
 */
export async function trafficView(deps: TrafficDeps, query: TrafficViewQuery, scoped: string | null, now: Date): Promise<TrafficView | null> {
  const all = await deps.servers();
  let enabled: TrafficServer[];
  let eligibleDisabledServers: TrafficView["eligibleDisabledServers"] = [];
  let serverUuid = query.serverUuid;
  if (scoped !== null) {
    const server = all.find((s) => s.uuid === scoped);
    if (!server) return null;
    serverUuid = server.uuid;
    enabled = server.enabled ? [server] : [];
  } else {
    enabled = all.filter((s) => s.enabled);
    eligibleDisabledServers = all.filter((s) => !s.enabled && !s.swarm && !s.buildServer).map((s) => ({ uuid: s.uuid, name: s.name }));
    if (serverUuid !== "" && !enabled.some((s) => s.uuid === serverUuid)) serverUuid = "";
  }
  const resources = enabled.length ? await deps.resources() : [];
  const enabledUuids = new Set(enabled.map((s) => s.uuid));
  const choosable = resources.filter((r) => r.serverUuid !== null && enabledUuids.has(r.serverUuid) && (serverUuid === "" || r.serverUuid === serverUuid));
  const appUuid = choosable.some((r) => r.uuid === query.appUuid) ? query.appUuid : "";
  const view: TrafficView = { servers: enabled.map((s) => ({ uuid: s.uuid, name: s.name })), appOptions: appGroups(choosable), eligibleDisabledServers, serverUuid, appUuid, data: null };
  if (enabled.length === 0) return view;
  const resource = appUuid !== "" ? (resources.find((r) => r.uuid === appUuid) ?? null) : null;
  // targetServers()
  const targets = scoped !== null ? enabled : resource ? enabled.filter((s) => s.uuid === resource.serverUuid) : serverUuid !== "" ? enabled.filter((s) => s.uuid === serverUuid) : enabled;
  view.data = await loadTrafficData(deps, targets, resources, resource, query.range, now);
  return view;
}

export interface ResourceTrafficView {
  /** Whether the resource's server has traffic analytics on ($enabled). */
  enabled: boolean;
  analyticsServerUuid: string | null;
  data: TrafficData | null;
  /** handleError()'s toast: why the server could not be read. */
  error: string | null;
}

/**
 * ResourceTrafficAnalytics::mount() and loadData(): the resource's traffic, in Sentinel's resource scope on its server.
 * Null when the resource is not the org's.
 */
export async function resourceTrafficView(deps: TrafficDeps, kind: "application" | "service", uuid: string, range: TrafficRange, now: Date): Promise<ResourceTrafficView | null> {
  const resources = await deps.resources();
  const resource = resources.find((r) => r.kind === kind && r.uuid === uuid);
  if (!resource) return null;
  const server = resource.serverUuid ? ((await deps.servers()).find((s) => s.uuid === resource.serverUuid) ?? null) : null;
  const view: ResourceTrafficView = { enabled: Boolean(server?.enabled), analyticsServerUuid: server?.uuid ?? null, data: null, error: null };
  if (!server || !server.enabled) return view;
  const data = await loadTrafficData(deps, [server], resources, resource, range, now);
  return { ...view, data: data.overview ? data : null, error: data.errors[0]?.message ?? null };
}
