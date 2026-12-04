// Derived from coollabsio/coolify@91b7e3e:app/Services/FleetMetricsAggregator.php (fleetKpis, sumSeriesByBucket),
// app/Services/SentinelMetricsClient.php (pageUrls, startBatch, guard, summary, containersCurrent, history,
// networkHistory, seriesRows, rangeFrom, bucketMs, rootMount), app/Support/Metrics/PressureLevel.php (for) and
// app/Livewire/Concerns/BuildsMetricsChartPayload.php (buildChartPayload) (Apache-2.0), modified.
//
// DP-330: the global Metrics page's fleet totals, health states and combined charts (Fleet\Metrics::loadData()). Pure:
// the one SSH batch a server's Sentinel answers (its summary, its running containers and five histories, bucketed for
// the range), what is made of each answer, and the fleet's KPIs and charts across the servers' answers.
import { rootMountName, type Point } from "./sentinel-metrics.js";

export const FLEET_RANGES = ["24h", "7d", "30d"] as const;
export type FleetRange = (typeof FLEET_RANGES)[number];

/** Fleet\Metrics::setRange(): one of the three, else 24h. */
export const fleetRange = (v: string | null | undefined): FleetRange => (FLEET_RANGES.includes(v as FleetRange) ? (v as FleetRange) : "24h");

/** SentinelMetricsClient::bucketMs() */
export function bucketMs(range: FleetRange): number {
  return range === "7d" ? 30 * 60_000 : range === "30d" ? 2 * 60 * 60_000 : 5 * 60_000;
}

/** SentinelMetricsClient::rangeFrom(): now at the start of its minute, less the range, as an ISO 8601 Zulu string. */
export function rangeFrom(range: FleetRange, now: Date): string {
  const minute = Math.floor(now.getTime() / 60_000) * 60_000;
  const days = range === "7d" ? 7 : range === "30d" ? 30 : 1;
  return `${new Date(minute - days * 86_400_000).toISOString().slice(0, 19)}Z`;
}

const BASE = "http://localhost:8888/api";
/** The history metrics, in the batch's order after the summary and the containers. */
const HISTORY = ["cpu", "memory", "disk", "load", "network"] as const;

/** pageUrls(): every URL the page reads for one server. */
export function fleetUrls(range: FleetRange, now: Date): string[] {
  const query = `?from=${rangeFrom(range, now)}&bucket_ms=${bucketMs(range)}`;
  return [`${BASE}/summary`, `${BASE}/containers/current`, ...HISTORY.map((m) => `${BASE}/${m}/history${query}`)];
}

/**
 * startBatch(): one `docker exec` that curls every URL in order, the answers separated by 0x1E, `true` last so a failed
 * curl empties only its own answer. The token reaches curl on stdin, never as an argument.
 */
export function fleetCommand(token: string, range: FleetRange, now: Date): string {
  const script = fleetUrls(range, now)
    .map((url) => `curl -s --connect-timeout 3 --max-time 10 -H @- "${url}" <<'COOLIFY_SENTINEL_AUTH'\nAuthorization: Bearer ${token}\nCOOLIFY_SENTINEL_AUTH`)
    .join("\nprintf '\\036'\n");
  return `docker exec -i coolify-sentinel sh -s <<'COOLIFY_SENTINEL_SCRIPT'\n${script}\ntrue\nCOOLIFY_SENTINEL_SCRIPT`;
}

/** guard(): the answer as JSON; null when it is not JSON or is Sentinel's error. */
function guard(answer: string | undefined): unknown {
  if (answer === undefined) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(answer.trim());
  } catch {
    return null;
  }
  if (payload === null) return null;
  if (typeof payload === "object" && !Array.isArray(payload) && "error" in payload) return null;
  return payload;
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const has = (o: Record<string, unknown>, k: string) => o[k] !== undefined && o[k] !== null;
const float = (v: unknown): number => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const int = (v: unknown): number => Math.trunc(float(v));
/** PHP's round($v, $p). */
const round = (v: number, p: number): number => {
  const f = 10 ** p;
  return Math.round(Number((v * f).toPrecision(15))) / f;
};

/** A server's row of the page (Fleet\Metrics: the summary merged with its name, or rowWithoutMetrics()). */
export interface FleetServerRow {
  uuid: string;
  name: string;
  online: boolean;
  reporting: boolean;
  cpu: number | null;
  memUsed: number | null;
  memTotal: number | null;
  diskUsed: number | null;
  diskTotal: number | null;
  diskPercent: number | null;
  load1: number | null;
  netRx: number | null;
  netTx: number | null;
  containers: number | null;
}

/** rootMount(): the root disk of the summary's disks. */
function rootMount(mounts: unknown): { used: number | null; total: number | null; percent: number | null } {
  const list = Array.isArray(mounts) ? mounts.map(rec) : [];
  const root = list.some((m) => "mount" in m) ? list.find((m) => m.mount === rootMountName(list)) : list[0];
  if (!root) return { used: null, total: null, percent: null };
  return { used: int(root.used ?? 0), total: int(root.total ?? 0), percent: float(root.usedPercent ?? 0) };
}

