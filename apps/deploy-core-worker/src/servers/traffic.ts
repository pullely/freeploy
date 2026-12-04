// Derived from coollabsio/coolify@91b7e3e:app/Services/SentinelTrafficClient.php (rangeWindow, keyBelongsTo,
// candidateOwnerUuids, dashboardUrl, buildFetchCommand, guard, fetchBundle, seedFromDashboard),
// app/Services/TrafficAnalyticsAggregator.php, app/Services/TrafficResource.php, app/Data/Traffic/*.php,
// app/Enums/TrafficIpMode.php (forServers, breakdownDimensions) and bootstrap/helpers/shared.php (refererHost,
// groupRefererBreakdownRows) (Apache-2.0), modified.
//
// DP-323: the traffic analytics data. Coolify keeps no traffic: Sentinel collects it from the proxy's access log and
// stores it on the server, and Coolify reads its traffic API (localhost:8888 inside the coolify-sentinel container) over
// SSH, the token on curl's stdin. Pure: the requests, and what is made of Sentinel's answers.
//
// Where it differs from Coolify: Freeploy starts Sentinel 1.1.5 (sentinel.ts), which has the aggregate
// `/traffic/dashboard` route and the resource scope (Sentinel 1.0.2+), so each view is one request per server: the
// server-wide bundle, or the resource's bundle. Coolify's per-route fallbacks for an older Sentinel (one request per
// shape, and a resource's keys fetched one by one) are not ported: a server whose Sentinel has no such route answers
// no data until Sentinel is restarted (enabling analytics restarts it). There is no 60 second response cache.
import { traefikSafeServiceNameSegment } from "../helpers/docker.js";

export const TRAFFIC_RANGES = ["24h", "7d", "30d"] as const;
export type TrafficRange = (typeof TRAFFIC_RANGES)[number];

/** setRange(): 24h unless one of the three. */
export const trafficRange = (v: string | null | undefined): TrafficRange => ((TRAFFIC_RANGES as readonly string[]).includes(v ?? "") ? (v as TrafficRange) : "24h");

const zulu = (d: Date): string => `${d.toISOString().slice(0, 19)}Z`;

/**
 * SentinelTrafficClient::rangeWindow(): the window ends at the next full minute (now()->ceilMinute()) and spans the
 * range, as ISO-8601 Zulu strings.
 */
export function rangeWindow(range: TrafficRange, now: Date): [string, string] {
  const ms = now.getTime();
  const to = new Date(ms % 60_000 === 0 ? ms : Math.ceil(ms / 60_000) * 60_000);
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 1;
  return [zulu(new Date(to.getTime() - days * 86_400_000)), zulu(to)];
}

/** The breakdown dimensions the analytics views read (Analytics::$breakdownDimensions). */
export const BREAKDOWN_DIMENSIONS = ["country", "city", "referer", "browser", "os", "device", "protocol", "cache", "status", "agent", "ip", "useragent"] as const;

/** Analytics::MAX_LEADERBOARD_APPS, and the bundle's paths and breakdown limits. */
export const MAX_LEADERBOARD_APPS = 200;
export const TRAFFIC_LIMIT = 50;

export type TrafficIpMode = "full" | "anonymized" | "off";
export const TRAFFIC_IP_MODES: readonly TrafficIpMode[] = ["full", "anonymized", "off"];

/** TrafficIpMode::forServer(): the stored mode, full when none. */
export const ipModeOf = (v: unknown): TrafficIpMode => ((TRAFFIC_IP_MODES as readonly unknown[]).includes(v) ? (v as TrafficIpMode) : "full");

/** TrafficIpMode::forServers(): off only when every server is off, anonymized when every recording one is. */
export function ipModeForServers(modes: readonly TrafficIpMode[]): TrafficIpMode {
  if (modes.length === 0) return "full";
  const recording = modes.filter((m) => m !== "off");
  if (recording.length === 0) return "off";
  return recording.every((m) => m === "anonymized") ? "anonymized" : "full";
}

