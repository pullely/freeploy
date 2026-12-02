// Derived from coollabsio/coolify@91b7e3e:app/Traits/HasMetrics.php (prefetchMetrics, getCpuMetrics, getMemoryMetrics,
// getDiskMetrics, getLoadMetrics, getNetworkMetrics, fetchMetricRows, mapRows, averagePerMinute, getMetricsEndpoint),
// app/Services/SentinelMetricsClient.php (fetchOverSsh, rootMountName), bootstrap/helpers/shared.php (downsampleLTTB,
// convertContainerMemoryBytesToMegabytes) and app/Livewire/Server/Charts.php (loadData) (Apache-2.0), modified.
//
// DP-178: the metrics charts. Coolify keeps no metrics: Sentinel stores them on the server and Coolify reads its API
// (localhost:8888 inside the coolify-sentinel container) over SSH, the token on curl's stdin. Pure: the batch, and what
// it makes of Sentinel's answers. A resource's metrics (its container's) use the same path with the container's uuid.

export type MetricType = "cpu" | "memory" | "disk" | "load" | "network";
export const SERVER_METRIC_TYPES: readonly MetricType[] = ["cpu", "memory", "disk", "load", "network"];

export type Point = [number, number];

/** now()->subMinutes($mins)->toIso8601ZuluString() */
export function metricsFrom(now: Date, mins: number): string {
  return `${new Date(now.getTime() - mins * 60_000).toISOString().slice(0, 19)}Z`;
}

/** getMetricsEndpoint(): a server's history, or a container's (`containerUuid`). */
export function metricsEndpoint(type: MetricType, from: string, mins: number, containerUuid: string | null = null): string {
  const base = "http://localhost:8888/api";
  let query = `from=${from}`;
  if (mins > 60) query += `&bucket_ms=${Math.ceil(mins / 1000) * 60_000}`;
  return containerUuid === null ? `${base}/${type}/history?${query}` : `${base}/container/${containerUuid}/${type}/history?${query}`;
}

const curl = (endpoint: string, token: string): string => `curl -sS --connect-timeout 2 --max-time 3 -H @- "${endpoint}" <<'COOLIFY_SENTINEL_AUTH'\nAuthorization: Bearer ${token}\nCOOLIFY_SENTINEL_AUTH`;

/**
 * prefetchMetrics() (several types) and fetchMetricRows() (one): one SSH batch that asks Sentinel inside its container,
 * the answers separated by 0x1E. The token is in the heredoc, never an argument.
 */
export function metricsCommand(types: readonly MetricType[], token: string, now: Date, mins: number, containerUuid: string | null = null): string {
  const from = metricsFrom(now, mins);
  const script = types.map((t) => curl(metricsEndpoint(t, from, mins, containerUuid), token)).join("\nprintf '\\036'\n");
  return `docker exec -i coolify-sentinel sh -s <<'COOLIFY_SENTINEL_SCRIPT'\n${script}\nCOOLIFY_SENTINEL_SCRIPT`;
}

/** fetchMetricRows()'s error: Sentinel's, the unauthorized one explained. */
export class MetricsError extends Error {}

/** fetchMetricRows() over one answer: its rows, or Sentinel's error. */
export function metricRows(response: string): Array<Record<string, unknown>> {
  if (response.includes("error")) {
    let error = "Something is not okay, are you okay?";
    try {
      const parsed = JSON.parse(response) as { error?: unknown };
      if (parsed && typeof parsed === "object" && parsed.error !== undefined && parsed.error !== null) error = String(parsed.error);
    } catch {
      // data_get() of a string that is not JSON: the default.
    }
    if (error === "Unauthorized") error = "Unauthorized, please check your metrics token or restart Sentinel to set a new token.";
    throw new MetricsError(error);
  }
  try {
    const rows = JSON.parse(response) as unknown;
    return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
  } catch {
    return [];
  }
}

/** averagePerMinute() */
export function averagePerMinute(metrics: Point[]): Point[] {
  const sums = new Map<number, number>();
  const counts = new Map<number, number>();
  for (const [time, value] of metrics) {
    const bucket = Math.floor(time / 60_000) * 60_000;
    sums.set(bucket, (sums.get(bucket) ?? 0) + value);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...sums.keys()].sort((a, b) => a - b).map((b) => [b, sums.get(b)! / counts.get(b)!]);
}

