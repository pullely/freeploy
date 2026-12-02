// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/charts.blade.php,
// resources/views/livewire/project/shared/metrics.blade.php and resources/views/layouts/base.blade.php
// (renderChartLegend, chartTooltipTime) (Apache-2.0), modified.
//
// DP-212: the metrics charts. Coolify draws them with ApexCharts (an area per series with a gradient fill, a datetime x
// axis, a 0-based y axis with four ticks, a tooltip of the hovered time, the legend in the card's header with each
// series' last value). Freeploy has no charting dependency: this is the same chart as one inline SVG. Not Coolify's:
// the lines are straight between samples (ApexCharts' curve: 'smooth'), and the tooltips of a page's charts are not
// synchronized (syncChartTooltips).
import { useEffect, useId, useRef, useState } from "react";
import { formatTick, lastValue, nearestIndex, tooltipTime, xDomain, xTicks, yScale, type Point } from "../lib/metrics";

export interface ChartSeries {
  name: string;
  color: string;
  data: readonly Point[];
}

const PAD = { top: 8, right: 12, bottom: 22, left: 52 };

/** renderChartLegend(): a dot, the name and the last known value of each series. */
export function ChartLegend({ series, formatter }: { series: readonly ChartSeries[]; formatter: (v: number) => string }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      {series.map((s) => {
        const last = lastValue(s.data);
        return (
          <span key={s.name} className="inline-flex items-center gap-1.5">
            <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: s.color }} />
            <span className="text-neutral-500 dark:text-fg-dim">{s.name}</span>
            {last !== null ? <span className="font-medium tabular-nums text-black dark:text-fg">{formatter(last)}</span> : null}
          </span>
        );
      })}
    </div>
  );
}

/** One chart: the series as areas over time, or `emptyText` (ApexCharts' noData) when none has a point. */
export function MetricsChart({ series, formatter, emptyText, height = 240 }: { series: readonly ChartSeries[]; formatter: (v: number) => string; emptyText: string; height?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const gradient = useId().replace(/:/g, "");
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const datas = series.map((s) => s.data);
  const domain = xDomain(datas);
  const { max, ticks } = yScale(datas);
  const plotW = Math.max(0, width - PAD.left - PAD.right);
  const plotH = height - PAD.top - PAD.bottom;
  const x = (t: number) => (domain ? PAD.left + ((t - domain[0]) / (domain[1] - domain[0])) * plotW : PAD.left);
  const y = (v: number) => PAD.top + plotH - (Math.max(0, v) / max) * plotH;

  const hoverTime = hover !== null && domain ? domain[0] + ((hover - PAD.left) / Math.max(1, plotW)) * (domain[1] - domain[0]) : null;
  const hovered =
    hoverTime === null
      ? []
      : series.map((s) => {
          const i = nearestIndex(s.data, hoverTime);
          return i === null ? null : { name: s.name, color: s.color, point: s.data[i]! };
        });
  const anchor = hovered.find((h) => h !== null)?.point ?? null;

  return (
    <div ref={box} className="relative min-h-[240px] w-full" style={{ height }}>
      {!domain ? (
        <div className="flex h-full items-center justify-center text-sm text-neutral-500 dark:text-fg-dim">{emptyText}</div>
      ) : width > 0 ? (
        <svg
          width={width}
          height={height}
          role="img"
          aria-label={series.map((s) => s.name).join(", ")}
          className="text-neutral-500 dark:text-fg-dim"
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - rect.left;
            setHover(px >= PAD.left && px <= PAD.left + plotW ? px : null);
          }}
          onMouseLeave={() => setHover(null)}
        >
          <defs>
            {series.map((s, i) => (
              <linearGradient key={s.name} id={`${gradient}-${i}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.35} />
                <stop offset="90%" stopColor={s.color} stopOpacity={0.05} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} stroke="rgba(128, 128, 128, 0.14)" />
              <text x={PAD.left - 6} y={y(t)} dy="0.32em" textAnchor="end" fontSize="11" fill="currentColor">
                {formatter(t)}
              </text>
            </g>
          ))}
          {xTicks(domain, width < 480 ? 3 : 5).map((t, i, all) => (
            <text key={t} x={x(t)} y={height - 6} textAnchor={i === 0 ? "start" : i === all.length - 1 ? "end" : "middle"} fontSize="11" fill="currentColor">
              {formatTick(t, domain[1] - domain[0])}
            </text>
          ))}
          {series.map((s, i) => {
            if (s.data.length === 0) return null;
            const line = s.data.map(([t, v], j) => `${j === 0 ? "M" : "L"}${x(t).toFixed(1)},${y(v).toFixed(1)}`).join("");
            const area = `${line}L${x(s.data.at(-1)![0]).toFixed(1)},${y(0)}L${x(s.data[0]![0]).toFixed(1)},${y(0)}Z`;
            return (
              <g key={s.name}>
                <path d={area} fill={`url(#${gradient}-${i})`} />
                <path d={line} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
              </g>
            );
          })}
          {anchor ? <line x1={x(anchor[0])} x2={x(anchor[0])} y1={PAD.top} y2={PAD.top + plotH} stroke="currentColor" strokeOpacity={0.35} strokeDasharray="3 3" /> : null}
          {hovered.map((h) => (h ? <circle key={h.name} cx={x(h.point[0])} cy={y(h.point[1])} r={3} fill={h.color} /> : null))}
        </svg>
      ) : null}
      {anchor && width > 0 ? (
        <div
          className="apexcharts-tooltip-custom pointer-events-none absolute top-2 z-10 rounded-md border border-neutral-200 bg-white px-2.5 py-1.5 text-xs shadow-sm dark:border-white/[0.08] dark:bg-coolgray-100"
          style={x(anchor[0]) > width / 2 ? { right: width - x(anchor[0]) + 8 } : { left: x(anchor[0]) + 8 }}
        >
          {hovered.map((h) =>
            h ? (
              <div key={h.name} className="apexcharts-tooltip-custom-value">
                {h.name}: <span className="apexcharts-tooltip-value-bold font-medium">{formatter(h.point[1])}</span>
              </div>
            ) : null,
          )}
          <div className="apexcharts-tooltip-custom-title text-neutral-500 dark:text-fg-dim">{tooltipTime(anchor[0])}</div>
        </div>
      ) : null}
    </div>
  );
}