/** TrafficIpMode::breakdownDimensions(): without `ip` and `city` when Sentinel records no IPs. */
export function breakdownDimensions(mode: TrafficIpMode, dimensions: readonly string[] = BREAKDOWN_DIMENSIONS): string[] {
  return mode === "off" ? dimensions.filter((d) => d !== "ip" && d !== "city") : [...dimensions];
}

/** SentinelTrafficClient::isSafeKey(): a bare CUID2/UUID or hostname, safe inside the double-quoted URL. */
export const isSafeKey = (v: string): boolean => /^[A-Za-z0-9._:-]+$/.test(v);

/** SentinelTrafficClient::keyBelongsTo(): the resource's bare key and every `{uuid}-…` key. */
export const keyBelongsTo = (key: string, resourceUuid: string): boolean => resourceUuid !== "" && (key === resourceUuid || key.startsWith(`${resourceUuid}-`));

/** SentinelTrafficClient::candidateOwnerUuids(): the key, then each prefix that ends before a `-`, longest first. */
export function candidateOwnerUuids(key: string): string[] {
  const out = [key];
  for (let i = key.lastIndexOf("-"); i > 0; i = key.lastIndexOf("-", i - 1)) out.push(key.slice(0, i));
  return out;
}

const SENTINEL_API = "http://localhost:8888/api";

/**
 * SentinelTrafficClient::dashboardUrl(): the server-wide bundle (`resourceUuid` null, with the leaderboard), or one
 * resource's (Sentinel's resource scope: every key of the resource merged exactly). Colons stay unencoded.
 */