/** downsampleLTTB() */
export function downsampleLTTB(data: Point[], threshold: number): Point[] {
  const length = data.length;
  if (threshold >= length || threshold <= 2) return data;
  const sampled: Point[] = [data[0]!];
  const bucketSize = (length - 2) / (threshold - 2);
  let a = 0;
  for (let i = 0; i < threshold - 2; i++) {
    const bucketStart = Math.floor((i + 1) * bucketSize) + 1;
    const bucketEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, length - 1);
    const nextStart = Math.floor((i + 2) * bucketSize) + 1;
    const nextEnd = Math.min(Math.floor((i + 3) * bucketSize) + 1, length - 1);
    let avgX = 0;
    let avgY = 0;
    const nextCount = nextEnd - nextStart + 1;
    if (nextCount > 0) {
      for (let j = nextStart; j <= nextEnd; j++) {
        avgX += data[j]![0];
        avgY += data[j]![1];
      }
      avgX /= nextCount;
      avgY /= nextCount;
    }
    let maxArea = -1;
    let maxIndex = bucketStart;
    const [ax, ay] = data[a]!;
    for (let j = bucketStart; j <= bucketEnd; j++) {
      const area = Math.abs((ax - avgX) * (data[j]![1] - ay) - (ax - data[j]![0]) * (avgY - ay)) * 0.5;
      if (area > maxArea) {
        maxArea = area;
        maxIndex = j;
      }
    }
    sampled.push(data[maxIndex]!);
    a = maxIndex;
  }
  sampled.push(data[length - 1]!);
  return sampled;
}

/** mapRows() */
export function mapRows(rows: Array<Record<string, unknown>>, field: string, mins: number): Point[] {
  let metrics: Point[] = rows.map((r) => [Math.trunc(Number(r.time)), Number(r[field] ?? 0)]);
  if (mins > 24 * 60) metrics = averagePerMinute(metrics);
  if (mins > 60 && metrics.length > 1000) metrics = downsampleLTTB(metrics, 1000);
  return metrics;
}

/** SentinelMetricsClient::ROOT_MOUNTS */
const ROOT_MOUNTS = ["/", "/app/db", "/data/coolify", "/data"];

/** SentinelMetricsClient::rootMountName(): the first of the root mounts the rows have, else the only mount, else null. */
export function rootMountName(rows: Array<Record<string, unknown>>): string | null {
  const mounts = [...new Set(rows.map((r) => r.mount).filter((m) => m !== undefined))];
  for (const m of ROOT_MOUNTS) if (mounts.includes(m)) return m;
  return mounts.length === 1 ? (mounts[0] as string) : null;
}

/** convertContainerMemoryBytesToMegabytes(): PHP's round(…, 2). */
const toMegabytes = (metrics: Point[]): Point[] => metrics.map(([t, v]) => [Math.trunc(t), Math.round((v / 1024 / 1024) * 100) / 100]);

/** The series Charts::loadData() sends; a resource's (`container`) memory in megabytes, without disk, load and network. */
export interface MetricSeries {
  cpu: Point[];
  memory: Point[];
  disk: Point[] | null;
  load: Point[] | null;
  network: { rx: Point[]; tx: Point[] } | null;
}

/** get*Metrics() over the answers of one batch, in `types` order. */
export function seriesOf(types: readonly MetricType[], responses: readonly string[], mins: number, container = false): Partial<MetricSeries> {
  const out: Partial<MetricSeries> = {};
  types.forEach((type, i) => {
    const response = responses[i] ?? "";
    if (type === "cpu") out.cpu = mapRows(metricRows(response), "percent", mins);
    else if (type === "memory") out.memory = container ? toMegabytes(mapRows(metricRows(response), "used", mins)) : mapRows(metricRows(response), "usedPercent", mins);
    else if (type === "load") out.load = mapRows(metricRows(response), "load1", mins);
    else if (type === "network") {
      const rows = metricRows(response);
      out.network = { rx: mapRows(rows, "rxBytesPerSec", mins), tx: mapRows(rows, "txBytesPerSec", mins) };
    } else {
      let rows = metricRows(response);
      if (rows.some((r) => "mount" in r)) {
        const mount = rootMountName(rows);
        rows = rows.filter((r) => (r.mount ?? null) === mount);
      }
      out.disk = mapRows(rows, "usedPercent", mins);
    }
  });
  return out;
}