/** <x-live-toggle>: "Live" with a pulsing dot, or "Paused" with a play icon; the last click kept per browser under `storageKey`. */
export function LiveToggle({ live, onChange, storageKey }: { live: boolean; onChange: (live: boolean) => void; storageKey: string }) {
  return (
    <button
      type="button"
      aria-pressed={live ? "true" : "false"}
      title="Turn live refresh on or off"
      onClick={() => {
        try {
          window.localStorage.setItem(storageKey, live ? "0" : "1");
        } catch {
          // A browser without storage keeps the choice for this page only.
        }
        onChange(!live);
      }}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[12px] font-medium ring-1 ring-neutral-200 transition-colors dark:ring-white/[0.08] ${
        live ? "bg-white text-black shadow-sm dark:bg-white/[0.09] dark:text-fg" : "text-neutral-500 hover:text-black dark:text-fg-faint dark:hover:text-fg"
      }`}
    >
      {live ? (
        <span className="relative flex h-1.5 w-1.5 shrink-0" aria-hidden="true">
          <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-500 opacity-75 motion-safe:animate-ping" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-500" />
        </span>
      ) : (
        <svg className="h-3 w-3 shrink-0" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M8 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 8 5.5Z" />
        </svg>
      )}
      <span>{live ? "Live" : "Paused"}</span>
    </button>
  );
}

/** The live toggle's stored choice: "0" always applies on load, "1" too (restoreLive). */
export function storedLive(storageKey: string, fallback: boolean): boolean {
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (stored === "0") return false;
    if (stored === "1") return true;
  } catch {
    // No storage: the range's default.
  }
  return fallback;
}

/** Polls `fn` every `seconds` (none when null); the latest `fn` is used without restarting the timer. */
export function usePoll(seconds: number | null, fn: () => void) {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    if (seconds === null) return;
    const id = window.setInterval(() => latest.current(), seconds * 1000);
    return () => window.clearInterval(id);
  }, [seconds]);
}