export function dashboardUrl(resourceUuid: string | null, from: string, to: string, range: TrafficRange): string {
  const query: Array<[string, string]> = [
    ["from", from],
    ["to", to],
    ["range", range],
    ["paths_limit", String(TRAFFIC_LIMIT)],
    ["breakdown_limit", String(TRAFFIC_LIMIT)],
  ];
  if (resourceUuid === null) query.push(["apps_limit", String(MAX_LEADERBOARD_APPS)]);
  else if (!isSafeKey(resourceUuid)) throw new TrafficError("Invalid traffic analytics app key.");
  const path = resourceUuid === null ? "/traffic/dashboard" : `/resource/${resourceUuid}/traffic/dashboard`;
  const qs = query.map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%3A/g, ":")}`).join("&");
  return `${SENTINEL_API}${path}?${qs}`;
}

/** SentinelTrafficClient::REMOTE_TIMEOUT: one SSH round trip. */
export const TRAFFIC_REMOTE_TIMEOUT_SECONDS = 20;

/**
 * SentinelTrafficClient::buildFetchCommand(): curl inside the Sentinel container, the token from a heredoc on stdin
 * (never an argument). The URL holds only validated keys, so it cannot leave its double quotes.
 */
export const trafficCommand = (token: string, url: string): string =>
  `docker exec -i coolify-sentinel curl -sS --connect-timeout 3 --max-time 10 -H @- "${url}" <<'COOLIFY_SENTINEL_AUTH'\nAuthorization: Bearer ${token}\nCOOLIFY_SENTINEL_AUTH`;

/** SentinelTrafficClient::guard()'s exceptions. */
export class TrafficError extends Error {}

export interface TrafficOverview {
  requests: number;
  bytesIn: number;
  bytesOut: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  latencyP50: number;
  latencyP95: number;
  latencyP99: number;
  uniqueVisitors: number;
}

export interface TrafficPathRow {
  path: string;
  requests: number;
  bytesOut: number;
  s4xx: number;
  s5xx: number;
  p50: number;
  p95: number;
  app: string;
}

export interface TrafficBreakdownRow {
  value: string;
  requests: number;
  bytesOut: number;
  lat?: number;
  lon?: number;
}

export interface TrafficSeriesBucket {
  /** Unix millis of the bucket's start. */
  bucket: number;
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  requests: number;
  bytesIn: number;
  bytesOut: number;
  uniqueVisitors: number;
  p95: number;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const int = (v: unknown): number => {
  const n = Math.trunc(Number(v));
  return Number.isFinite(n) ? n : 0;
};
const float = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

/** TrafficOverviewData::fromSentinel() */
export function overviewOf(v: unknown): TrafficOverview {
  const j = obj(v);
  const status = obj(j.status);
  const latency = obj(j.latency);
  return {
    requests: int(j.requests),
    bytesIn: int(j.bytes_in),
    bytesOut: int(j.bytes_out),
    s2xx: int(status.s2xx),
    s3xx: int(status.s3xx),
    s4xx: int(status.s4xx),
    s5xx: int(status.s5xx),
    latencyP50: float(latency.p50),
    latencyP95: float(latency.p95),
    latencyP99: float(latency.p99),
    uniqueVisitors: int(j.unique_visitors),
  };
}

/** TrafficPathData::fromSentinel() */
export function pathRowOf(v: unknown): TrafficPathRow {
  const j = obj(v);
  return { path: str(j.path), requests: int(j.requests), bytesOut: int(j.bytes_out), s4xx: int(j.s4xx), s5xx: int(j.s5xx), p50: float(j.p50), p95: float(j.p95), app: str(j.app) };
}

/** TrafficBreakdownData::fromSentinel(): coordinates only when both are valid. */
export function breakdownRowOf(v: unknown): TrafficBreakdownRow {
  const j = obj(v);
  const row: TrafficBreakdownRow = { value: str(j.value), requests: int(j.requests), bytesOut: int(j.bytes_out) };
  const lat = Number(j.lat);
  const lon = Number(j.lon);
  if (j.lat !== null && j.lat !== undefined && j.lon !== null && j.lon !== undefined && j.lat !== "" && j.lon !== "" && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
    row.lat = lat;
    row.lon = lon;
  }
  return row;
}

/** TrafficSeriesBucketData::fromSentinel() */
export function seriesBucketOf(v: unknown): TrafficSeriesBucket {
  const j = obj(v);
  return {
    bucket: int(j.bucket),
    s2xx: int(j.s2xx),
    s3xx: int(j.s3xx),
    s4xx: int(j.s4xx),
    s5xx: int(j.s5xx),
    requests: int(j.requests),
    bytesIn: int(j.bytes_in),
    bytesOut: int(j.bytes_out),
    uniqueVisitors: int(j.unique_visitors),
    p95: float(j.p95),
  };
}

/** One dashboard bundle, as Sentinel sends it. */
export interface TrafficBundle {
  overview: TrafficOverview;
  paths: TrafficPathRow[];
  series: TrafficSeriesBucket[];
  breakdowns: Record<string, TrafficBreakdownRow[]>;
  /** The server-wide leaderboard: each recorded key with its overview. */
  apps: Array<{ key: string; overview: TrafficOverview }>;
  attribution: string | null;
}

/**
 * guard() and fetchBundle() over one answer: Sentinel's `error` (thrown), a body that is not JSON (thrown), or the
 * bundle; null when the body is no bundle (no `overview` member: the route is absent).
 */
export function parseBundle(output: string | null): TrafficBundle | null {
  const body = (output ?? "").trim();
  let decoded: unknown;
  try {
    decoded = JSON.parse(body === "null" ? "" : body);
  } catch {
    throw new TrafficError("Traffic analytics returned an invalid response.");
  }
  if (!decoded || typeof decoded !== "object") throw new TrafficError("Traffic analytics returned an invalid response.");
  const j = decoded as Json;
  if (Array.isArray(decoded)) return null;
  if ("error" in j) throw new TrafficError(typeof j.error === "string" ? j.error : "Traffic analytics request failed.");
  if (!("overview" in j)) return null;
  const breakdowns: Record<string, TrafficBreakdownRow[]> = {};
  for (const [dimension, rows] of Object.entries(obj(j.breakdowns))) breakdowns[dimension] = arr(rows).map(breakdownRowOf);
  const apps: TrafficBundle["apps"] = [];
  for (const a of arr(j.apps)) {
    const app = obj(a);
    // safeReportedKeys(): a key unsafe in a request URL is dropped on its own.
    if (typeof app.uuid === "string" && app.uuid !== "" && isSafeKey(app.uuid) && "overview" in app) apps.push({ key: app.uuid, overview: overviewOf(app.overview) });
  }
  return {
    overview: overviewOf(j.overview),
    paths: arr(j.paths).map(pathRowOf),
    series: arr(j.series).map(seriesBucketOf),
    breakdowns,
    apps: apps.slice(0, MAX_LEADERBOARD_APPS),
    attribution: typeof j.attribution === "string" ? j.attribution : null,
  };
}

/** refererHost(): the host of a referer (URL or bare host), without a leading `www.`; null for none. */
export function refererHost(referer: string | null | undefined): string | null {
  if (typeof referer !== "string" || referer.trim() === "") return null;
  const value = referer.trim();
  try {
    const host = new URL(value.includes("://") ? value : `http://${value}`).hostname.toLowerCase();
    if (!host) return null;
    return host.startsWith("www.") ? host.slice(4) : host;
  } catch {
    return null;
  }
}