/**
 * Charts::loadData(): CPU and memory must answer; disk, load and network are optional (an older Sentinel 404s them),
 * each null when its answer is an error. Answers that do not split into one per type are no answer (null).
 */
export function chartSeries(output: string | null, mins: number, types: readonly MetricType[] = SERVER_METRIC_TYPES, container = false): MetricSeries | null {
  if (output === null || output.trim() === "") return null;
  const responses = output.split("\x1e").map((r) => r.trim());
  if (responses.length !== types.length) return null;
  const pick = (type: MetricType) => responses[types.indexOf(type)] ?? "";
  const required = seriesOf(["cpu", "memory"], [pick("cpu"), pick("memory")], mins, container);
  const optional = <K extends "disk" | "load" | "network">(type: K & MetricType): MetricSeries[K] | null => {
    if (!types.includes(type)) return null;
    try {
      return (seriesOf([type], [pick(type)], mins, container)[type] as MetricSeries[K]) ?? null;
    } catch {
      return null;
    }
  };
  return { cpu: required.cpu ?? [], memory: required.memory ?? [], disk: optional("disk"), load: optional("load"), network: optional("network") };
}

// ---------------------------------------------------------------- DP-212: a resource's metrics and the canvas's usage

/** Project/Shared/Metrics::loadData(): prefetchMetrics(['cpu', 'memory']) of the resource's container. */
export const RESOURCE_METRIC_TYPES: readonly MetricType[] = ["cpu", "memory"];

/**
 * Metrics::loadData() over one batch's answers: the container's CPU (percent) and memory (megabytes); null when the
 * answers do not split into two (fetchOverSsh()'s null). Throws Sentinel's error (MetricsError), as getCpuMetrics() does.
 */
export function resourceSeries(output: string | null, mins: number): { cpu: Point[]; memory: Point[] } | null {
  if (output === null || output.trim() === "") return null;
  const responses = output.split("\x1e").map((r) => r.trim());
  if (responses.length !== RESOURCE_METRIC_TYPES.length) return null;
  const s = seriesOf(RESOURCE_METRIC_TYPES, responses, mins, true);
  return { cpu: s.cpu ?? [], memory: s.memory ?? [] };
}

/** ServerCanvas::usage(): prefetchMetrics(['cpu', 'memory', 'disk'], 1). */
export const CANVAS_USAGE_TYPES: readonly MetricType[] = ["cpu", "memory", "disk"];
export const CANVAS_USAGE_MINUTES = 1;

export interface CanvasUsage {
  cpu: number | null;
  memory: number | null;
  disk: number | null;
}

/** PHP's round($value, 1) of a non-negative number. */
const round1 = (v: number): number => Math.round(Number((v * 10).toPrecision(15))) / 10;

/**
 * ServerCanvas::usage() over one batch's answers: each type's latest value rounded to one decimal, null when Sentinel
 * did not answer, answered an error or had no rows ($latest()'s catch).
 */
export function canvasUsage(output: string | null): CanvasUsage {
  const none: CanvasUsage = { cpu: null, memory: null, disk: null };
  if (output === null || output.trim() === "") return none;
  const responses = output.split("\x1e").map((r) => r.trim());
  if (responses.length !== CANVAS_USAGE_TYPES.length) return none;
  const latest = (type: "cpu" | "memory" | "disk", i: number): number | null => {
    try {
      const points = (seriesOf([type], [responses[i]!], CANVAS_USAGE_MINUTES)[type] ?? []) as Point[];
      const value = points.at(-1)?.[1];
      return typeof value === "number" && Number.isFinite(value) ? round1(value) : null;
    } catch {
      return null;
    }
  };
  return { cpu: latest("cpu", 0), memory: latest("memory", 1), disk: latest("disk", 2) };
}