/** summary(): the summary's current values; null when Sentinel gave none. */
export function summaryOf(answer: string | undefined): Omit<FleetServerRow, "uuid" | "name" | "reporting" | "containers"> | null {
  const json = guard(answer);
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  const j = rec(json);
  const cpu = rec(j.cpu);
  const memory = rec(j.memory);
  const load = rec(j.load);
  const network = rec(j.network);
  const disk = rootMount(j.disk ?? []);
  return {
    online: true,
    cpu: has(cpu, "percent") ? float(cpu.percent) : null,
    memUsed: has(memory, "used") ? int(memory.used) : null,
    memTotal: has(memory, "total") ? int(memory.total) : null,
    diskUsed: disk.used,
    diskTotal: disk.total,
    diskPercent: disk.percent,
    load1: has(load, "load1") ? float(load.load1) : null,
    netRx: has(network, "rxBytesPerSec") ? float(network.rxBytesPerSec) : null,
    netTx: has(network, "txBytesPerSec") ? float(network.txBytesPerSec) : null,
  };
}

/** containersCurrent(): the number of running containers (a removed container has no running status). */
export function runningContainers(answer: string | undefined): number {
  const json = guard(answer);
  if (!Array.isArray(json)) return 0;
  return json.filter((c) => rec(rec(c).status).state === "running").length;
}

/** seriesRows(): the rows averaged into the range's buckets (rounded to 2), the root disk only for the disk. */
export function seriesRows(answer: string | undefined, field: string, range: FleetRange, rootOnly = false): Point[] {
  const json = guard(answer);
  if (!Array.isArray(json)) return [];
  let rows = json.map(rec);
  if (rootOnly && rows.some((r) => "mount" in r)) {
    const mount = rootMountName(rows);
    rows = rows.filter((r) => (r.mount ?? null) === mount);
  }
  const size = bucketMs(range);
  const sums = new Map<number, number>();
  const counts = new Map<number, number>();
  for (const r of rows) {
    const bucket = Math.floor(int(r.time ?? 0) / size) * size;
    sums.set(bucket, (sums.get(bucket) ?? 0) + float(r[field] ?? 0));
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...sums.keys()].sort((a, b) => a - b).map((b) => [b, round(sums.get(b)! / counts.get(b)!, 2)]);
}

export interface FleetSeries {
  cpu: Point[];
  memory: Point[];
  disk: Point[];
  load: Point[];
  networkRx: Point[];
  networkTx: Point[];
}

/** One server's answer, as Fleet\Metrics::loadData() reads it. */
export interface FleetServerRead {
  row: FleetServerRow;
  series: FleetSeries;
}

/**
 * loadData() for one server: `output` is the batch's answers (null when the server could not be asked or is not
 * functional). Without a summary the row has no values; a Sentinel without a summary endpoint still has CPU and memory
 * history, and the network history is read only with a summary.
 */
export function fleetServerRead(server: { uuid: string; name: string; functional: boolean }, output: string | null, range: FleetRange): FleetServerRead {
  const answers = output === null ? [] : output.split("\x1e");
  if (output !== null && answers.length !== 2 + HISTORY.length) answers.length = 0;
  const [summaryAnswer, containersAnswer, cpu, memory, disk, load, network] = answers;
  const summary = summaryOf(summaryAnswer);
  const series: FleetSeries = {
    cpu: seriesRows(cpu, "percent", range),
    memory: seriesRows(memory, "used", range),
    disk: summary ? seriesRows(disk, "usedPercent", range, true) : [],
    load: summary ? seriesRows(load, "load1", range) : [],
    networkRx: summary ? seriesRows(network, "rxBytesPerSec", range) : [],
    networkTx: summary ? seriesRows(network, "txBytesPerSec", range) : [],
  };
  if (!summary) {
    return {
      row: { uuid: server.uuid, name: server.name, online: server.functional, reporting: false, cpu: null, memUsed: null, memTotal: null, diskUsed: null, diskTotal: null, diskPercent: null, load1: null, netRx: null, netTx: null, containers: null },
      series,
    };
  }
  return { row: { ...summary, uuid: server.uuid, name: server.name, online: true, reporting: true, containers: runningContainers(containersAnswer) }, series };
}

/** PressureLevel::for() */
export function pressureLevel(percent: number | null, kind: "cpu" | "memory" | "disk" | "default" = "default"): "ok" | "warning" | "error" {
  if (percent === null) return "ok";
  const [warn, error] = kind === "disk" ? [80, 90] : [70, 90];
  return percent >= error ? "error" : percent >= warn ? "warning" : "ok";
}

/** FleetMetricsAggregator::percent() */
const percent = (used: number | null, total: number | null): number => (!total ? 0 : round(((used ?? 0) / total) * 100, 1));