/** topByRequests(): most requests first (a stable sort, as PHP 8's usort), the first `limit`. */
export function topByRequests<T extends { requests: number }>(rows: T[], limit = TRAFFIC_LIMIT): T[] {
  return [...rows].sort((a, b) => b.requests - a.requests).slice(0, limit);
}

/** groupRefererBreakdownRows(): referer rows summed by host. */
export function groupRefererBreakdownRows(rows: TrafficBreakdownRow[]): TrafficBreakdownRow[] {
  const grouped = new Map<string, TrafficBreakdownRow>();
  for (const row of rows) {
    const host = row.value === "__other__" ? row.value : (refererHost(row.value) ?? row.value);
    const g = grouped.get(host) ?? { value: host, requests: 0, bytesOut: 0 };
    g.requests += row.requests;
    g.bytesOut += row.bytesOut;
    grouped.set(host, g);
  }
  return topByRequests([...grouped.values()], Number.MAX_SAFE_INTEGER);
}

export interface TrafficTopPath {
  path: string;
  domain: string | null;
  requests: number;
  bytesOut: number;
  s4xx: number;
  s5xx: number;
  p95: number;
}

export interface TrafficOverviewResult {
  overview: TrafficOverview;
  latencyApproximate: boolean;
  uniquesApproximate: boolean;
}

/** TrafficAnalyticsAggregator::sumOverviews(): counters summed, latency the worst; approximate once several merge. */
export function sumOverviews(overviews: TrafficOverview[]): TrafficOverviewResult {
  const multi = overviews.length > 1;
  const sum = (k: keyof TrafficOverview) => overviews.reduce((t, o) => t + o[k], 0);
  const max = (k: keyof TrafficOverview) => (overviews.length === 0 ? 0 : Math.max(...overviews.map((o) => o[k])));
  return {
    overview: {
      requests: sum("requests"),
      bytesIn: sum("bytesIn"),
      bytesOut: sum("bytesOut"),
      s2xx: sum("s2xx"),
      s3xx: sum("s3xx"),
      s4xx: sum("s4xx"),
      s5xx: sum("s5xx"),
      latencyP50: max("latencyP50"),
      latencyP95: max("latencyP95"),
      latencyP99: max("latencyP99"),
      uniqueVisitors: sum("uniqueVisitors"),
    },
    latencyApproximate: multi,
    uniquesApproximate: multi,
  };
}

