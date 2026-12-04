// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/fleet/metrics.blade.php (the header, the server
// and range filters, the live toggle, "No server metrics yet") (Apache-2.0), modified.
//
// /metrics (DP-310): resource usage across every server, reported by Sentinel. Kept simple and built on what exists:
// the team's servers (GET …/servers) and, for each, its Metrics endpoint (GET …/servers/{uuid}/metrics?interval=N,
// Sentinel's history over SSH, the same as /server/{uuid}/metrics). Each server with metrics on gets its CPU and memory
// charts and a link to its own Metrics page; a server with metrics off says so and links there to enable them.
// Not Coolify's: the fleet KPIs (averages, health states, the "needs attention" table) and the aggregated charts,
// which need a fleet endpoint Freeploy does not have; the time ranges are the server page's.
import { useCallback, useEffect, useState } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { getJson } from "../lib/api";
import { Empty, Listbox, SettingsSection } from "../components/Coolify";
import { ChartLegend, LiveToggle, MetricsChart, storedLive, usePoll, type ChartSeries } from "../components/MetricsChart";
import { CHART_COLORS, formatPercent, LIVE_HELP, liveFor, METRIC_INTERVALS, type Point } from "../lib/metrics";
import { fleetPollSeconds, fleetServerOptions, metricsServers, type FleetServer } from "../lib/fleet-metrics";

/** GET /servers/{uuid}/metrics: what this page reads of it. */
interface ServerMetrics {
  isMetricsEnabled: boolean;
  isSentinelEnabled: boolean;
  series: { cpu: Point[]; memory: Point[] } | null;
  error: string | null;
}

const LIVE_KEY = "metrics-live";

function ServerCard({ orgId, server, interval, live }: { orgId: string; server: FleetServer; interval: number; live: boolean }) {
  const [data, setData] = useState<ServerMetrics | null>(null);
  const path = `/v1/organizations/${orgId}/deploy/servers/${encodeURIComponent(server.uuid)}/metrics?interval=${interval}`;
  const load = useCallback(async () => {
    const r = await getJson<ServerMetrics>(path);
    setData(r.data ?? { isMetricsEnabled: false, isSentinelEnabled: false, series: null, error: "Failed to load metrics." });
  }, [path]);
  useEffect(() => {
    void load();
  }, [load]);
  usePoll(data?.isMetricsEnabled ? fleetPollSeconds(live) : null, () => void load());

  const link = (
    <a className="button" href={`/server/${server.uuid}/metrics`}>
      Open server metrics
    </a>
  );
  if (!data) {
    return (
      <SettingsSection id={`fleet-metrics-${server.uuid}`} title={server.name} helper="Loading metrics…">
        <div className="min-h-24" />
      </SettingsSection>
    );
  }
  if (!data.isMetricsEnabled) {
    return (
      <SettingsSection id={`fleet-metrics-${server.uuid}`} title={server.name} helper={data.isSentinelEnabled ? "Metrics are disabled on this server." : "Sentinel metrics are unavailable on this server."} actions={link}>
        <p className="text-[12px] text-neutral-500 dark:text-fg-dim">{data.isSentinelEnabled ? "Enable metrics on the server's Metrics page to collect CPU and memory history." : (data.error ?? "Build and Swarm servers report no metrics.")}</p>
      </SettingsSection>
    );
  }
  const cpu: ChartSeries[] = [{ name: "CPU", color: CHART_COLORS.cpu, data: data.series?.cpu ?? [] }];
  const memory: ChartSeries[] = [{ name: "Memory", color: CHART_COLORS.memory, data: data.series?.memory ?? [] }];
  return (
    <SettingsSection id={`fleet-metrics-${server.uuid}`} title={server.name} helper={data.error ?? "CPU and memory usage reported by Sentinel."} actions={link}>
      <div className="grid gap-4 lg:grid-cols-2">
        <div>
          <div className="mb-2 flex items-center justify-between gap-2 text-[12px] font-medium">
            <span>CPU usage</span>
            <ChartLegend series={cpu} formatter={formatPercent} />
          </div>
          <MetricsChart series={cpu} formatter={formatPercent} emptyText="No CPU metrics available" height={180} />
        </div>
        <div>
          <div className="mb-2 flex items-center justify-between gap-2 text-[12px] font-medium">
            <span>Memory usage</span>
            <ChartLegend series={memory} formatter={formatPercent} />
          </div>
          <MetricsChart series={memory} formatter={formatPercent} emptyText="No memory metrics available" height={180} />
        </div>
      </div>
    </SettingsSection>
  );
}

function FleetMetricsContent() {
  const { me } = useSignedIn();
  const orgId = me.team?.id ?? "";
  const [servers, setServers] = useState<FleetServer[] | null>(null);
  const [serverUuid, setServerUuid] = useState("");
  const [interval, setIntervalMinutes] = useState(60);
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, true));

  useEffect(() => {
    void (async () => {
      const r = await getJson<{ servers: FleetServer[] }>(`/v1/organizations/${orgId}/deploy/servers`);
      setServers(metricsServers(r.data?.servers ?? []));
    })();
  }, [orgId]);
  useEffect(() => {
    document.title = "Metrics | Freeploy";
  }, []);

  if (!servers) return null;
  const shown = serverUuid ? servers.filter((s) => s.uuid === serverUuid) : servers;
  return (
    <div className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <h1 className="min-w-0 text-[24px]! leading-7! font-semibold! tracking-tight!">Metrics</h1>
          <p className="mt-1 text-[13px] text-neutral-500 dark:text-fg-dim">Resource usage across every server, reported by Sentinel.</p>
        </div>
        {servers.length ? (
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-full sm:w-52">
              <Listbox id="serverUuid" options={fleetServerOptions(servers)} value={serverUuid} onChange={setServerUuid} />
            </div>
            <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
              <div className="w-full sm:w-44">
                <Listbox
                  id="range"
                  options={METRIC_INTERVALS.map((o) => ({ value: String(o.value), label: o.label }))}
                  value={String(interval)}
                  onChange={(v) => {
                    setIntervalMinutes(Number(v));
                    setLive(liveFor(Number(v)));
                  }}
                />
              </div>
              <LiveToggle live={live} onChange={setLive} storageKey={LIVE_KEY} />
            </div>
          </div>
        ) : null}
      </div>
      {servers.length ? (
        <>
          <p className="-mt-3 text-xs leading-5 text-neutral-500 dark:text-fg-dim">{LIVE_HELP}</p>
          {shown.map((server) => (
            <ServerCard key={`${server.uuid}-${interval}`} orgId={orgId} server={server} interval={interval} live={live} />
          ))}
        </>
      ) : (
        <Empty size="sm" title="No server metrics yet" description="Add a server and enable metrics on its Metrics page to see its resource usage here." iconName="graph">
          <a className="button" href="/servers">
            Servers
          </a>
        </Empty>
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
