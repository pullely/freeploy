// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Concerns/BuildsTrafficChartPayload.php, app/Livewire/Analytics.php
// (errorRate, bandwidthBytes), app/Enums/TrafficIpMode.php (breakdownLabel, breakdownHelper) and
// bootstrap/helpers/shared.php (compactNumber, formatLatency, deviceLabel, isContainerToolingUserAgent,
// trafficCityRows) (Apache-2.0), modified.
//
// DP-334: what the Analytics pages show of deploy-core's traffic view (DP-323): the answers' shapes, the KPI tiles'
// numbers and sparklines, the requests chart's series, and the breakdown rows' labels. Pure, so node --test reads it.

export type TrafficRange = "24h" | "7d" | "30d";
export type TrafficIpMode = "full" | "anonymized" | "off";

/** Coolify's range listbox. */
export const TRAFFIC_RANGES: ReadonlyArray<{ value: TrafficRange; label: string }> = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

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

export interface TrafficSeriesBucket {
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

export interface TrafficBreakdownRow {
  value: string;
  requests: number;
  bytesOut: number;
  lat?: number;
  lon?: number;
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

export interface TrafficData {
  range: TrafficRange;
  ipMode: TrafficIpMode;
  overview: TrafficOverview | null;
  latencyApproximate: boolean;
  uniquesApproximate: boolean;
  topApps: TrafficAppRow[];
  topHosts: Array<{ host: string; requests: number; bandwidth: number }>;
  topPaths: TrafficTopPath[];
  breakdowns: Record<string, TrafficBreakdownRow[]>;
  attribution: string | null;
  series: TrafficSeriesBucket[];
  errors: Array<{ server: string; message: string }>;
}

/** GET …/deploy/analytics and GET …/servers/{uuid}/analytics: the view. */
export interface TrafficView {
  range: TrafficRange;
  servers: Array<{ uuid: string; name: string }>;
  appOptions: Array<{ project: string; options: Array<{ uuid: string; label: string }> }>;
  eligibleDisabledServers: Array<{ uuid: string; name: string }>;
  serverUuid: string;
  appUuid: string;
  data: TrafficData | null;
}

/** TrafficAnalyticsSettings's properties. */
export interface TrafficSettings {
  isTrafficAnalyticsEnabled: boolean;
  trafficTopn: number;
  trafficSampleThreshold: number;
  trafficRetention1hDays: number;
  trafficRetention1dDays: number;
  isGeoipEnabled: boolean;
  geoipRefreshDays: number;
  geoipMaxmindLicenseKey: string | null;
  trafficIpMode: TrafficIpMode;
}

/** Analytics::errorRate(): 4xx and 5xx of all requests, in percent with two decimals. */
export function errorRate(o: TrafficOverview | null): number {
  if (!o || o.requests === 0) return 0;
  return Math.round(((o.s4xx + o.s5xx) / o.requests) * 10000) / 100;
}

/** compactNumber(): 1.2K, 3.4M. */
export function compactNumber(n: number): string {
  const abs = Math.abs(n);
  for (const [size, suffix] of [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ] as const) {
    if (abs >= size) return `${Number((n / size).toFixed(1))}${suffix}`;
  }
  return String(Math.round(n));
}

/** formatLatency(): milliseconds below a second, else seconds. */
export function formatLatency(ms: number): string {
  if (!ms) return "0 ms";
  return ms >= 1000 ? `${Number((ms / 1000).toFixed(2))} s` : `${Number(ms.toFixed(ms < 10 ? 1 : 0))} ms`;
}

/** The KPI tiles' sparklines (BuildsTrafficChartPayload): one value per bucket. */
export function sparklines(series: readonly TrafficSeriesBucket[]): Record<"requests" | "errors" | "bandwidth" | "uniques" | "latency", Array<[number, number]>> {
  const of = (fn: (b: TrafficSeriesBucket) => number) => series.map((b): [number, number] => [b.bucket, fn(b)]);
  return {
    requests: of((b) => b.requests),
    errors: of((b) => b.s4xx + b.s5xx),
    bandwidth: of((b) => b.bytesIn + b.bytesOut),
    uniques: of((b) => b.uniqueVisitors),
    latency: of((b) => Math.round(b.p95 * 10) / 10),
  };
}

/** hasRequestSeries(): a bucket with a request; else the chart's no-data state. */
export const hasRequestSeries = (series: readonly TrafficSeriesBucket[]): boolean => series.some((b) => b.requests > 0);

/** The requests chart's series: one per status class. */
export const STATUS_CLASSES = [
  { key: "s2xx", name: "2xx", color: "#10b981" },
  { key: "s3xx", name: "3xx", color: "#1e90ff" },
  { key: "s4xx", name: "4xx", color: "#f59e0b" },
  { key: "s5xx", name: "5xx", color: "#ef4444" },
] as const;

export function statusSeries(series: readonly TrafficSeriesBucket[]): Array<{ name: string; color: string; data: Array<[number, number]> }> {
  return STATUS_CLASSES.map((c) => ({ name: c.name, color: c.color, data: series.map((b): [number, number] => [b.bucket, b[c.key]]) }));
}

/** deviceLabel() */
export function deviceLabel(device: string | null | undefined): string {
  const value = (device ?? "").trim().toLowerCase();
  const known: Record<string, string> = { "": "Unknown", pc: "Desktop", smartphone: "Mobile", mobilephone: "Mobile", appliance: "Appliance", crawler: "Bot" };
  return known[value] ?? value.replace(/\b\w/g, (c) => c.toUpperCase());
}

/** deviceChartData(): device rows folded by label, most requests first. */
export function deviceRows(rows: readonly TrafficBreakdownRow[]): Array<{ label: string; requests: number }> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const label = row.value === "__other__" ? "Other" : deviceLabel(row.value);
    totals.set(label, (totals.get(label) ?? 0) + row.requests);
  }
  return [...totals.entries()].map(([label, requests]) => ({ label, requests })).sort((a, b) => b.requests - a.requests);
}

