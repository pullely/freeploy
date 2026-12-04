// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/analytics.blade.php,
// resources/views/livewire/server/analytics/show.blade.php, resources/views/livewire/server/traffic-analytics-settings.blade.php,
// resources/views/livewire/project/application/analytics.blade.php and resources/views/livewire/traffic/*.blade.php
// (Apache-2.0), modified.
//
// DP-334: the Analytics pages over deploy-core's traffic endpoints (DP-323) — /analytics (the team's: server and
// application filters, the nudge for servers that could collect traffic), /server/{uuid}/analytics (the server's
// TrafficAnalyticsSettings for writers, then its traffic), and an application's and a service's …/analytics. Each shows
// the overview tiles with their sparklines, the requests over time by status class, the status codes, the top hosts and
// applications (the team's and server's views without an application filter), the top paths, the locations, the
// devices and the breakdowns; the range (24h / 7d / 30d) and a live refresh every 60 seconds. Not Coolify's: the charts
// are the Metrics pages' inline SVG (no ApexCharts), the globe is a list of countries and cities, and the tables are
// not sortable or paged.
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson, postJson, summarize } from "../lib/api";
import { notify } from "../lib/toast";
import { Button, Callout, Empty, FormInput, Listbox, ModalConfirmation, SettingsSection, UnsavedBar } from "../components/Coolify";
import { ChartLegend, LiveToggle, MetricsChart, storedLive, usePoll } from "../components/MetricsChart";
import { formatBytes } from "../lib/metrics";
import {
  appAnalyticsHref,
  breakdownLabel,
  cityRows,
  compactNumber,
  deviceRows,
  errorRate,
  formatLatency,
  hasRequestSeries,
  ipBreakdown,
  isContainerToolingUserAgent,
  sparklines,
  statusSeries,
  TRAFFIC_POLL_SECONDS,
  TRAFFIC_RANGES,
  trafficQuery,
  type TrafficBreakdownRow,
  type TrafficData,
  type TrafficRange,
  type TrafficSettings,
  type TrafficView,
} from "../lib/traffic";
import { limit, serverUuidFromPath, ServerWorkspace, type ServerInfo } from "./ServerChrome";
import { environmentPath, environmentUuidFromPath, projectUuidFromPath } from "./ProjectChrome";
import { resourceApi, resourceFrame, resourceUuidFromPath, type ResourceSectionData } from "./ApplicationSection";
import { ResourceWorkspace } from "./ResourceWorkspace";

const LIVE_KEY = "traffic-live";
const muted = "text-neutral-500 dark:text-fg-dim";

function ApproxBadge({ tooltip }: { tooltip: string }) {
  return (
    <span title={tooltip} className="ml-1.5 inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-medium tracking-wide text-amber-700 uppercase dark:bg-amber-500/10 dark:text-amber-400">
      ~ approximate
    </span>
  );
}

