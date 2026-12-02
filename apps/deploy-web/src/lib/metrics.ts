// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/charts.blade.php,
// resources/views/livewire/project/shared/metrics.blade.php, resources/views/layouts/base.blade.php (renderChartLegend,
// chartTooltipTime, cpuColor, ramColor), app/Livewire/Server/Charts.php and app/Livewire/Project/Shared/Metrics.php
// (updatedInterval, pollSeconds) (Apache-2.0), modified.
//
// DP-212: what the metrics charts compute — the time ranges, the live refresh rate, the value formatters, the legend's
// last value and the y axis (ApexCharts' `max: max * 1.2`, `forceNiceScale`, four ticks). No DOM here.

export type Point = [number, number];

/** The Time range listbox (both views). */
export const METRIC_INTERVALS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 5, label: "Last 5 minutes" },
  { value: 10, label: "Last 10 minutes" },
  { value: 30, label: "Last 30 minutes" },
  { value: 60, label: "Last hour" },
  { value: 720, label: "Last 12 hours" },
  { value: 10080, label: "Last week" },
  { value: 43200, label: "Last 30 days" },
];

export const LIVE_HELP = "Ranges up to one hour refresh live every five seconds. Longer ranges load once; turn on live refresh to update them every minute.";

/** updatedInterval(): ranges up to one hour start live. */
export const liveFor = (interval: number): boolean => interval <= 60;

/** pollSeconds(): every 5 seconds up to an hour, every minute beyond; null when live refresh is off. */
export function pollSeconds(interval: number, live: boolean): number | null {
  if (!live) return null;
  return interval <= 60 ? 5 : 60;
}

/** base.blade.php's chart colors (the same in both themes), and the other series' own. */
export const CHART_COLORS = { cpu: "#1e90ff", memory: "#00ced1", disk: "#ef4444", rx: "#10b981", tx: "#f59e0b", load: "#14b8a6" } as const;

/** formatPercent: two decimals under 1, one otherwise, without trailing zeros. */
export function formatPercent(value: number): string {
  const n = Number(value);
  const precision = Math.abs(n) < 1 ? 2 : 1;
  return `${Number(n.toFixed(precision))}%`;
}

/** formatNumber: two decimals at most, in the browser's locale. */
export const formatNumber = (value: number): string => Number(Number(value).toFixed(2)).toLocaleString();

/** formatBytes: 1024 steps, two decimals above bytes. */
export function formatBytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = Number(value) || 0;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit++;
  }
  return `${Number(amount.toFixed(unit === 0 ? 0 : 2))} ${units[unit]}`;
}

export const formatRate = (value: number): string => `${formatBytes(value)}/s`;

/** The resource page's formatMemory: megabytes, gigabytes from 1024 MB. */
export const formatMemory = (value: number): string => (value >= 1024 ? `${Number((value / 1024).toFixed(1))} GB` : `${Math.round(value)} MB`);

/** renderChartLegend(): the series' last known value. */
export function lastValue(data: readonly Point[] | null | undefined): number | null {
  for (let i = (data?.length ?? 0) - 1; i >= 0; i--) {
    const v = data![i]![1];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

/** A "nice" step (1, 2, 2.5, 5 × 10^n) at least `raw`. */
function niceStep(raw: number): number {
  if (!(raw > 0)) return 1;
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  for (const m of [1, 2, 2.5, 5, 10]) if (m * base >= raw - 1e-12) return m * base;
  return 10 * base;
}

/**
 * The y axis: from 0 to the series' maximum × 1.2 (1 when there is none), rounded up to four nice steps — ApexCharts'
 * `min: 0, max: max => max > 0 ? max * 1.2 : 1, forceNiceScale, tickAmount: 4`.
 */
export function yScale(series: ReadonlyArray<readonly Point[]>): { max: number; ticks: number[] } {
  let max = 0;
  for (const s of series) for (const [, v] of s) if (Number.isFinite(v) && v > max) max = v;
  const top = max > 0 ? max * 1.2 : 1;
  const step = niceStep(top / 4);
  const ticks = [0, 1, 2, 3, 4].map((i) => Number((i * step).toPrecision(12)));
  return { max: ticks[4]!, ticks };
}

/** The x axis: the series' first and last time (one minute around a single point). */
export function xDomain(series: ReadonlyArray<readonly Point[]>): [number, number] | null {
  let min = Infinity;
  let max = -Infinity;
  for (const s of series)
    for (const [t] of s) {
      if (t < min) min = t;
      if (t > max) max = t;
    }
  if (!Number.isFinite(min)) return null;
  return min === max ? [min - 30_000, max + 30_000] : [min, max];
}

/** Up to `count` evenly spaced times for the x axis labels. */
export function xTicks([from, to]: [number, number], count = 5): number[] {
  if (count < 2) return [from];
  return Array.from({ length: count }, (_, i) => Math.round(from + ((to - from) * i) / (count - 1)));
}

/** ApexCharts' datetime labels: the time of day for a range within a day, the date beyond. */
export function formatTick(time: number, span: number): string {
  const d = new Date(time);
  if (span > 2 * 24 * 3600_000) return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(span <= 10 * 60_000 ? { second: "2-digit" } : {}) });
}

/** chartTooltipTime(): the browser's time with seconds, as the tooltip shows it. */
export const tooltipTime = (time: number): string =>
  new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** The point of `data` closest in time to `time` (the tooltip's), or null. */
export function nearestIndex(data: readonly Point[], time: number): number | null {
  if (data.length === 0) return null;
  let lo = 0;
  let hi = data.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid]![0] < time) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(data[lo - 1]![0] - time) <= Math.abs(data[lo]![0] - time)) return lo - 1;
  return lo;
}
