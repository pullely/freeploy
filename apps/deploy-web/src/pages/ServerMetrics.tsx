// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/server/charts.blade.php and
// app/Livewire/Server/Charts.php (Apache-2.0), modified.
//
// /server/{uuid}/metrics (server.metrics, DP-212): with metrics on, the Sentinel settings (collection rate, history
// retention, push interval: saved, Sentinel restarted), Disable metrics, the live toggle, the time range, and the
// charts — CPU across the width, then memory, network, load and disk in a 2×2 grid — loaded from GET …/metrics?interval=N
// (Sentinel's history over SSH) and refreshed every 5 seconds up to an hour, every minute beyond while live. Metrics off:
// Enable metrics; a build or Swarm server: "Metrics unavailable". Not Coolify's: an error from Sentinel is toasted once
// until it changes, not at every refresh.
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson, postJson, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { Button, Empty, FormInput, Listbox, SettingsSection, UnsavedBar } from "../components/Coolify";
import { ChartLegend, LiveToggle, MetricsChart, storedLive, usePoll, type ChartSeries } from "../components/MetricsChart";
import { CHART_COLORS, formatNumber, formatPercent, formatRate, LIVE_HELP, liveFor, METRIC_INTERVALS, pollSeconds, type Point } from "../lib/metrics";
import { limit, serverUuidFromPath, ServerWorkspace, type ServerInfo } from "./ServerChrome";

interface MetricsSettings {
  sentinelMetricsRefreshRateSeconds: number;
  sentinelMetricsHistoryDays: number;
  sentinelPushIntervalSeconds: number;
}

/** GET /servers/{uuid}/metrics: Charts::mount() and loadData(). */
interface MetricsPage {
  server: ServerInfo;
  isMetricsEnabled: boolean;
  isSentinelEnabled: boolean;
  settings: MetricsSettings;
  interval: number;
  series: { cpu: Point[]; memory: Point[]; disk: Point[] | null; load: Point[] | null; network: { rx: Point[]; tx: Point[] } | null } | null;
  error: string | null;
  canUpdate: boolean;
}

const LIVE_KEY = "server-metrics-live";

