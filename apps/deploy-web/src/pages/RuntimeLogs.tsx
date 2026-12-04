// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/{logs,get-logs}.blade.php,
// resources/js/runtime-logs.js and app/Livewire/Project/Shared/{Logs,GetLogs}.php (Apache-2.0), modified.
//
// …/application/{uuid}/logs, …/database/{uuid}/logs and …/service/{uuid}/logs (project.{application,database,
// service}.logs, DP-172): the resource's containers on its servers, a Deployment and a Service to choose when there is
// more than one (?pull_request_id= and ?service=), and the log viewer of the chosen one — refresh, the number of
// lines (or all), stream (a poll every two seconds from the last timestamp), follow, search, level filters, the
// timestamps switch (stored for an application and a service part), and copy, download and download-all, which the
// server redacts with the resource's secrets. A member who may not update the resource sees Coolify's "Hidden".
//
// Not Coolify's: the viewer renders the newest 5,000 matching lines instead of virtualizing all 50,000.
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Layout, useSignedIn } from "../layout/Layout";
import { redirect } from "../lib/nav";
import { getJson } from "../lib/api";
import { Reicon } from "../components/Reicon";
import { Callout, Empty, Listbox } from "../components/Coolify";
import { toast } from "../lib/toast";
import { environmentPath, environmentUuidFromPath, limit, projectUuidFromPath } from "./ProjectChrome";
import { resourceApi, resourceFrame, resourceUuidFromPath, type ResourceKind, type ResourceSectionData } from "./ApplicationSection";
import { ResourceWorkspace } from "./ResourceWorkspace";
import { sendJson, showError } from "./ApplicationResource";
import {
  capLines,
  createTimestampFormatter,
  filterLogLines,
  newLinesSince,
  parseLogLines,
  readLogFilters,
  sinceArgument,
  STREAM_INTERVAL_MS,
  visibleText,
  type LogFilters,
  type LogLevel,
  type LogLine,
} from "../lib/runtime-logs";

interface LogOption {
  value: string;
  label: string;
  dot: string;
  state?: string;
  description?: string;
}

interface LogSource {
  server: string;
  container: string;
  label: string;
}

interface LogsPage {
  resource: { kind: ResourceKind; uuid: string; name: string };
  servers: Array<{ uuid: string; name: string; error: string | null }>;
  hasServers: boolean;
  totalContainers: number;
  emptyMessage: string | null;
  targets: { deployments: LogOption[]; services: LogOption[]; deployment: string; service: string; sources: LogSource[]; streamKey: string };
  primary: { server: string; container: string; timezone: string } | null;
  pullRequest: string | null;
  showTimeStamps: boolean;
  canReadLogs: boolean;
}

type Data = ResourceSectionData & LogsPage;

const RENDERED_LINES = 5000;
const LEVELS: Array<{ level: LogLevel; label: string; dot: string }> = [
  { level: "error", label: "Error", dot: "bg-red-500" },
  { level: "warning", label: "Warning", dot: "bg-yellow-500" },
  { level: "debug", label: "Debug", dot: "bg-purple-500" },
  { level: "info", label: "Info", dot: "bg-blue-500" },
];

const storage = {
  get: (key: string): string | null => {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string): void => {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // A browser without storage keeps the choice for this page only.
    }
  },
};

function downloadText(content: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/** The page's data for the query's deployment and service; back to the environment when the resource is not the org's. */
function useLogsPage(kind: ResourceKind) {
  const { me } = useSignedIn();
  const projectUuid = projectUuidFromPath();
  const environmentUuid = environmentUuidFromPath();
  const uuid = resourceUuidFromPath(kind);
  const base = `${resourceApi(kind, me.team?.id, uuid)}/logs`;
  const [data, setData] = useState<Data | null>(null);
  const [query, setQuery] = useState(() => new URLSearchParams(window.location.search));
  const load = useCallback(async () => {
    const q = new URLSearchParams();
    q.set("pull_request_id", query.get("pull_request_id") ?? "0");
    q.set("service", query.get("service") ?? "");
    const r = await getJson<Data>(`${base}?${q.toString()}`);
    if (!r.data) {
      if (r.status === 404) redirect(environmentPath(projectUuid, environmentUuid));
      return;
    }
    const frame = resourceFrame(r.data);
    if (frame.project.uuid !== projectUuid || frame.environment.uuid !== environmentUuid) return redirect("/projects");
    setData(r.data);
    // #[Url]: the chosen deployment and service in the address, without their defaults.
    const url = new URL(window.location.href);
    if (r.data.targets.deployment !== "0") url.searchParams.set("pull_request_id", r.data.targets.deployment);
    else url.searchParams.delete("pull_request_id");
    if (r.data.targets.service !== "") url.searchParams.set("service", r.data.targets.service);
    else url.searchParams.delete("service");
    window.history.replaceState(null, "", url.toString());
  }, [base, query, projectUuid, environmentUuid]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (data) document.title = `${limit(resourceFrame(data).name, 10)} > Logs | Freeploy`;
  }, [data]);
  const choose = (name: "pull_request_id" | "service", value: string) => {
    const next = new URLSearchParams(query);
    next.set(name, value);
    if (name === "pull_request_id") next.delete("service");
    setQuery(next);
  };
  return { me, base, data, setData, choose, reload: load };
}