/** TrafficAnalyticsAggregator: the bundles of several servers merged into one view. */
export class TrafficAggregator {
  private readonly overviews: TrafficOverview[] = [];
  private readonly paths = new Map<string, TrafficTopPath>();
  private readonly breakdownRows = new Map<string, Map<string, TrafficBreakdownRow>>();
  private readonly buckets = new Map<number, TrafficSeriesBucket>();
  private attributionText: string | null = null;

  constructor(private readonly dimensions: readonly string[]) {
    for (const d of dimensions) this.breakdownRows.set(d, new Map());
  }

  /** collectScope() over one bundle. */
  add(bundle: TrafficBundle, domainForKey: (key: string) => string | null): void {
    this.overviews.push(bundle.overview);
    this.addPaths(bundle.paths, domainForKey);
    for (const d of this.dimensions) this.addBreakdown(d, bundle.breakdowns[d] ?? []);
    this.attributionText ??= bundle.attribution;
    this.addSeries(bundle.series);
  }

  /** addPaths(): rows keyed by (app, path); Sentinel's `__other__` rows fold into one row without a domain. */
  addPaths(rows: TrafficPathRow[], domainForKey: (key: string) => string | null): void {
    for (const r of rows) {
      const app = r.path === "__other__" ? "" : r.app;
      const key = `${app}\n${r.path}`;
      let p = this.paths.get(key);
      if (!p) this.paths.set(key, (p = { path: r.path, domain: app !== "" ? domainForKey(app) : null, requests: 0, bytesOut: 0, s4xx: 0, s5xx: 0, p95: 0 }));
      p.requests += r.requests;
      p.bytesOut += r.bytesOut;
      p.s4xx += r.s4xx;
      p.s5xx += r.s5xx;
      p.p95 = Math.max(p.p95, r.p95);
    }
  }

  /** addBreakdown(): summed by value; city coordinates from the first server that has them. */
  addBreakdown(dimension: string, rows: TrafficBreakdownRow[]): void {
    let byValue = this.breakdownRows.get(dimension);
    if (!byValue) this.breakdownRows.set(dimension, (byValue = new Map()));
    for (const r of rows) {
      let b = byValue.get(r.value);
      if (!b) byValue.set(r.value, (b = { value: r.value, requests: 0, bytesOut: 0 }));
      b.requests += r.requests;
      b.bytesOut += r.bytesOut;
      if (r.lat !== undefined && r.lon !== undefined) {
        b.lat ??= r.lat;
        b.lon ??= r.lon;
      }
    }
  }

  /** addSeries(): summed by bucket; p95 the worst. */
  addSeries(buckets: TrafficSeriesBucket[]): void {
    for (const b of buckets) {
      let s = this.buckets.get(b.bucket);
      if (!s) this.buckets.set(b.bucket, (s = { bucket: b.bucket, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, requests: 0, bytesIn: 0, bytesOut: 0, uniqueVisitors: 0, p95: 0 }));
      for (const k of ["s2xx", "s3xx", "s4xx", "s5xx", "requests", "bytesIn", "bytesOut", "uniqueVisitors"] as const) s[k] += b[k];
      s.p95 = Math.max(s.p95, b.p95);
    }
  }

  hasOverview(): boolean {
    return this.overviews.length > 0;
  }

  overview(): TrafficOverviewResult {
    return sumOverviews(this.overviews);
  }

  topPaths(limit = TRAFFIC_LIMIT): TrafficTopPath[] {
    return topByRequests([...this.paths.values()], limit);
  }

  /** breakdowns(): each dimension's rows by requests (referers grouped by host first), the first `limit`. */
  breakdowns(limit = TRAFFIC_LIMIT): Record<string, TrafficBreakdownRow[]> {
    const out: Record<string, TrafficBreakdownRow[]> = {};
    for (const d of this.dimensions) {
      let rows = topByRequests([...(this.breakdownRows.get(d)?.values() ?? [])], Number.MAX_SAFE_INTEGER);
      if (d === "referer") rows = groupRefererBreakdownRows(rows);
      out[d] = rows.slice(0, limit);
    }
    return out;
  }