function ServerMetricsContent() {
  const { me } = useSignedIn();
  const uuid = serverUuidFromPath();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/servers/${encodeURIComponent(uuid)}/metrics`;
  const [data, setData] = useState<MetricsPage | null>(null);
  const [interval, setIntervalMinutes] = useState(5);
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, true));
  const [form, setForm] = useState({ rate: "", history: "", push: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const lastError = useRef<string | null>(null);

  const load = useCallback(
    async (minutes: number, initial = false) => {
      const r = await getJson<MetricsPage>(`${base}?interval=${minutes}`);
      if (!r.data) {
        if (r.status === 404) redirect("/servers");
        return;
      }
      const page = r.data;
      setData(page);
      if (initial) setForm({ rate: String(page.settings.sentinelMetricsRefreshRateSeconds), history: String(page.settings.sentinelMetricsHistoryDays), push: String(page.settings.sentinelPushIntervalSeconds) });
      // handleError(): Sentinel's error as a toast.
      if (page.error && page.error !== lastError.current) notify.error(page.error);
      lastError.current = page.error;
    },
    [base],
  );
  useEffect(() => {
    void load(5, true);
  }, [load]);
  useEffect(() => {
    if (data) document.title = `${limit(data.server.name, 10)} > Metrics | Freeploy`;
  }, [data]);
  usePoll(data?.isMetricsEnabled ? pollSeconds(interval, live) : null, () => void load(interval));

  if (!data) return null;
  const { server, canUpdate } = data;
  const s = data.settings;
  const dirty = form.rate !== String(s.sentinelMetricsRefreshRateSeconds) || form.history !== String(s.sentinelMetricsHistoryDays) || form.push !== String(s.sentinelPushIntervalSeconds);

  /** Charts::saveMetricsSettings(): Coolify's message; a refused field under it. */
  async function save() {
    setSaving(true);
    const r = await postJson<{ settings: MetricsSettings; message: string | null; unavailable: string | null }>(
      base,
      { sentinelMetricsRefreshRateSeconds: form.rate, sentinelMetricsHistoryDays: form.history, sentinelPushIntervalSeconds: form.push },
      "PATCH",
    );
    setSaving(false);
    if (!r.ok) {
      const inline: Record<string, string> = {};
      for (const [f, m] of Object.entries(r.error.fields ?? {})) if (m[0]) inline[f] = m[0];
      setErrors(inline);
      if (!Object.keys(inline).length) notify.error(summarize(r.error.messages));
      return;
    }
    setErrors({});
    setData((d) => (d ? { ...d, settings: r.data.settings } : d));
    if (r.data.message) notify.success(r.data.message);
    if (r.data.unavailable) notify.error(r.data.unavailable);
  }

  /** Charts::toggleMetrics(): Sentinel started or restarted; the page reloaded with the new state. */
  async function toggle() {
    const r = await postJson<{ message: string | null; unavailable: string | null }>(`${base}/toggle`, {}, "POST");
    if (!r.ok) return notify.error(summarize(r.error.messages));
    if (r.data.message) notify.success(r.data.message);
    if (r.data.unavailable) notify.error(r.data.unavailable);
    await load(interval, true);
  }

  /** setInterval() / updatedInterval(): the range's live default, then a load. */
  function chooseInterval(value: string) {
    const minutes = Number(value);
    setIntervalMinutes(minutes);
    setLive(liveFor(minutes));
    void load(minutes);
  }

  let content;
  if (data.isMetricsEnabled) {
    const series = data.series;
    const cpu: ChartSeries[] = [{ name: "CPU", color: CHART_COLORS.cpu, data: series?.cpu ?? [] }];
    const memory: ChartSeries[] = [{ name: "Memory", color: CHART_COLORS.memory, data: series?.memory ?? [] }];
    const network: ChartSeries[] = [
      { name: "RX", color: CHART_COLORS.rx, data: series?.network?.rx ?? [] },
      { name: "TX", color: CHART_COLORS.tx, data: series?.network?.tx ?? [] },
    ];
    const loadAverage: ChartSeries[] = [{ name: "Load", color: CHART_COLORS.load, data: series?.load ?? [] }];
    const disk: ChartSeries[] = [{ name: "Disk", color: CHART_COLORS.disk, data: series?.disk ?? [] }];
    const none = (what: string) => (series ? `No ${what} metrics available` : `Loading ${what} metrics…`);
    content = (
      <>
        <form
          className="contents"
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            void save();
          }}
        >
          <UnsavedBar dirty={dirty} saving={saving} onSave={() => void save()} />
          <SettingsSection
            id="server-metrics-overview-section"
            title="Metrics"
            helper="Inspect recent CPU and memory usage reported by Sentinel."
            actions={
              <div className="flex items-center gap-2">
                <LiveToggle live={live} onChange={setLive} storageKey={LIVE_KEY} />
                <Button disabled={!canUpdate} onClick={() => void toggle()}>
                  Disable metrics
                </Button>
              </div>
            }
          >
            <div className="grid gap-4 lg:grid-cols-3">
              <FormInput id="sentinelMetricsRefreshRateSeconds" type="number" min={1} label="Collection rate" required helper="Seconds between metric samples." disabled={!canUpdate} value={form.rate} onChange={(v) => setForm({ ...form, rate: v })} error={errors.sentinelMetricsRefreshRateSeconds} />
              <FormInput id="sentinelMetricsHistoryDays" type="number" min={1} label="History retention" required helper="Days of CPU and memory history to retain." disabled={!canUpdate} value={form.history} onChange={(v) => setForm({ ...form, history: v })} error={errors.sentinelMetricsHistoryDays} />
              <FormInput id="sentinelPushIntervalSeconds" type="number" min={10} label="Push interval" required helper="Seconds between health reports sent to Freeploy." disabled={!canUpdate} value={form.push} onChange={(v) => setForm({ ...form, push: v })} error={errors.sentinelPushIntervalSeconds} />
            </div>
            <div className="mt-4 max-w-xs">
              <Listbox id="interval" label="Time range" options={METRIC_INTERVALS.map((o) => ({ value: String(o.value), label: o.label }))} value={String(interval)} onChange={chooseInterval} />
            </div>
            <p className="mt-3 text-xs leading-5 text-neutral-500 dark:text-fg-dim">{LIVE_HELP}</p>
          </SettingsSection>
        </form>
        {/* CPU is the primary signal, so it spans full width; the other four charts fall into a 2x2 below. */}
        <div className="grid gap-6 lg:grid-cols-2">
          <SettingsSection
            id="server-cpu-metrics-section"
            title="CPU usage"
            className="lg:col-span-2"
            helper="Average usage of all CPU cores on this server. 100% means that all cores are fully busy. For example, on a server with 8 cores, one fully busy core shows as 12.5%."
            actions={<ChartLegend series={cpu} formatter={formatPercent} />}
          >
            <MetricsChart series={cpu} formatter={formatPercent} emptyText={series ? "No CPU metrics available" : "Loading CPU metrics…"} />
          </SettingsSection>
          <SettingsSection id="server-memory-metrics-section" title="Memory usage" helper="Percentage of physical memory currently used by this server." actions={<ChartLegend series={memory} formatter={formatPercent} />}>
            <MetricsChart series={memory} formatter={formatPercent} emptyText={none("memory")} />
          </SettingsSection>
          <SettingsSection id="server-network-metrics-section" title="Network throughput" helper="Receive and transmit rate across the server's network interfaces." actions={<ChartLegend series={network} formatter={formatRate} />}>
            <MetricsChart series={network} formatter={formatRate} emptyText={none("network")} />
          </SettingsSection>
          <SettingsSection id="server-load-metrics-section" title="Load average" helper="One minute load average reported by the server." actions={<ChartLegend series={loadAverage} formatter={formatNumber} />}>
            <MetricsChart series={loadAverage} formatter={formatNumber} emptyText={none("load")} />
          </SettingsSection>
          <SettingsSection id="server-disk-metrics-section" title="Disk usage" helper="Percentage of the root filesystem used by this server." actions={<ChartLegend series={disk} formatter={formatPercent} />}>
            <MetricsChart series={disk} formatter={formatPercent} emptyText={none("disk")} />
          </SettingsSection>
        </div>
      </>
    );
  } else if (data.isSentinelEnabled) {
    content = (
      <SettingsSection id="server-metrics-overview-section" title="Metrics" helper="Inspect recent CPU and memory usage reported by Sentinel.">
        <Empty size="sm" title="Metrics are disabled" description="Enable metrics to begin collecting CPU and memory history for this server." iconName="dashboard">
          <Button highlighted disabled={!canUpdate} onClick={() => void toggle()}>
            Enable metrics
          </Button>
        </Empty>
      </SettingsSection>
    );
  } else {
    content = (
      <SettingsSection id="server-metrics-overview-section" title="Metrics" helper="Inspect recent CPU and memory usage reported by Sentinel.">
        <Empty size="sm" title="Metrics unavailable" description="Sentinel metrics are unavailable on build and Swarm servers." iconName="dashboard">
          <a className="button" href={`/server/${server.uuid}/sentinel`}>
            View Sentinel
          </a>
        </Empty>
      </SettingsSection>
    );
  }

  return (
    <ServerWorkspace server={server} orgId={me.team?.id} active="metrics" canUpdate={canUpdate}>
      <div className="application-settings-form flex w-full flex-col gap-6">{content}</div>
    </ServerWorkspace>
  );
}

export function ServerMetricsPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Metrics">
      <ServerMetricsContent />
    </Layout>
  );
}
