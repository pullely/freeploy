// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/fleet/metrics.blade.php (the header, the server
// and range filters, the live toggle, the Overview tiles with the servers' health bar, the five trend charts, the
// Servers table, "No server metrics yet") (Apache-2.0), modified.
//
// /metrics (DP-310, DP-330): resource usage across every server, reported by Sentinel. DP-330: one fleet endpoint
// (GET …/servers/fleet-metrics?range=24h|7d|30d&server=uuid) reads every metrics-enabled server's Sentinel over SSH and
// answers Coolify's fleet KPIs (FleetMetricsAggregator::fleetKpis()), the per-server rows and the combined charts
// (buildChartPayload(): CPU, disk and load averaged across servers, memory and network summed per bucket).
// Not ported: the KPI tiles' sparklines, the Hottest containers table (its names need Sentinel's container ids
// resolved to the org's resources) and the empty state's Enable metrics button (enabled per server instead).
import { useCallback, useEffect, useState } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { getJson } from "../lib/api";
import { Empty, Listbox, SettingsSection } from "../components/Coolify";
import { ChartLegend, LiveToggle, MetricsChart, storedLive, usePoll, type ChartSeries } from "../components/MetricsChart";
import { CHART_COLORS, formatBytes, formatNumber, formatPercent, formatRate, type Point } from "../lib/metrics";
import { compactNumber, FLEET_RANGE_OPTIONS, fleetHealth, fleetPollSeconds, fleetServerOptions, pressureLevel, rowMemoryPercent, sortFleetRows, type FleetMetrics, type FleetServerRow } from "../lib/fleet-metrics";

const LIVE_KEY = "metrics-live";

const LEVEL_TEXT = { ok: "text-black dark:text-fg", warning: "text-orange-500 dark:text-warning", error: "text-red-500 dark:text-red-400" } as const;
const LEVEL_BAR = { ok: "bg-neutral-400 dark:bg-white/30", warning: "bg-orange-500 dark:bg-warning", error: "bg-red-500 dark:bg-red-400" } as const;

function Tile({ label, value, children, title }: { label: string; value: React.ReactNode; children?: React.ReactNode; title?: string | undefined }) {
  return (
    <div className="flex flex-col bg-[var(--coollabs-base)] px-4 py-3">
      <span className="flex items-center text-[11px] font-medium tracking-wide text-neutral-500 uppercase dark:text-fg-dim">
        {label}
        {title ? (
          <span className="ml-1.5 cursor-help text-neutral-400 dark:text-fg-faint" title={title}>
            ~
          </span>
        ) : null}
      </span>
      <span className="mt-1 text-xl font-semibold tabular-nums text-black dark:text-fg">{value}</span>
      {children ? <div className="mt-auto pt-3">{children}</div> : null}
    </div>
  );
}

/** fleet/_usage-cell.blade.php: the percent with its pressure color and a small bar. */
function UsageCell({ percent, kind }: { percent: number | null; kind: "cpu" | "memory" | "disk" }) {
  if (percent === null) return <span className="text-[13px] text-neutral-400 dark:text-fg-faint">-</span>;
  const level = pressureLevel(percent, kind);
  return (
    <div className="flex items-center gap-2">
      <div className="hidden h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-neutral-100 sm:block dark:bg-white/[0.06]">
        <div className={`h-full rounded-full ${LEVEL_BAR[level]}`} style={{ width: `${Math.min(100, percent)}%` }} />
      </div>
      <span className={`text-[13px] tabular-nums ${LEVEL_TEXT[level]}`}>{Math.round(percent)}%</span>
    </div>
  );
}

function Chart({ title, helper, series, formatter, wide }: { title: string; helper?: string; series: ChartSeries[]; formatter: (v: number) => string; wide?: boolean }) {
  return (
    <SettingsSection title={title} {...(helper ? { helper } : {})} {...(wide ? { className: "lg:col-span-2" } : {})} actions={<ChartLegend series={series} formatter={formatter} />}>
      <MetricsChart series={series} formatter={formatter} emptyText="No data for this range" height={240} />
    </SettingsSection>
  );
}

