// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/metrics.blade.php and
// app/Livewire/Project/Shared/Metrics.php (Apache-2.0), modified.
//
// …/application/{uuid}/metrics and …/database/{uuid}/metrics (project.{application,database}.metrics, DP-212): the
// Configuration frame with Metrics — a Compose application's "Metrics unavailable", "Metrics are not enabled" (with
// a link to the server's metrics), "Container is not running", or the live toggle, the time range and the container's
// CPU and memory charts, from GET …/metrics?interval=N (Sentinel's container history over SSH), refreshed every 5
// seconds up to an hour, every minute beyond while live. Not Coolify's: an error from Sentinel is toasted once until it
// changes, not at every refresh.
import { useCallback, useEffect, useRef, useState } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson } from "../lib/api";
import { notify } from "../lib/toast";
import { Empty, Listbox, SettingsSection, StatusBadge } from "../components/Coolify";
import { ChartLegend, LiveToggle, MetricsChart, storedLive, usePoll, type ChartSeries } from "../components/MetricsChart";
import { CHART_COLORS, formatMemory, formatPercent, LIVE_HELP, liveFor, METRIC_INTERVALS, pollSeconds, type Point } from "../lib/metrics";
import { environmentPath, environmentUuidFromPath, limit, projectUuidFromPath } from "./ProjectChrome";
import { resourceApi, resourceFrame, resourceUuidFromPath, type ResourceSectionData } from "./ApplicationSection";
import { ResourceWorkspace } from "./ResourceWorkspace";

export type MetricsKind = "application" | "database";

interface MetricsPage {
  metrics: {
    state: "compose" | "disabled" | "not_running" | "ready";
    serverUuid: string | null;
    isMetricsEnabled: boolean;
    interval: number;
    series: { cpu: Point[]; memory: Point[] } | null;
    error: string | null;
  };
}

type Data = ResourceSectionData & MetricsPage;

const LIVE_KEY = "resource-metrics-live";
const HELPER = "Inspect CPU and memory usage for this application.";

function ResourceMetricsContent({ kind }: { kind: MetricsKind }) {
  const { me } = useSignedIn();
  const projectUuid = projectUuidFromPath();
  const environmentUuid = environmentUuidFromPath();
  const uuid = resourceUuidFromPath(kind);
  const base = `${resourceApi(kind, me.team?.id, uuid)}/metrics`;
  const [data, setData] = useState<Data | null>(null);
  const [interval, setIntervalMinutes] = useState(5);
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, true));
  const lastError = useRef<string | null>(null);

  const load = useCallback(
    async (minutes: number) => {
      const r = await getJson<Data>(`${base}?interval=${minutes}`);
      if (!r.data) {
        if (r.status === 404) redirect(environmentPath(projectUuid, environmentUuid));
        return;
      }
      const frame = resourceFrame(r.data);
      if (frame.project.uuid !== projectUuid || frame.environment.uuid !== environmentUuid) return redirect("/projects");
      setData(r.data);
      const error = r.data.metrics.error;
      if (error && error !== lastError.current) notify.error(error);
      lastError.current = error;
    },
    [base, projectUuid, environmentUuid],
  );
  useEffect(() => {
    void load(5);
  }, [load]);
  useEffect(() => {
    if (data) document.title = `${limit(resourceFrame(data).name, 10)} > Metrics | Freeploy`;
  }, [data]);
  usePoll(data?.metrics.state === "ready" ? pollSeconds(interval, live) : null, () => void load(interval));

  if (!data) return null;
  const m = data.metrics;

  let content;
  if (m.state === "compose") {
    content = (
      <SettingsSection id="metrics-overview-section" title="Metrics" helper={HELPER}>
        <Empty size="sm" title="Metrics unavailable" description="Container metrics are not currently available for Docker Compose applications." iconName="dashboard" />
      </SettingsSection>
    );
  } else if (m.state === "disabled") {
    content = (
      <SettingsSection
        id="metrics-overview-section"
        title="Metrics"
        helper={HELPER}
        actions={
          m.serverUuid ? (
            <a className="button" href={`/server/${m.serverUuid}/metrics`}>
              Server metrics
            </a>
          ) : null
        }
      >
        <Empty size="sm" title="Metrics are not enabled" description="Enable metrics for this server before collecting application usage data." iconName="dashboard" />
      </SettingsSection>
    );
  } else if (m.state === "not_running") {
    content = (
      <SettingsSection id="metrics-overview-section" title="Metrics" helper={HELPER} actions={<StatusBadge label="Not running" type="neutral" />}>
        <Empty size="sm" title="Container is not running" description="Start the application to begin collecting CPU and memory metrics." iconName="dashboard" />
      </SettingsSection>
    );
  } else {
    const cpu: ChartSeries[] = [{ name: "CPU", color: CHART_COLORS.cpu, data: m.series?.cpu ?? [] }];
    const memory: ChartSeries[] = [{ name: "Memory", color: CHART_COLORS.memory, data: m.series?.memory ?? [] }];
    content = (
      <>
        <SettingsSection id="metrics-overview-section" title="Metrics" helper="Inspect recent CPU and memory usage reported by Sentinel." actions={<LiveToggle live={live} onChange={setLive} storageKey={LIVE_KEY} />}>
          <div className="max-w-xs">
            <Listbox
              id="interval"
              label="Time range"
              options={METRIC_INTERVALS.map((o) => ({ value: String(o.value), label: o.label }))}
              value={String(interval)}
              onChange={(value) => {
                const minutes = Number(value);
                setIntervalMinutes(minutes);
                setLive(liveFor(minutes));
                void load(minutes);
              }}
            />
          </div>
          <p className="mt-3 text-xs leading-5 text-neutral-500 dark:text-fg-dim">{LIVE_HELP}</p>
        </SettingsSection>
        <SettingsSection
          id="cpu-metrics-section"
          title="CPU usage"
          helper="CPU usage of the container, as in docker stats. 100% means one CPU core is fully busy, so a container that uses more than one core can go above 100%. The maximum is the number of cores × 100%."
          actions={<ChartLegend series={cpu} formatter={formatPercent} />}
        >
          <MetricsChart series={cpu} formatter={formatPercent} emptyText={m.series ? "No CPU metrics available" : "Loading CPU metrics…"} />
        </SettingsSection>
        <SettingsSection id="memory-metrics-section" title="Memory usage" helper="Memory consumed by the application container, measured in megabytes." actions={<ChartLegend series={memory} formatter={formatMemory} />}>
          <MetricsChart series={memory} formatter={formatMemory} emptyText={m.series ? "No memory metrics available" : "Loading memory metrics…"} />
        </SettingsSection>
      </>
    );
  }

  return (
    <ResourceWorkspace data={data} orgId={me.team?.id} active="Metrics">
      <div className="flex min-w-0 flex-col gap-6">{content}</div>
    </ResourceWorkspace>
  );
}

export function ResourceMetricsPage({ kind }: { kind: MetricsKind }) {
  return (
    <Layout title="Projects" href="/projects" navHref="/projects" documentTitle="Metrics">
      <ResourceMetricsContent kind={kind} />
    </Layout>
  );
}