/** _sparkline: one line under a KPI tile. */
function Sparkline({ points, color }: { points: Array<[number, number]>; color: string }) {
  if (points.length < 2) return <div className="mt-2 h-8" />;
  const max = Math.max(...points.map((p) => p[1]), 1);
  const d = points.map(([, v], i) => `${i === 0 ? "M" : "L"}${((i / (points.length - 1)) * 100).toFixed(2)},${(30 - (v / max) * 28).toFixed(2)}`).join(" ");
  return (
    <svg className="mt-2 h-8 w-full" viewBox="0 0 100 32" preserveAspectRatio="none" aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Tile({ label, value, title, badge, spark, color }: { label: string; value: string; title?: string; badge?: ReactNode; spark: Array<[number, number]>; color: string }) {
  return (
    <div className="flex min-w-0 flex-col rounded-lg p-3 ring-1 ring-neutral-200 dark:ring-white/[0.06]">
      <span className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>
        {label}
        {badge}
      </span>
      <span className="mt-1 text-xl font-semibold text-black tabular-nums dark:text-fg" title={title}>
        {value}
      </span>
      <Sparkline points={spark} color={color} />
    </div>
  );
}

/** A ranked list: the label, a bar relative to the busiest row, the requests. */
function BarList({ rows, empty }: { rows: Array<{ key: string; label: ReactNode; title?: string; requests: number; extra?: ReactNode }>; empty: { title: string; description: string } }) {
  if (!rows.length) return <Empty size="sm" title={empty.title} description={empty.description} iconName="dashboard" />;
  const max = Math.max(...rows.map((r) => r.requests), 1);
  return (
    <ul className="flex flex-col gap-1">
      {rows.map((r) => (
        <li key={r.key} className="relative flex items-center gap-3 overflow-hidden rounded-md px-2 py-1 text-[12px]">
          <span className="absolute inset-y-0 left-0 rounded-md bg-neutral-100 dark:bg-white/[0.04]" style={{ width: `${(r.requests / max) * 100}%` }} title="Request volume relative to the busiest row in this list" aria-hidden="true" />
          <span className="relative min-w-0 flex-1 truncate" title={r.title}>
            {r.label}
          </span>
          {r.extra}
          <span className="relative shrink-0 tabular-nums" title={`${r.requests.toLocaleString()} requests`}>
            {compactNumber(r.requests)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Breakdown({ id, title, helper, dimension, rows, filter }: { id: string; title: string; helper: string; dimension: string; rows: TrafficBreakdownRow[] | undefined; filter?: (row: TrafficBreakdownRow) => boolean }) {
  const shown = (rows ?? []).filter(filter ?? (() => true));
  return (
    <SettingsSection id={id} title={title} helper={helper}>
      <BarList rows={shown.map((r) => ({ key: r.value, label: breakdownLabel(dimension, r.value), title: r.value, requests: r.requests }))} empty={{ title: "No data", description: "No requests were recorded for the selected range." }} />
    </SettingsSection>
  );
}

/** _user-agents: the raw User-Agents, container tooling behind a toggle. */
function UserAgents({ rows }: { rows: TrafficBreakdownRow[] | undefined }) {
  const [tooling, setTooling] = useState(false);
  const hidden = (rows ?? []).filter((r) => isContainerToolingUserAgent(r.value)).length;
  return (
    <div className="flex flex-col gap-2">
      <Breakdown id="analytics-useragent-section" title="Top user agents" helper="Most frequent raw User-Agent strings for the selected range." dimension="useragent" rows={rows} filter={(r) => tooling || !isContainerToolingUserAgent(r.value)} />
      {hidden ? (
        <button type="button" className={`self-start text-[12px] underline underline-offset-4 ${muted}`} onClick={() => setTooling(!tooling)}>
          {tooling ? "Hide container tooling" : `Show container tooling (${hidden})`}
        </button>
      ) : null}
    </div>
  );
}

/** The data part of analytics.blade.php and project/application/analytics.blade.php. */
function TrafficDataView({ data, leaderboard }: { data: TrafficData; leaderboard: boolean }) {
  const o = data.overview!;
  const spark = sparklines(data.series);
  const status = statusSeries(data.series);
  const statusTotal = o.s2xx + o.s3xx + o.s4xx + o.s5xx;
  const ip = ipBreakdown(data.ipMode);
  const cities = cityRows(data.breakdowns.city ?? []);
  return (
    <>
      <SettingsSection id="analytics-overview-section" title="Overview" helper="Aggregate request volume for the selected filters and range.">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Tile label="Requests" value={compactNumber(o.requests)} title={`${o.requests.toLocaleString()} requests`} spark={spark.requests} color="#1e90ff" />
          <Tile
            label="Unique visitors"
            value={compactNumber(o.uniqueVisitors)}
            title={`${o.uniqueVisitors.toLocaleString()} unique visitors`}
            badge={data.uniquesApproximate ? <ApproxBadge tooltip="Summed across servers or services; visitors seen on more than one may be double-counted." /> : null}
            spark={spark.uniques}
            color="#8b5cf6"
          />
          <Tile label="Bandwidth" value={formatBytes(o.bytesIn + o.bytesOut)} spark={spark.bandwidth} color="#10b981" />
          <Tile label="Error rate" value={`${errorRate(o)}%`} spark={spark.errors} color="#ef4444" />
          <Tile label="p95 latency" value={formatLatency(o.latencyP95)} badge={data.latencyApproximate ? <ApproxBadge tooltip="Highest p95 latency across servers or services; not a true merged percentile." /> : null} spark={spark.latency} color="#f59e0b" />
        </div>
      </SettingsSection>
      <SettingsSection id="analytics-requests-section" title="Requests" helper="Total request volume over time for the selected range." actions={<ChartLegend series={status} formatter={compactNumber} />}>
        <MetricsChart series={hasRequestSeries(data.series) ? status : []} formatter={compactNumber} emptyText="No requests were recorded for the selected range." />
      </SettingsSection>
      <SettingsSection id="analytics-status-codes-section" title="Status codes" helper="Share of responses by HTTP status class for the selected range.">
        {statusTotal ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {(["s2xx", "s3xx", "s4xx", "s5xx"] as const).map((k) => (
              <div key={k} className="flex flex-col">
                <span className={`text-[11px] font-medium uppercase ${muted}`}>{k.slice(1)}</span>
                <span className="text-lg font-semibold tabular-nums" title={`${o[k].toLocaleString()} responses`}>
                  {compactNumber(o[k])}
                </span>
                <span className={`text-[11px] tabular-nums ${muted}`}>{((o[k] / statusTotal) * 100).toFixed(1)}%</span>
              </div>
            ))}
          </div>
        ) : (
          <Empty size="sm" title="No status data" description="No responses were recorded for the selected range." iconName="dashboard" />
        )}
      </SettingsSection>
      {leaderboard ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <SettingsSection id="analytics-hosts-section" title="Top hosts" helper="Served hostnames ranked by request volume.">
            <BarList
              rows={data.topHosts.map((h) => ({ key: h.host || "__unknown__", label: h.host || "Unknown host", requests: h.requests, extra: <span className={`relative hidden w-16 shrink-0 text-right tabular-nums sm:inline ${muted}`}>{formatBytes(h.bandwidth)}</span> }))}
              empty={{ title: "No host data", description: "No hostnames were recorded for the selected range." }}
            />
          </SettingsSection>
          <SettingsSection id="analytics-apps-section" title="Top applications" helper="Applications and services ranked by request volume. Open one for its analytics.">
            <BarList
              rows={data.topApps.map((a) => {
                const href = appAnalyticsHref(a);
                return {
                  key: a.uuid,
                  label: (
                    <>
                      {href ? (
                        <a className="hover:underline" href={href}>
                          {a.name}
                        </a>
                      ) : (
                        a.name
                      )}
                      {a.kind === "service" ? <span className={`ml-1.5 text-[10px] uppercase ${muted}`}>Service</span> : null}
                      {a.domain ? <span className={`ml-2 text-[11px] ${muted}`}>{a.domain}</span> : null}
                    </>
                  ),
                  requests: a.requests,
                  extra: <span className={`relative hidden w-16 shrink-0 text-right tabular-nums sm:inline ${muted}`}>{formatBytes(a.bandwidth)}</span>,
                };
              })}
              empty={{ title: "No application data", description: "No per-application requests were recorded for the selected range." }}
            />
          </SettingsSection>
        </div>
      ) : null}
      <SettingsSection id="analytics-paths-section" title="Top paths" helper="Most requested paths for the selected range.">
        <BarList
          rows={data.topPaths.map((p, i) => ({
            key: `${i}-${p.path}`,
            label:
              p.path === "__other__" ? (
                <span title="All paths outside the top paths that Sentinel tracks">Other paths</span>
              ) : (
                <>
                  <span className="font-mono">{p.path}</span>
                  {p.domain ? <span className={`ml-2 text-[11px] ${muted}`}>{p.domain}</span> : null}
                </>
              ),
            requests: p.requests,
            extra: (
              <>
                <span className="relative hidden w-14 shrink-0 text-right tabular-nums text-amber-600 sm:inline" title={`${p.s4xx.toLocaleString()} client-error responses`}>
                  {compactNumber(p.s4xx)}
                </span>
                <span className="relative hidden w-14 shrink-0 text-right tabular-nums text-red-600 sm:inline" title={`${p.s5xx.toLocaleString()} server-error responses`}>
                  {compactNumber(p.s5xx)}
                </span>
                <span className={`relative hidden w-16 shrink-0 text-right tabular-nums sm:inline ${muted}`} title={`p95 latency: ${p.p95.toFixed(1)} ms`}>
                  {formatLatency(p.p95)}
                </span>
              </>
            ),
          }))}
          empty={{ title: "No path data", description: "No requests were recorded for the selected range." }}
        />
      </SettingsSection>
      <SettingsSection id="analytics-country-section" title="Locations" helper="Request volume by visitor country and city for the selected range.">
        <div className="grid gap-6 lg:grid-cols-2">
          <BarList rows={(data.breakdowns.country ?? []).map((r) => ({ key: r.value, label: breakdownLabel("country", r.value), requests: r.requests }))} empty={{ title: "No data", description: "No country data for the selected range." }} />
          {data.ipMode !== "off" ? <BarList rows={cities.map((c) => ({ key: c.key, label: c.label, requests: c.requests }))} empty={{ title: "No city data", description: "No city data for the selected range." }} /> : null}
        </div>
        {data.attribution ? <p className={`mt-3 text-[11px] ${muted}`}>{data.attribution}</p> : null}
      </SettingsSection>
      <div className="grid gap-6 lg:grid-cols-2">
        <SettingsSection id="analytics-device-section" title="Requests by device type" helper="Share of requests by client device class for the selected range.">
          <BarList rows={deviceRows(data.breakdowns.device ?? []).map((d) => ({ key: d.label, label: d.label, requests: d.requests }))} empty={{ title: "No data", description: "No device data for the selected range." }} />
        </SettingsSection>
        <Breakdown id="analytics-protocol-section" title="Top HTTP versions" helper="Request volume by negotiated HTTP protocol version." dimension="protocol" rows={data.breakdowns.protocol} />
        <Breakdown id="analytics-cache-section" title="Top cache statuses" helper="Reverse-proxy cache outcome (hit, miss, bypass, …) by request count." dimension="cache" rows={data.breakdowns.cache} />
        <Breakdown id="analytics-status-section" title="Top status codes" helper="Most frequent HTTP response status codes for the selected range." dimension="status" rows={data.breakdowns.status} />
        <Breakdown id="analytics-referer-section" title="Top referrers" helper="Sites that sent visitors, grouped by hostname." dimension="referer" rows={data.breakdowns.referer} />
        <Breakdown id="analytics-browser-section" title="Top browsers" helper="Request volume by browser." dimension="browser" rows={data.breakdowns.browser} />
        <Breakdown id="analytics-os-section" title="Top operating systems" helper="Request volume by operating system." dimension="os" rows={data.breakdowns.os} />
        <Breakdown id="analytics-agent-section" title="AI agents & bots" helper="Bot and AI-crawler traffic (GPTBot, ClaudeBot, Googlebot, …) by request count." dimension="agent" rows={data.breakdowns.agent} />
        {data.ipMode !== "off" ? <Breakdown id="analytics-ip-section" title={ip.label} helper={ip.helper} dimension="ip" rows={data.breakdowns.ip} /> : null}
      </div>
      <UserAgents rows={data.breakdowns.useragent} />
    </>
  );
}

/** The no-data state: the reason of each server that could not be read. */
function NoData({ data, filters }: { data: TrafficData | null; filters: boolean }) {
  const reasons = data?.errors ?? [];
  return (
    <Empty
      size="sm"
      title="No analytics data yet"
      description={`We could not load traffic analytics for the selected ${filters ? "filters and range" : "range"}. Try a different range or check back shortly.${reasons.length ? ` ${reasons.map((e) => `${e.server}: ${e.message}`).join(" ")}` : ""}`}
      iconName="dashboard"
    />
  );
}

function RangeListbox({ range, onChange }: { range: TrafficRange; onChange: (r: TrafficRange) => void }) {
  return <Listbox id="range" options={TRAFFIC_RANGES.map((r) => ({ value: r.value, label: r.label }))} value={range} onChange={(v) => onChange(v as TrafficRange)} />;
}

function appListOptions(view: TrafficView) {
  return [{ value: "", label: "All resources" }, ...view.appOptions.flatMap((g) => [{ value: `__group_${g.project}`, label: g.project, disabled: true }, ...g.options.map((o) => ({ value: o.uuid, label: `  ${o.label}` }))])];
}

/** The filters row of analytics.blade.php: the server (the team's view), the resource, the range and Live. */
function Filters(props: { view: TrafficView; scoped: boolean; range: TrafficRange; live: boolean; onLive: (v: boolean) => void; onChange: (next: { range?: TrafficRange; serverUuid?: string; appUuid?: string }) => void }) {
  const { view } = props;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {!props.scoped ? (
        <div className="w-full sm:w-52">
          <Listbox id="serverUuid" options={[{ value: "", label: "All servers" }, ...view.servers.map((s) => ({ value: s.uuid, label: s.name }))]} value={view.serverUuid} onChange={(v) => props.onChange({ serverUuid: v, appUuid: "" })} />
        </div>
      ) : null}
      <div className="w-full sm:w-52">
        <Listbox id="appUuid" options={appListOptions(view)} value={view.appUuid} onChange={(v) => props.onChange({ appUuid: v })} searchable />
      </div>
      <div className="flex w-full items-center gap-2 sm:ml-auto sm:w-auto">
        <div className="w-full sm:w-44">
          <RangeListbox range={props.range} onChange={(r) => props.onChange({ range: r })} />
        </div>
        <LiveToggle live={props.live} onChange={props.onLive} storageKey={LIVE_KEY} />
      </div>
    </div>
  );
}

/** Analytics (the team's view, or a server's: `serverUuid`), with its filters, loaded and refreshed while live. */
function useTrafficView<T extends TrafficView>(path: string, onMissing: () => void) {
  const params = new URLSearchParams(window.location.search);
  const [range, setRange] = useState<TrafficRange>((["24h", "7d", "30d"] as const).find((r) => r === params.get("range")) ?? "24h");
  const [filters, setFilters] = useState({ serverUuid: params.get("server") ?? "", appUuid: params.get("app") ?? "" });
  const [view, setView] = useState<T | null>(null);
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, false));
  const load = useCallback(async () => {
    const r = await getJson<T>(`${path}?${trafficQuery(range, filters.serverUuid, filters.appUuid)}`);
    if (!r.data) {
      if (r.status === 404) onMissing();
      return;
    }
    setView(r.data);
  }, [path, range, filters, onMissing]);
  useEffect(() => {
    void load();
  }, [load]);
  usePoll(live && view?.data ? TRAFFIC_POLL_SECONDS : null, () => void load());
  const change = (next: { range?: TrafficRange; serverUuid?: string; appUuid?: string }) => {
    const nextRange = next.range ?? range;
    const nextFilters = { serverUuid: next.serverUuid ?? filters.serverUuid, appUuid: next.appUuid ?? filters.appUuid };
    // #[Url]: the range and the filters stay in the address.
    window.history.replaceState(null, "", `${window.location.pathname}?${trafficQuery(nextRange, nextFilters.serverUuid, nextFilters.appUuid)}`);
    setRange(nextRange);
    setFilters(nextFilters);
  };
  return { view, range, live, setLive, change, reload: load };
}

/** The nudge: servers that could collect traffic but do not (dismissed per set of servers). */
function Nudge({ servers }: { servers: Array<{ uuid: string; name: string }> }) {
  const key = `traffic-nudge-${servers
    .map((s) => s.uuid)
    .sort()
    .join(",")}`;
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  if (!servers.length || dismissed) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg p-3 text-[13px] ring-1 ring-neutral-200 dark:ring-white/[0.06]">
      <span className="min-w-0 flex-1">{servers.length === 1 ? "1 server can start collecting traffic analytics" : `${servers.length} servers can start collecting traffic analytics`}</span>
      {servers.length === 1 ? (
        <a className="button" href={`/server/${servers[0]!.uuid}/analytics`}>
          Enable on {servers[0]!.name}
        </a>
      ) : (
        <a className="button" href="/servers">
          View servers
        </a>
      )}
      <button
        type="button"
        title="Dismiss"
        className={muted}
        onClick={() => {
          setDismissed(true);
          try {
            window.localStorage.setItem(key, "1");
          } catch {
            // Dismissed for this page only.
          }
        }}
      >
        ✕
      </button>
    </div>
  );
}

// ── /analytics ────────────────────────────────────────────────────────────

function TeamAnalyticsContent() {
  const { me } = useSignedIn();
  const t = useTrafficView<TrafficView>(`/v1/organizations/${me.team?.id ?? ""}/deploy/analytics`, useCallback(() => undefined, []));
  useEffect(() => {
    document.title = "Analytics | Freeploy";
  }, []);
  const view = t.view;
  return (
    <div className="flex w-full min-w-0 flex-col gap-6">
      <div className="flex flex-col gap-4">
        <div className="min-w-0">
          <h1 className="min-w-0 text-[24px]! leading-7! font-semibold! tracking-tight!">Analytics</h1>
          <p className={`mt-1 text-[13px] ${muted}`}>Request traffic across every application and server, reported by Sentinel.</p>
        </div>
        {view && view.servers.length ? <Filters view={view} scoped={false} range={t.range} live={t.live} onLive={t.setLive} onChange={t.change} /> : null}
      </div>
      {view ? <Nudge servers={view.eligibleDisabledServers} /> : null}
      {!view ? null : !view.servers.length ? (
        <Empty size="sm" title="Traffic analytics is not enabled" description="Enable traffic analytics on a server to see request analytics here." iconName="dashboard">
          <a className="button" href="/servers">
            View servers
          </a>
        </Empty>
      ) : view.data?.overview ? (
        <TrafficDataView data={view.data} leaderboard={view.appUuid === ""} />
      ) : (
        <NoData data={view.data} filters />
      )}
    </div>
  );
}

export function TeamAnalyticsPage() {
  return (
    <Layout title="Analytics" href="/analytics" navHref="/analytics" documentTitle="Analytics">
      <TeamAnalyticsContent />
    </Layout>
  );
}

// ── /server/{uuid}/analytics ─────────────────────────────────────────────

interface ServerAnalyticsView extends TrafficView {
  server: ServerInfo;
  canUpdate: boolean;
  settings: TrafficSettings | null;
  unsupportedReason: string | null;
  caddyRedeployNote: string | null;
  isTrafficAnalyticsEnabled: boolean;
}

type SettingsForm = Record<"trafficTopn" | "trafficSampleThreshold" | "trafficRetention1hDays" | "trafficRetention1dDays" | "geoipRefreshDays" | "geoipMaxmindLicenseKey" | "isGeoipEnabled" | "trafficIpMode", string>;

const formOf = (s: TrafficSettings): SettingsForm => ({
  trafficTopn: String(s.trafficTopn),
  trafficSampleThreshold: String(s.trafficSampleThreshold),
  trafficRetention1hDays: String(s.trafficRetention1hDays),
  trafficRetention1dDays: String(s.trafficRetention1dDays),
  geoipRefreshDays: String(s.geoipRefreshDays),
  geoipMaxmindLicenseKey: s.geoipMaxmindLicenseKey ?? "",
  isGeoipEnabled: s.isGeoipEnabled ? "true" : "false",
  trafficIpMode: s.trafficIpMode,
});

/** TrafficAnalyticsSettings: the toggle (with its confirmation) and, while on, the collection settings. */
function TrafficSettingsSection({ base, view, onChanged }: { base: string; view: ServerAnalyticsView; onChanged: () => Promise<void> }) {
  const settings = view.settings!;
  const [form, setForm] = useState<SettingsForm>(() => formOf(settings));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const saved = useRef(formOf(settings));
  const enabled = view.isTrafficAnalyticsEnabled;
  const dirty = enabled && JSON.stringify(form) !== JSON.stringify(saved.current);
  const field = (k: keyof SettingsForm) => ({ value: form[k], onChange: (v: string) => setForm({ ...form, [k]: v }), error: errors[k], disabled: !view.canUpdate });

  async function save() {
    setSaving(true);
    const r = await postJson<{ message: string; settings: TrafficSettings }>(base, { ...form, isGeoipEnabled: form.isGeoipEnabled === "true", geoipMaxmindLicenseKey: form.geoipMaxmindLicenseKey || null }, "PATCH");
    setSaving(false);
    if (!r.ok) {
      const inline: Record<string, string> = {};
      for (const [f, m] of Object.entries(r.error.fields ?? {})) if (m[0]) inline[f] = m[0];
      setErrors(inline);
      if (!Object.keys(inline).length) notify.error(summarize(r.error.messages));
      return;
    }
    setErrors({});
    saved.current = formOf(r.data.settings);
    setForm(saved.current);
    notify.success(r.data.message);
  }

  /** toggleTrafficAnalytics() */
  async function toggle() {
    const r = await postJson<{ message: string }>(`${base}/toggle`, {}, "POST");
    if (!r.ok) {
      notify.error(summarize(r.error.messages));
      return;
    }
    notify.success(r.data.message);
    await onChanged();
  }

  const confirm = (on: boolean) => (
    <ModalConfirmation
      title={on ? "Enable traffic analytics?" : "Disable traffic analytics?"}
      buttonTitle={on ? "Enable traffic analytics" : "Disable traffic analytics"}
      trigger={
        <Button highlighted={on} disabled={!view.canUpdate}>
          {on ? "Enable traffic analytics" : "Disable traffic analytics"}
        </Button>
      }
      actions={[`${on ? "Enabling" : "Disabling"} traffic analytics will restart Sentinel and the proxy. Your applications will experience a brief interruption.`]}
      warningMessage="Application traffic may be interrupted while Sentinel and the proxy restart."
      confirmationText={null}
      step2ButtonText={on ? "Enable traffic analytics" : "Disable traffic analytics"}
      onSubmit={() => toggle()}
    />
  );

  return (
    <form
      className="contents"
      onSubmit={(e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        void save();
      }}
    >
      <UnsavedBar dirty={dirty} saving={saving} onSave={() => void save()} />
      <SettingsSection id="server-traffic-analytics-settings-section" title="Traffic analytics" helper="Control proxy traffic collection, retention, and visitor geolocation for this server." actions={enabled ? confirm(false) : null}>
        {enabled ? (
          <>
            {view.caddyRedeployNote ? (
              <Callout type="info" title="Redeploy to start logging" className="mb-4">
                {view.caddyRedeployNote}
              </Callout>
            ) : null}
            <div className="grid gap-4 lg:grid-cols-2">
              <FormInput id="trafficTopn" type="number" min={1} label="Top-N cap" required helper="Maximum distinct values kept per dimension (paths, countries, browsers). Overflow folds into Other." {...field("trafficTopn")} />
              <FormInput id="trafficSampleThreshold" type="number" min={0} label="Sample threshold" required helper="Events per second above which Sentinel starts sampling. 0 disables sampling." {...field("trafficSampleThreshold")} />
              <FormInput id="trafficRetention1hDays" type="number" min={1} label="Hourly retention" required helper="Days of hourly rollups to keep. This is the fine-grained history window." {...field("trafficRetention1hDays")} />
              <FormInput id="trafficRetention1dDays" type="number" min={1} label="Daily retention" required helper="Days of daily rollups to keep before deletion." {...field("trafficRetention1dDays")} />
              <Listbox
                id="isGeoipEnabled"
                label="Geolocation"
                helper="Country enrichment from visitor IPs. Disable to skip GeoIP lookups."
                options={[
                  { value: "true", label: "Enabled" },
                  { value: "false", label: "Disabled" },
                ]}
                {...field("isGeoipEnabled")}
              />
              <Listbox
                id="trafficIpMode"
                label="Client IP addresses"
                helper="How Sentinel stores visitor IPs for the Top IPs list. Anonymized keeps only the network. Disabled does not store IPs or visitor cities. When you change this setting, Sentinel deletes the stored IPs that the new setting does not allow."
                options={[
                  { value: "full", label: "Full" },
                  { value: "anonymized", label: "Anonymized (/24 IPv4, /48 IPv6)" },
                  { value: "off", label: "Disabled" },
                ]}
                {...field("trafficIpMode")}
              />
              <FormInput id="geoipRefreshDays" type="number" min={1} label="GeoIP refresh interval" required helper="Days between GeoIP database update checks." {...field("geoipRefreshDays")} />
              <FormInput id="geoipMaxmindLicenseKey" type="password" label="MaxMind GeoIP license key" placeholder="Optional" helper="Used to download the GeoLite2 database for visitor geolocation. Leave empty to use the default database source." {...field("geoipMaxmindLicenseKey")} />
            </div>
          </>
        ) : (
          <Empty size="sm" title="Traffic analytics is disabled" description={view.unsupportedReason ?? "Enable traffic analytics to collect proxy access logs and geolocate visitor traffic."} iconName="dashboard">
            {view.unsupportedReason ? (
              <Button disabled tooltip={view.unsupportedReason}>
                Enable traffic analytics
              </Button>
            ) : (
              confirm(true)
            )}
          </Empty>
        )}
      </SettingsSection>
    </form>
  );
}

function ServerAnalyticsContent() {
  const { me } = useSignedIn();
  const uuid = serverUuidFromPath();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/servers/${encodeURIComponent(uuid)}/analytics`;
  const t = useTrafficView<ServerAnalyticsView>(
    base,
    useCallback(() => redirect("/servers"), []),
  );
  const view = t.view;
  useEffect(() => {
    if (view) document.title = `${limit(view.server.name, 10)} > Analytics | Freeploy`;
  }, [view]);
  if (!view) return null;
  return (
    <ServerWorkspace server={view.server} orgId={me.team?.id} active="analytics" canUpdate={view.canUpdate}>
      <div className="flex w-full min-w-0 flex-col gap-6">
        {view.canUpdate && view.settings ? <TrafficSettingsSection key={String(view.isTrafficAnalyticsEnabled)} base={base} view={view} onChanged={t.reload} /> : null}
        {view.servers.length ? (
          <>
            <Filters view={view} scoped range={t.range} live={t.live} onLive={t.setLive} onChange={t.change} />
            {view.data?.overview ? <TrafficDataView data={view.data} leaderboard={view.appUuid === ""} /> : <NoData data={view.data} filters />}
          </>
        ) : null}
      </div>
    </ServerWorkspace>
  );
}

export function ServerAnalyticsPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Analytics">
      <ServerAnalyticsContent />
    </Layout>
  );
}

// ── an application's and a service's …/analytics ────────────────────────

export type AnalyticsResourceKind = "application" | "service";

interface ResourceAnalytics {
  analytics: { enabled: boolean; analyticsServerUuid: string | null; data: TrafficData | null; error: string | null; range: TrafficRange };
}

function ResourceAnalyticsContent({ kind }: { kind: AnalyticsResourceKind }) {
  const { me } = useSignedIn();
  const projectUuid = projectUuidFromPath();
  const environmentUuid = environmentUuidFromPath();
  const uuid = resourceUuidFromPath(kind);
  const base = `${resourceApi(kind, me.team?.id, uuid)}/analytics`;
  const [range, setRange] = useState<TrafficRange>("24h");
  const [data, setData] = useState<(ResourceSectionData & ResourceAnalytics) | null>(null);
  const [live, setLive] = useState(() => storedLive(LIVE_KEY, false));
  const lastError = useRef<string | null>(null);
  const load = useCallback(async () => {
    const r = await getJson<ResourceSectionData & ResourceAnalytics>(`${base}?range=${range}`);
    if (!r.data) {
      if (r.status === 404) redirect(environmentPath(projectUuid, environmentUuid));
      return;
    }
    const frame = resourceFrame(r.data);
    if (frame.project.uuid !== projectUuid || frame.environment.uuid !== environmentUuid) return redirect("/projects");
    setData(r.data);
    // handleError(): the error as a toast, once until it changes.
    const error = r.data.analytics.error;
    if (error && error !== lastError.current) notify.error(error);
    lastError.current = error;
  }, [base, range, projectUuid, environmentUuid]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (data) document.title = `${limit(resourceFrame(data).name, 10)} > Analytics | Freeploy`;
  }, [data]);
  usePoll(live && data?.analytics.enabled ? TRAFFIC_POLL_SECONDS : null, () => void load());
  if (!data) return null;
  const a = data.analytics;
  const helper = "Inspect traffic statistics reported by Sentinel.";
  let content: ReactNode;
  if (!a.enabled) {
    content = (
      <SettingsSection
        id="analytics-section"
        title="Analytics"
        helper={helper}
        actions={
          a.analyticsServerUuid ? (
            <a className="button" href={`/server/${a.analyticsServerUuid}/analytics`}>
              Server analytics
            </a>
          ) : null
        }
      >
        <Empty size="sm" title="Traffic analytics is not enabled" description="Enable Sentinel traffic analytics for this server to start collecting request analytics." iconName="dashboard" />
      </SettingsSection>
    );
  } else {
    content = (
      <>
        <SettingsSection id="analytics-range-section" title="Analytics" helper={helper} actions={<LiveToggle live={live} onChange={setLive} storageKey={LIVE_KEY} />}>
          <div className="max-w-xs">
            <RangeListbox range={range} onChange={setRange} />
          </div>
        </SettingsSection>
        {a.data?.overview ? <TrafficDataView data={a.data} leaderboard={false} /> : <NoData data={a.data} filters={false} />}
      </>
    );
  }
  return (
    <ResourceWorkspace data={data} orgId={me.team?.id} active="Analytics">
      <div className="flex min-w-0 flex-col gap-6">{content}</div>
    </ResourceWorkspace>
  );
}

export function ResourceAnalyticsPage({ kind }: { kind: AnalyticsResourceKind }) {
  return (
    <Layout title="Projects" href="/projects" navHref="/projects" documentTitle="Analytics">
      <ResourceAnalyticsContent kind={kind} />
    </Layout>
  );
}