function LogViewer({ base, data, onTimestamps }: { base: string; data: Data; onTimestamps: (value: boolean) => void }) {
  const primary = data.primary!;
  const sources = data.targets.sources.length > 1 ? data.targets.sources : [];
  const format = useMemo(() => createTimestampFormatter(primary.timezone), [primary.timezone]);
  const nextId = useRef(0);
  const id = () => ++nextId.current;
  const [lines, setLines] = useState<LogLine[]>([]);
  const linesRef = useRef<LogLine[]>([]);
  const [numberOfLines, setNumberOfLines] = useState("100");
  const [loading, setLoading] = useState(false);
  const loadingRef = useRef(false);
  const [stream, setStream] = useState(false);
  const [follow, setFollow] = useState(false);
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<LogFilters>(() => readLogFilters(storage.get("coolify-log-filters")));
  const viewport = useRef<HTMLDivElement>(null);

  const request = useCallback(
    async (mode: "show" | "copy" | "all", extra: Record<string, unknown> = {}): Promise<string | null> => {
      const lineCount = Number.parseInt(numberOfLines, 10);
      const r = await sendJson<{ logs: string }>("POST", base, {
        mode,
        server: primary.server,
        container: primary.container,
        sources,
        lines: Number.isFinite(lineCount) ? lineCount : null,
        showTimeStamps: data.showTimeStamps,
        ...extra,
      });
      if (!r.ok) {
        showError(r.error);
        return null;
      }
      return r.data.logs;
    },
    [base, primary.server, primary.container, sources, numberOfLines, data.showTimeStamps],
  );

  const replace = (output: string) => {
    linesRef.current = capLines(parseLogLines(output, id));
    setLines(linesRef.current);
  };

  const refresh = useCallback(
    async (lineOverride?: string) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      setLoading(true);
      const output = await request("show", lineOverride !== undefined ? { lines: Number(lineOverride) } : {});
      loadingRef.current = false;
      setLoading(false);
      if (output !== null) replace(output);
    },
    [request],
  );

  // The first read of this stream (another deployment or service is another viewer, keyed by its stream).
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void refresh();
  }, [refresh]);

  // streamTick(): every two seconds while streaming and the tab is visible, the lines since the last timestamp.
  useEffect(() => {
    if (!stream) return;
    const timer = setInterval(() => {
      if (loadingRef.current || document.hidden) return;
      const since = sinceArgument(linesRef.current);
      if (!since) return void refresh();
      loadingRef.current = true;
      void request("show", { since }).then((output) => {
        loadingRef.current = false;
        if (output === null) return;
        const fresh = newLinesSince(linesRef.current, parseLogLines(output, id));
        if (fresh.length === 0) return;
        linesRef.current = capLines([...linesRef.current, ...fresh]);
        setLines(linesRef.current);
      });
    }, STREAM_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [stream, request, refresh]);

  const filtered = useMemo(() => filterLogLines(lines, filters, search), [lines, filters, search]);
  const shown = filtered.length > RENDERED_LINES ? filtered.slice(filtered.length - RENDERED_LINES) : filtered;
  const multipleSources = new Set(filtered.map((l) => l.source).filter(Boolean)).size > 1;

  useEffect(() => {
    if (follow && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [follow, shown]);

  const toggleFilter = (level: LogLevel) => {
    const next = { ...filters, [level]: !filters[level] };
    setFilters(next);
    storage.set("coolify-log-filters", JSON.stringify(next));
  };
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
  const name = primary.container || "logs";

  /** The browser holds unredacted lines: copy and download ask the server for the redacted copy. */
  async function exported(): Promise<string | null> {
    const logs = await request("copy");
    if (logs === null || logs === "") return null;
    let n = 0;
    return visibleText(filterLogLines(parseLogLines(logs, () => ++n), filters, search), data.showTimeStamps, format);
  }
  async function copy() {
    const text = await exported();
    if (text === null) return;
    try {
      await navigator.clipboard.writeText(text);
      toast("Logs copied to clipboard.", { type: "success" });
    } catch {
      toast("Failed to copy logs.", { type: "danger" });
    }
  }
  async function download() {
    const text = await exported();
    if (text !== null) downloadText(text + "\n", `${name}-logs-${stamp()}.txt`);
  }
  async function downloadAll() {
    const logs = await request("all");
    if (logs) downloadText(logs + "\n", `${name}-all-logs-${stamp()}.txt`);
  }

  return (
    <div className="runtime-log-panel flex min-h-0 flex-1 flex-col">
      <div className="runtime-log-toolbar logs-viewer-toolbar">
        <div className="logs-viewer-toolbar-controls">
          <div className="logs-viewer-actions">
            <button type="button" title={stream ? "Stop Streaming" : "Stream Logs"} className={`runtime-log-icon-button ${stream ? "runtime-log-icon-button-active" : ""}`} onClick={() => setStream(!stream)}>
              {stream ? (
                <svg className="size-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M6 4h4v16H6V4zm8 0h4v16h-4V4z" />
                </svg>
              ) : (
                <svg className="size-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M8 5v14l11-7L8 5z" />
                </svg>
              )}
            </button>
            <button type="button" title="Refresh Logs" className="runtime-log-icon-button" disabled={stream || loading} onClick={() => void refresh()}>
              <Reicon name="refresh" className="size-3.5" />
            </button>
            <button type="button" title="Follow Logs" className={`runtime-log-icon-button ${follow ? "runtime-log-icon-button-active" : ""}`} onClick={() => setFollow(!follow)}>
              <svg className="size-4" viewBox="0 0 24 24" aria-hidden="true">
                <path fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 5v14m4-4l-4 4m-4-4l4 4" />
              </svg>
            </button>
          </div>
          <div className="logs-viewer-end runtime-logs-viewer-end">
            <form
              className="logs-viewer-lines runtime-log-lines-group"
              onSubmit={(e: FormEvent) => {
                e.preventDefault();
                void refresh();
              }}
            >
              <span className="logs-viewer-lines-label">Lines</span>
              <input
                type="number"
                className="input logs-viewer-lines-input"
                min={-1}
                max={50000}
                placeholder="100"
                title="Number of lines (max 50,000; use -1 for all)"
                value={numberOfLines}
                readOnly={stream}
                onChange={(e) => setNumberOfLines(e.target.value)}
              />
              <button
                type="button"
                title="Show all logs"
                className={`runtime-log-lines-all ${numberOfLines === "-1" ? "runtime-log-lines-all-active" : ""}`}
                disabled={stream || loading}
                onClick={() => {
                  setNumberOfLines("-1");
                  void refresh("-1");
                }}
              >
                All
              </button>
            </form>
            <div className="logs-viewer-search relative">
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find in logs" aria-label="Find in logs" className="input h-8 w-full text-[12px]" />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pt-2 text-[12px]">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={data.showTimeStamps} onChange={(e) => onTimestamps(e.target.checked)} />
            Timestamps
          </label>
          {LEVELS.map((l) => (
            <label key={l.level} className="flex items-center gap-1.5">
              <input type="checkbox" checked={filters[l.level]} onChange={() => toggleFilter(l.level)} />
              <span className={`h-2.5 w-2.5 rounded-full ${l.dot}`} />
              {l.label}
            </label>
          ))}
          <span className="ml-auto flex gap-1">
            <button type="button" className="button" onClick={() => void copy()}>
              Copy logs
            </button>
            <button type="button" className="button" onClick={() => void download()}>
              Download logs
            </button>
            <button type="button" className="button" onClick={() => void downloadAll()}>
              Download all logs
            </button>
          </span>
        </div>
      </div>
      <div ref={viewport} className="runtime-log-viewport logs-viewer-viewport relative flex min-w-0 w-full flex-col overflow-x-hidden overflow-y-auto scrollbar max-h-[min(40rem,70dvh)] sm:max-h-[40rem]">
        {loading && lines.length === 0 ? (
          <div className="runtime-log-empty" role="status">
            <span>Loading logs</span>
          </div>
        ) : lines.length === 0 ? (
          <div className="runtime-log-empty" role="status">
            <div>
              <p>No logs yet</p>
              <span>Logs will appear here when the container produces output.</span>
            </div>
          </div>
        ) : (
          <div id="logs" className="runtime-log-text-view font-logs max-w-full cursor-default text-[11px] leading-relaxed sm:text-xs">
            {filtered.length > shown.length ? <div className="px-3 py-1 text-neutral-500">Showing the newest {RENDERED_LINES.toLocaleString()} of {filtered.length.toLocaleString()} lines.</div> : null}
            {shown.map((line) => (
              <div key={line.id} data-log-line className="log-line logs-viewer-line">
                {data.showTimeStamps && line.ts ? <span className="logs-viewer-timestamp text-gray-500">{format(line.ts)} </span> : null}
                <span data-line-text className="logs-viewer-line-text">
                  {multipleSources && line.source ? (
                    <span className="runtime-log-source" style={{ color: line.sourceColor }}>
                      {line.source}{" "}
                    </span>
                  ) : null}
                  <span className="runtime-log-message">{line.text}</span>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function RuntimeLogsContent({ kind }: { kind: ResourceKind }) {
  const { me, base, data, setData, choose } = useLogsPage(kind);
  if (!data) return null;
  const { targets } = data;

  /** GetLogs::toggleTimestamps(): stored for an application and a service part; reverted when the save fails. */
  async function toggleTimestamps(value: boolean) {
    const previous = data!.showTimeStamps;
    setData({ ...data!, showTimeStamps: value });
    const r = await sendJson<{ showTimeStamps: boolean }>("PATCH", base, { showTimeStamps: value, container: data!.primary?.container ?? "" });
    if (!r.ok) {
      setData({ ...data!, showTimeStamps: previous });
      showError(r.error);
    }
  }

  let content;
  if (data.emptyMessage !== null || !data.primary) {
    content = <Empty title="Runtime logs unavailable" description={data.emptyMessage ?? "No containers are running, so there are no runtime logs to show."} iconName="file-content" />;
  } else if (!data.canReadLogs) {
    content = (
      <Callout type="info" title="Hidden (only admins can view)">
        Container logs can contain secrets.
      </Callout>
    );
  } else {
    content = (
      <div className="runtime-logs-workspace flex flex-col gap-3">
        {data.servers
          .filter((s) => s.error !== null)
          .map((s) => (
            <Callout key={s.uuid} type="warning" title="Could not load containers">
              {s.name}: {s.error}
            </Callout>
          ))}
        {targets.deployments.length > 1 || targets.services.length > 1 ? (
          <div className="flex shrink-0 flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            {targets.deployments.length > 1 ? (
              <div className="w-full sm:w-60">
                <Listbox
                  id="pullRequestId"
                  label="Deployment"
                  searchable
                  searchPlaceholder="Search deployments"
                  options={targets.deployments.map((o) => ({ value: o.value, label: o.label, ...(o.state ? { description: o.state } : {}) }))}
                  value={targets.deployment}
                  onChange={(v) => choose("pull_request_id", v)}
                />
              </div>
            ) : null}
            {targets.services.length > 1 ? (
              <div className="w-full sm:w-60">
                <Listbox
                  id="service"
                  label="Service"
                  searchable
                  searchPlaceholder="Search services"
                  options={targets.services.map((o) => ({ value: o.value, label: o.label, ...(o.description || o.state ? { description: [o.state, o.description].filter(Boolean).join(" · ") } : {}) }))}
                  value={targets.service}
                  onChange={(v) => choose("service", v)}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {data.pullRequest ? <div className="text-[12px] text-neutral-500">({data.pullRequest})</div> : null}
        <LogViewer key={targets.streamKey} base={base} data={data} onTimestamps={(v) => void toggleTimestamps(v)} />
      </div>
    );
  }

  return (
    <ResourceWorkspace data={data} orgId={me.team?.id} active="Runtime Logs">
      <div className="runtime-logs-column min-w-0">{content}</div>
    </ResourceWorkspace>
  );
}

export function RuntimeLogsPage({ kind }: { kind: ResourceKind }) {
  return (
    <Layout title="Projects" href="/projects" navHref="/projects" documentTitle="Logs">
      <RuntimeLogsContent kind={kind} />
    </Layout>
  );
}
