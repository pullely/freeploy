// DP-310: what the global Metrics page (/metrics, pages/FleetMetrics.tsx) computes. No DOM here.

/** A server as GET …/servers lists it: what the page reads. */
export interface FleetServer {
  uuid: string;
  name: string;
}

/** The servers the page shows a card for, by name (fleet/metrics.blade.php's server listbox order). */
export function metricsServers(servers: readonly FleetServer[]): FleetServer[] {
  return [...servers].sort((a, b) => a.name.localeCompare(b.name));
}

/** The server listbox: "All servers", then each server. */
export function fleetServerOptions(servers: readonly FleetServer[]): Array<{ value: string; label: string }> {
  return [{ value: "", label: "All servers" }, ...servers.map((s) => ({ value: s.uuid, label: s.name }))];
}

/**
 * <x-live-toggle title="… (updates every 60 seconds)">: the fleet page refreshes every minute while live, whatever the
 * range, as each server's card asks its own Sentinel over SSH; null when live refresh is off.
 */
export function fleetPollSeconds(live: boolean): number | null {
  return live ? 60 : null;
}

// ---------------------------------------------------------------- DP-330: the fleet endpoint's totals and charts

type Point = [number, number];

/** GET …/servers/fleet-metrics: FleetMetricsAggregator::fleetKpis(). */
export interface FleetKpis {
  serversOnline: number;
  serversReporting: number;
  serversTotal: number;
  needsAttention: number;
  cpuAvg: number;
  cpuApproximate: boolean;
  memUsed: number;
  memTotal: number;
  memPercent: number;
  diskPercent: number;
  netRx: number;
  netTx: number;
  containers: number;
}

/** A server's row (the summary, or none when its Sentinel did not answer). */
export interface FleetServerRow {
  uuid: string;
  name: string;
  online: boolean;
  reporting: boolean;
  cpu: number | null;
  memUsed: number | null;
  memTotal: number | null;
  diskPercent: number | null;
  load1: number | null;
  netRx: number | null;
  netTx: number | null;
  containers: number | null;
}

export interface FleetMetrics {
  servers: FleetServer[];
  range: string;
  serverUuid: string;
  kpis: FleetKpis;
  serverRows: FleetServerRow[];
  charts: { cpu: Point[]; memory: Point[]; disk: Point[]; load: Point[]; networkRx: Point[]; networkTx: Point[] };
}

/** fleet/metrics.blade.php's range listbox. */
export const FLEET_RANGE_OPTIONS = [
  { value: "24h", label: "Last 24 hours" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
];

/** The Servers online tile's health bar: healthy, needing attention, without metrics, offline. */
export function fleetHealth(k: Pick<FleetKpis, "serversTotal" | "serversOnline" | "serversReporting" | "needsAttention">): { total: number; healthy: number; attention: number; noMetrics: number; offline: number } {
  const total = Math.max(1, k.serversTotal);
  const online = k.serversOnline;
  const reporting = Math.min(online, k.serversReporting);
  const attention = Math.min(reporting, k.needsAttention);
  return { total, healthy: Math.max(0, reporting - attention), attention, noMetrics: online - reporting, offline: Math.max(0, total - online) };
}

/** PressureLevel::for() */
export function pressureLevel(percent: number | null, kind: "cpu" | "memory" | "disk"): "ok" | "warning" | "error" {
  if (percent === null) return "ok";
  const [warn, error] = kind === "disk" ? [80, 90] : [70, 90];
  return percent >= error ? "error" : percent >= warn ? "warning" : "ok";
}

/** A row's memory percent (the view's round($memUsed / $memTotal * 100, 1)); null without a total. */
export const rowMemoryPercent = (r: Pick<FleetServerRow, "memUsed" | "memTotal">): number | null => (r.memTotal ? Math.round(((r.memUsed ?? 0) / r.memTotal) * 1000) / 10 : null);

/** The Servers table's order: by CPU, the servers without metrics last. */
export const sortFleetRows = (rows: readonly FleetServerRow[]): FleetServerRow[] => [...rows].sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1));

/** compactNumber(): 1.2K, 3.4M. */
export function compactNumber(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Number((n / 1000).toFixed(1))}K`;
  return `${Number((n / 1_000_000).toFixed(1))}M`;
}