function ServerRow({ row }: { row: FleetServerRow }) {
  return (
    <div className="data-table-row grid grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))_minmax(0,0.7fr)] items-center gap-3 border-t border-neutral-200 px-4 py-2 dark:border-white/[0.07]">
      <div className="flex min-w-0 items-center gap-2">
        <a href={`/server/${row.uuid}/metrics`} className="min-w-0 truncate text-[13px] font-medium text-black hover:underline dark:text-fg">
          {row.name}
        </a>
        {!row.online ? (
          <span className="table-badge table-badge-warning shrink-0">Offline</span>
        ) : !row.reporting ? (
          <span className="table-badge shrink-0" title="Freeploy can reach this server, but Sentinel did not return current metrics.">
            No metrics
          </span>
        ) : null}
      </div>
      <UsageCell percent={row.cpu} kind="cpu" />
      <UsageCell percent={rowMemoryPercent(row)} kind="memory" />
      <UsageCell percent={row.diskPercent} kind="disk" />
      <div className="text-[13px] tabular-nums text-neutral-600 dark:text-fg-dim">{row.load1 === null ? "-" : row.load1.toFixed(2)}</div>
      <div className="text-[13px] tabular-nums text-neutral-600 dark:text-fg-dim">{row.netRx === null ? "-" : formatRate(row.netRx + (row.netTx ?? 0))}</div>
      <div className="text-right text-[13px] tabular-nums text-neutral-600 dark:text-fg-dim">{row.containers ?? "-"}</div>
    </div>
  );
}