export interface FleetKpis {
  serversOnline: number;
  serversReporting: number;
  serversTotal: number;
  needsAttention: number;
  cpuAvg: number;
  cpuApproximate: boolean;
  cpuBusiest: { name: string; percent: number } | null;
  memUsed: number;
  memTotal: number;
  memPercent: number;
  diskUsed: number;
  diskTotal: number;
  diskPercent: number;
  netRx: number;
  netTx: number;
  loadBusiest: number;
  loadAvg: number;
  containers: number;
}

/** FleetMetricsAggregator::fleetKpis() */
export function fleetKpis(rows: readonly FleetServerRow[]): FleetKpis {
  const online = rows.filter((r) => r.online);
  const reporting = online.filter((r) => r.reporting);
  const present = (k: keyof FleetServerRow) => reporting.filter((r) => r[k] !== null).map((r) => float(r[k]));
  const sum = (k: keyof FleetServerRow) => reporting.reduce((a, r) => a + float(r[k] ?? 0), 0);
  const cpuValues = present("cpu");
  let busiest: FleetKpis["cpuBusiest"] = null;
  for (const r of reporting) if (r.cpu !== null && (busiest === null || r.cpu > busiest.percent)) busiest = { name: r.name, percent: r.cpu };
  const memUsed = Math.trunc(sum("memUsed"));
  const memTotal = Math.trunc(sum("memTotal"));
  const diskUsed = Math.trunc(sum("diskUsed"));
  const diskTotal = Math.trunc(sum("diskTotal"));
  const load1 = present("load1");
  const needsAttention = reporting.filter((r) => pressureLevel(r.cpu, "cpu") !== "ok" || pressureLevel(percent(r.memUsed, r.memTotal), "memory") !== "ok" || pressureLevel(r.diskPercent, "disk") !== "ok").length;
  return {
    serversOnline: online.length,
    serversReporting: reporting.length,
    serversTotal: rows.length,
    needsAttention,
    cpuAvg: cpuValues.length ? round(cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length, 1) : 0,
    cpuApproximate: cpuValues.length > 1,
    cpuBusiest: busiest,
    memUsed,
    memTotal,
    memPercent: percent(memUsed, memTotal),
    diskUsed,
    diskTotal,
    diskPercent: percent(diskUsed, diskTotal),
    netRx: sum("netRx"),
    netTx: sum("netTx"),
    loadBusiest: load1.length ? Math.max(...load1) : 0,
    loadAvg: load1.length ? round(load1.reduce((a, b) => a + b, 0) / load1.length, 2) : 0,
    containers: Math.trunc(sum("containers")),
  };
}

/** FleetMetricsAggregator::sumSeriesByBucket(): per bucket, the sum (or the average) across the servers. */
export function sumSeriesByBucket(seriesPerServer: readonly Point[][], mode: "sum" | "avg"): Point[] {
  const totals = new Map<number, number>();
  const counts = new Map<number, number>();
  for (const series of seriesPerServer) {
    for (const [ts, value] of series) {
      totals.set(ts, (totals.get(ts) ?? 0) + value);
      counts.set(ts, (counts.get(ts) ?? 0) + 1);
    }
  }
  return [...totals.keys()].sort((a, b) => a - b).map((ts) => [ts, round(mode === "avg" ? totals.get(ts)! / counts.get(ts)! : totals.get(ts)!, 2)]);
}

/** buildChartPayload()'s trend series (the KPI tiles' sparklines are not ported). */
export interface FleetCharts {
  range: FleetRange;
  cpu: Point[];
  memory: Point[];
  disk: Point[];
  load: Point[];
  networkRx: Point[];
  networkTx: Point[];
}

/** buildChartPayload(): CPU, disk and load averaged across the servers; memory and network summed. */
export function fleetCharts(reads: readonly FleetServerRead[], range: FleetRange): FleetCharts {
  const of = (k: keyof FleetSeries) => reads.map((r) => r.series[k]);
  return {
    range,
    cpu: sumSeriesByBucket(of("cpu"), "avg"),
    memory: sumSeriesByBucket(of("memory"), "sum"),
    disk: sumSeriesByBucket(of("disk"), "avg"),
    load: sumSeriesByBucket(of("load"), "avg"),
    networkRx: sumSeriesByBucket(of("networkRx"), "sum"),
    networkTx: sumSeriesByBucket(of("networkTx"), "sum"),
  };
}

/** The fleet endpoint's answer. */
export interface FleetMetricsPage {
  /** Fleet\Metrics::$serverOptions: the org's servers with metrics on. */
  servers: Array<{ uuid: string; name: string }>;
  range: FleetRange;
  /** The server the page is scoped to ("" for all). */
  serverUuid: string;
  kpis: FleetKpis;
  serverRows: FleetServerRow[];
  charts: FleetCharts;
}

/** loadData(): the KPIs, rows and charts of the servers read. */
export function fleetPage(servers: FleetMetricsPage["servers"], reads: readonly FleetServerRead[], range: FleetRange, serverUuid: string): FleetMetricsPage {
  const rows = reads.map((r) => r.row);
  return { servers, range, serverUuid, kpis: fleetKpis(rows), serverRows: rows, charts: fleetCharts(reads, range) };
}

/** Runs `fn` over `items`, at most `limit` at a time, keeping their order. */
export async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