/** isContainerToolingUserAgent(): Docker, BuildKit, containerd, Podman, Skopeo, CRI-O. */
export const isContainerToolingUserAgent = (ua: string | null | undefined): boolean => /^(docker|docker-client|buildkit|containerd|podman|skopeo|cri-o)\//i.test((ua ?? "").trim());

/**
 * trafficCityRows(): `CC|subdivision|City` rows as "City, SUB, CC" (the country by its code; Coolify writes its name),
 * an unknown city as "Unknown, CC", `__other__` and malformed values as one "Other" row last; none without a real city.
 */
export function cityRows(rows: readonly TrafficBreakdownRow[]): Array<{ key: string; label: string; requests: number }> {
  const out = new Map<string, { key: string; label: string; requests: number }>();
  let hasCity = false;
  for (const row of rows) {
    if (row.requests <= 0) continue;
    const parts = row.value.split("|");
    const country = (parts[0] ?? "").toUpperCase();
    let key = "__other__";
    let label = "Other";
    if (parts.length >= 3 && /^[A-Z]{2}$/.test(country)) {
      const subdivision = parts[1]!.trim();
      const city = parts.slice(2).join("|").trim();
      key = row.value;
      if (city === "") label = `Unknown, ${country}`;
      else {
        hasCity = true;
        label = `${city}, ${/^[A-Z]{2,3}$/.test(subdivision) ? `${subdivision}, ` : ""}${country}`;
      }
    }
    const entry = out.get(key) ?? { key, label, requests: 0 };
    entry.requests += row.requests;
    out.set(key, entry);
  }
  if (!hasCity) return [];
  const other = out.get("__other__");
  out.delete("__other__");
  const sorted = [...out.values()].sort((a, b) => b.requests - a.requests);
  return other ? [...sorted, other] : sorted;
}

/** TrafficIpMode::breakdownLabel() and breakdownHelper(). */
export function ipBreakdown(mode: TrafficIpMode): { label: string; helper: string } {
  return mode === "anonymized"
    ? { label: "Top networks", helper: "Busiest client networks. IPs are anonymized to /24 (IPv4) and /48 (IPv6)." }
    : { label: "Top IPs", helper: "Busiest client IPs (real visitor IP, resolved behind Cloudflare / reverse proxies)." };
}

/** A breakdown row's label: `__other__` as "Other", an empty value as "Unknown" (or "Direct" for referers). */
export function breakdownLabel(dimension: string, value: string): string {
  if (value === "__other__") return "Other";
  if (value === "") return dimension === "referer" ? "Direct / none" : "Unknown";
  return value;
}

/** The leaderboard row's own Analytics page (TrafficResource::analyticsLink()); null for a key no resource owns. */
export function appAnalyticsHref(row: Pick<TrafficAppRow, "kind" | "uuid" | "projectUuid" | "environmentUuid">): string | null {
  if (!row.kind || !row.projectUuid || !row.environmentUuid) return null;
  return `/project/${row.projectUuid}/environment/${row.environmentUuid}/${row.kind}/${row.uuid}/analytics`;
}

/** The query string of a view: the range and the filters that are set. */
export function trafficQuery(range: TrafficRange, serverUuid: string, appUuid: string): string {
  const q = new URLSearchParams({ range });
  if (serverUuid) q.set("server", serverUuid);
  if (appUuid) q.set("app", appUuid);
  return q.toString();
}

/** Live: every 60 seconds (the Sentinel cache's TTL in Coolify), off by default. */
export const TRAFFIC_POLL_SECONDS = 60;