function FleetMetricsContent() {
  const { me } = useSignedIn();
  const orgId = me.team?.id ?? "";
  const [data, setData] = useState<FleetMetrics | null>(null);
  const [failed, setFailed] = useState(false);
  const [serverUuid, setServerUuid] = useState("");
  const [range, setRange] = useState("24h");
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, true));
  const path = `/v1/organizations/${orgId}/deploy/servers/fleet-metrics?range=${encodeURIComponent(range)}${serverUuid ? `&server=${encodeURIComponent(serverUuid)}` : ""}`;
  const load = useCallback(async () => {
    const r = await getJson<FleetMetrics>(path);
    if (r.data) setData(r.data);
    else setFailed(true);
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  usePoll(data?.servers.length ? fleetPollSeconds(live) : null, () => void load());
  useEffect(() => {
    document.title = "Metrics | Freeploy";
  }, []);

  if (!data) return failed ? <p className="text-[13px] text-red-500">Failed to load metrics.</p> : null;
  const scoped = data.serverUuid !== "";
  const k = data.kpis;
  const health = fleetHealth(k);
  const c = data.charts;
  const series = (name: string, color: string, points: Point[]): ChartSeries => ({ name, color, data: points });
  return (
    <div className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <h1 className="min-w-0 text-[24px]! leading-7! font-semibold! tracking-tight!">Metrics</h1>
          <p className="mt-1 text-[13px] text-neutral-500 dark:text-fg-dim">Resource usage across every server, reported by Sentinel.</p>
        </div>
        {data.servers.length ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-full sm:w-52">
              <Listbox id="serverUuid" options={fleetServerOptions(data.servers)} value={data.serverUuid} onChange={setServerUuid} />
            </div>
            <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
              <div className="w-full sm:w-44">
                <Listbox
                  id="range"
                  options={FLEET_RANGE_OPTIONS}
                  value={data.range}
                  onChange={(v) => {
                    setRange(v);
                    // setRange(): every refresh reads the whole range from each server over SSH, so a new range starts paused.
                    setLive(false);
                  }}
                />
              </div>
              <LiveToggle live={live} onChange={setLive} storageKey={LIVE_KEY} />
            </div>
          </div>
        ) : null}
      </div>
      {!data.servers.length ? (
        <Empty size="sm" title="No server metrics yet" description="Enable metrics on a server to see fleet resource usage here." iconName="graph">
          <a className="button" href="/servers">
            View servers
          </a>
        </Empty>
      ) : (
        <>
          <SettingsSection id="metrics-overview-section" title="Overview" helper={scoped ? "Current resource usage for the selected server." : "Current resource usage across the selected servers."}>
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg bg-neutral-200 sm:grid-cols-3 lg:grid-cols-6 dark:bg-white/[0.07]">
              <Tile
                label="Servers online"
                value={
                  <>
                    {k.serversOnline}
                    <span className="text-neutral-400 dark:text-fg-faint">/{k.serversTotal}</span>
                  </>
                }
              >
                <div className="flex h-9 flex-col justify-center gap-1.5">
                  <div className="flex h-2 overflow-hidden rounded-full bg-neutral-200 dark:bg-white/[0.08]">
                    {health.healthy > 0 ? <div className="bg-emerald-500" style={{ width: `${(health.healthy / health.total) * 100}%` }} /> : null}
                    {health.attention > 0 ? <div className="bg-orange-400 dark:bg-warning" style={{ width: `${(health.attention / health.total) * 100}%` }} /> : null}
                    {health.noMetrics > 0 ? <div className="bg-neutral-400 dark:bg-white/30" style={{ width: `${(health.noMetrics / health.total) * 100}%` }} /> : null}
                    {health.offline > 0 ? <div className="bg-red-500 dark:bg-red-400" style={{ width: `${(health.offline / health.total) * 100}%` }} /> : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 text-[10px] text-neutral-500 dark:text-fg-dim">
                    <span>{health.healthy} healthy</span>
                    {health.attention > 0 ? <span className="text-orange-500 dark:text-warning">{health.attention} attention</span> : null}
                    {health.noMetrics > 0 ? <span title="Freeploy can reach these servers, but Sentinel did not return current metrics.">{health.noMetrics} no metrics</span> : null}
                    {health.offline > 0 ? <span className="text-red-500 dark:text-red-400">{health.offline} offline</span> : null}
                  </div>
                </div>
              </Tile>
              <Tile label={scoped ? "CPU" : "Fleet CPU"} value={`${Math.round(k.cpuAvg)}%`} title={k.cpuApproximate ? "Averaged across servers; not core-weighted" : undefined} />
              <Tile label={scoped ? "Memory" : "Fleet memory"} value={`${Math.round(k.memPercent)}%`} />
              <Tile label={scoped ? "Disk" : "Fleet disk"} value={`${Math.round(k.diskPercent)}%`} />
              <Tile label={scoped ? "Network" : "Fleet network"} value={formatRate(k.netRx + k.netTx)} />
              <Tile label="Containers" value={compactNumber(k.containers)} />
            </div>
          </SettingsSection>

          <div className="grid gap-6 lg:grid-cols-2">
            <Chart
              wide
              title="CPU"
              helper={
                scoped
                  ? "Average usage of all CPU cores on this server. 100% means that all cores are fully busy."
                  : "Average CPU usage of the servers. The value of each server is the average of all its CPU cores, so 100% means that all cores are fully busy. Servers are not weighted by their number of cores."
              }
              series={[series("CPU %", CHART_COLORS.cpu, c.cpu)]}
              formatter={formatPercent}
            />
            <Chart title="Memory used" series={[series("Memory", CHART_COLORS.memory, c.memory)]} formatter={formatBytes} />
            <Chart title="Network throughput" series={[series("RX", CHART_COLORS.rx, c.networkRx), series("TX", CHART_COLORS.tx, c.networkTx)]} formatter={formatRate} />
            <Chart title="Load average" series={[series("Load", CHART_COLORS.load, c.load)]} formatter={formatNumber} />
            <Chart title="Disk usage" series={[series("Disk %", CHART_COLORS.disk, c.disk)]} formatter={formatPercent} />
          </div>

          <SettingsSection id="metrics-servers-section" title="Servers" helper="Per-server resource pressure." flush>
            <div className="data-table overflow-x-auto">
              <div className="data-table-header grid grid-cols-[minmax(0,2fr)_repeat(5,minmax(0,1fr))_minmax(0,0.7fr)] gap-3 px-4 py-2 text-[11px] font-medium text-neutral-500 uppercase dark:text-fg-dim">
                <span>Server</span>
                <span>CPU</span>
                <span>Memory</span>
                <span>Disk</span>
                <span>Load</span>
                <span>Network</span>
                <span className="text-right">Containers</span>
              </div>
              {sortFleetRows(data.serverRows).map((row) => (
                <ServerRow key={row.uuid} row={row} />
              ))}
            </div>
          </SettingsSection>
        </>
      )}
    </div>
  );
}

export function FleetMetricsPage() {
  return (
    <Layout title="Metrics" href="/metrics" navHref="/metrics" documentTitle="Metrics">
      <FleetMetricsContent />
    </Layout>
  );
}