  series(): TrafficSeriesBucket[] {
    return [...this.buckets.values()].sort((a, b) => a.bucket - b.bucket);
  }

  attribution(): string | null {
    return this.attributionText;
  }
}

// ── TrafficResource ──────────────────────────────────────────────────────────

/** A team resource Sentinel records traffic for: an application (with its previews) or a service stack. */
export interface TrafficResourceModel {
  kind: "application" | "service";
  uuid: string;
  name: string;
  serverUuid: string | null;
  projectUuid: string | null;
  projectName: string | null;
  environmentUuid: string | null;
  /** An application's fqdn. */
  fqdn: string | null;
  /** An application's docker_compose_domains (JSON). */
  dockerComposeDomains: string | null;
  /** An application's previews. */
  previews: Array<{ pullRequestId: number; fqdn: string | null; dockerComposeDomains: string | null }>;
  /** A service's applications. */
  serviceApplications: Array<{ name: string; fqdn: string | null }>;
}

/** firstHost(): the host of the first of comma-separated domains; null for none. */
export function firstHost(domains: string | null | undefined): string | null {
  const first = (domains ?? "").split(",")[0]!.trim();
  if (first === "") return null;
  try {
    // parse_url() finds no host in a value without a scheme.
    if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(first)) return null;
    return new URL(first).hostname || null;
  } catch {
    return null;
  }
}

/** composeDomains(): compose service name => its domains. */
function composeDomains(json: string | null): Array<[string, string]> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(json || "[]");
  } catch {
    return [];
  }
  if (!decoded || typeof decoded !== "object") return [];
  const out: Array<[string, string]> = [];
  for (const [name, config] of Object.entries(decoded as Json)) {
    const domain = obj(config).domain;
    if (typeof domain === "string" && domain.trim() !== "") out.push([name, domain]);
  }
  return out;
}

const matchesServiceName = (suffix: string, name: string): boolean => name !== "" && (suffix === name || suffix === traefikSafeServiceNameSegment(name));

function composeDomainFor(json: string | null, suffix: string): string | null {
  for (const [name, domain] of composeDomains(json)) if (matchesServiceName(suffix, name)) return firstHost(domain);
  return null;
}

/** TrafficResource::primaryDomain(): the first configured domain host, or null. */
export function primaryDomain(r: TrafficResourceModel): string | null {
  if (r.kind === "service") {
    for (const a of r.serviceApplications) {
      const host = firstHost(a.fqdn);
      if (host) return host;
    }
    return null;
  }
  const host = firstHost(r.fqdn);
  if (host) return host;
  for (const [, domain] of composeDomains(r.dockerComposeDomains)) {
    const h = firstHost(domain);
    if (h) return h;
  }
  return null;
}

/**
 * TrafficResource::domainForKey(): the host served under one of the resource's keys — a compose service
 * (`{uuid}-{service}`), a preview (`{uuid}-pr-{id}` or `{uuid}-{id}`), a preview's compose service
 * (`{uuid}-{id}-{service}`) — else the primary domain.
 */
export function domainForKey(r: TrafficResourceModel, key: string): string | null {
  if (!keyBelongsTo(key, r.uuid) || key === r.uuid) return primaryDomain(r);
  const suffix = key.slice(r.uuid.length + 1);
  if (r.kind === "service") {
    const app = r.serviceApplications.find((a) => matchesServiceName(suffix, a.name));
    return firstHost(app?.fqdn) ?? primaryDomain(r);
  }
  const m = suffix.match(/^(?:pr-)?(\d+)(?:-(.+))?$/);
  if (m) {
    const preview = r.previews.find((p) => p.pullRequestId === Number(m[1]));
    if (preview) {
      const host = m[2] !== undefined ? composeDomainFor(preview.dockerComposeDomains, m[2]) : firstHost(preview.fqdn);
      if (host) return host;
    }
  }
  return composeDomainFor(r.dockerComposeDomains, suffix) ?? primaryDomain(r);
}
