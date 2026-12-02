// Derived from coollabsio/coolify@91b7e3e:resources/js/runtime-logs.js (parseLogLines, newLinesSince,
// linesSinceBoundary, lastTimestamp, getLogLevel, filterLogLines, createTimestampFormatter, the component's
// sinceArgument and visibleText) (Apache-2.0), modified.
//
// The runtime log viewer's lines (DP-172): `docker logs -t` output (a service's merged sources prefixed with
// "label\t") split into records with their timestamp, source and level; what a streaming poll adds; what is searched
// and filtered; and the text a download saves.

export const MAX_CLIENT_LOG_LINES = 50000;
export const STREAM_INTERVAL_MS = 2000;

const TIMESTAMP_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) ([\s\S]*)$/;
const SOURCE_PREFIX = /^([^\t]+)\t([\s\S]*)$/;
const SOURCE_COLORS = ["#6f6c78", "#6d7ea8", "#6e8b74", "#a98462", "#8d7398", "#6f8f95"];

export type LogLevel = "error" | "warning" | "debug" | "info";

export interface LogLine {
  readonly id: number;
  readonly ts: string;
  readonly text: string;
  readonly source: string;
  readonly sourceColor: string;
  readonly lower: string;
  readonly level: LogLevel;
}

export function sourceColor(label: string): string {
  let hash = 0;
  for (let i = 0; i < label.length; i++) hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
  return SOURCE_COLORS[hash % SOURCE_COLORS.length]!;
}

const LEVEL_FIELD = /\b(?:level|lvl|severity|loglevel)"?\s*[=:]\s*"?([a-z]+)\b/;
const LEADING_LEVEL = /^(?:\S*\d\S*\s+){0,3}[[(<]?([a-z]+)[\])>:]?(?:\s|$)/;
const LEVEL_NAMES: Record<LogLevel, string[]> = {
  error: ["error", "err", "fatal", "panic", "critical", "crit", "alert", "emerg", "emergency"],
  warning: ["warn", "warning", "wrn"],
  debug: ["debug", "dbg", "trace", "verbose"],
  info: ["info", "inf", "information", "notice"],
};

/** The declared level (`level=debug`, a leading `INFO`) before keywords; `content` is lower case. */
export function getLogLevel(content: string): LogLevel {
  for (const pattern of [LEVEL_FIELD, LEADING_LEVEL]) {
    const declared = content.match(pattern)?.[1];
    for (const [level, names] of Object.entries(LEVEL_NAMES) as Array<[LogLevel, string[]]>) if (declared !== undefined && names.includes(declared)) return level;
  }
  if (/\b(error|err|failed|failure|exception|fatal|panic|critical)\b/.test(content)) return "error";
  if (/\b(warn|warning|wrn|caution)\b/.test(content)) return "warning";
  if (/\b(debug|dbg|trace|verbose)\b/.test(content)) return "debug";
  return "info";
}

/** Raw output split into frozen line records. */
export function parseLogLines(output: string | null | undefined, nextId: () => number): LogLine[] {
  const lines: LogLine[] = [];
  for (const rawLine of String(output ?? "").split("\n")) {
    if (rawLine.trim() === "") continue;
    const sourced = rawLine.match(SOURCE_PREFIX);
    const source = sourced ? sourced[1]! : "";
    const body = sourced ? sourced[2]! : rawLine;
    const match = body.match(TIMESTAMP_PATTERN);
    const ts = match ? match[1]! : "";
    const text = match ? match[2]! : body;
    lines.push(Object.freeze({ id: nextId(), ts, text, source, sourceColor: source ? sourceColor(source) : "", lower: `${source}\n${text}`.toLowerCase(), level: getLogLevel(text.toLowerCase()) }));
  }
  return lines;
}

/** Drops the lines a `--since` poll returns again: Docker includes the lines of the boundary's timestamp. */
function linesSinceBoundary(existing: LogLine[], incoming: LogLine[]): LogLine[] {
  let lastTs = "";
  for (let i = existing.length - 1; i >= 0; i--) {
    if (existing[i]!.ts) {
      lastTs = existing[i]!.ts;
      break;
    }
  }
  if (!lastTs) return incoming;
  const seen = new Map<string, number>();
  for (let i = existing.length - 1; i >= 0 && existing[i]!.ts === lastTs; i--) seen.set(existing[i]!.text, (seen.get(existing[i]!.text) ?? 0) + 1);
  return incoming.filter((line) => {
    if (!line.ts) return true;
    if (line.ts < lastTs) return false;
    if (line.ts > lastTs) return true;
    const count = seen.get(line.text) ?? 0;
    if (count === 0) return true;
    seen.set(line.text, count - 1);
    return false;
  });
}

function bySource(entries: LogLine[]): Map<string, LogLine[]> {
  const groups = new Map<string, LogLine[]>();
  for (const line of entries) groups.set(line.source || "", [...(groups.get(line.source || "") ?? []), line]);
  return groups;
}

/** What a poll adds: per source, the lines after what is already shown, in timestamp order. */
export function newLinesSince(existing: LogLine[], incoming: LogLine[]): LogLine[] {
  const sourced = existing.some((l) => l.source) || incoming.some((l) => l.source);
  if (!sourced) return linesSinceBoundary(existing, incoming);
  const existingBySource = bySource(existing);
  const fresh: LogLine[] = [];
  for (const [source, group] of bySource(incoming)) fresh.push(...linesSinceBoundary(existingBySource.get(source) ?? [], group));
  return fresh.sort((l, r) => {
    if (l.ts === r.ts) return (l.source || "").localeCompare(r.source || "");
    if (!l.ts) return 1;
    if (!r.ts) return -1;
    return l.ts < r.ts ? -1 : 1;
  });
}

/** The component's sinceArgument(): the last timestamp, or the last one of each source for a merged stream. */
export function sinceArgument(lines: LogLine[]): string | Record<string, string> | null {
  const perSource: Record<string, string> = {};
  let last: string | null = null;
  let sourced = false;
  for (const line of lines) {
    if (!line.ts) continue;
    last = line.ts;
    if (line.source) {
      sourced = true;
      perSource[line.source] = line.ts;
    }
  }
  if (!sourced) return last;
  return Object.keys(perSource).length > 0 ? perSource : null;
}

export type LogFilters = Record<LogLevel, boolean>;
export const DEFAULT_LOG_FILTERS: LogFilters = { error: true, warning: true, debug: true, info: true };

/** Saved level filters; anything invalid falls back to the defaults. */
export function readLogFilters(saved: string | null): LogFilters {
  const filters = { ...DEFAULT_LOG_FILTERS };
  let parsed: unknown;
  try {
    parsed = JSON.parse(saved ?? "");
  } catch {
    return filters;
  }
  for (const level of Object.keys(filters) as LogLevel[]) {
    const value = (parsed as Record<string, unknown> | null)?.[level];
    if (typeof value === "boolean") filters[level] = value;
  }
  return filters;
}

export function filterLogLines(lines: LogLine[], filters: LogFilters, query: string): LogLine[] {
  const needle = query.trim().toLowerCase();
  return lines.filter((line) => filters[line.level] !== false && (!needle || line.lower.includes(needle)));
}

/** A Docker UTC timestamp as the server-side viewer shows it, in the server's time zone: 2025-Dec-04 11:48:39. */
export function createTimestampFormatter(timeZone: string | null | undefined): (ts: string) => string {
  let formatter: Intl.DateTimeFormat;
  const options: Intl.DateTimeFormatOptions = { year: "numeric", month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: timeZone || "UTC" });
  } catch {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" });
  }
  return (ts) => {
    const date = new Date(ts.slice(0, 19) + "Z");
    if (Number.isNaN(date.getTime())) return "";
    const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
  };
}

/** The component's visibleText(): the lines as saved, with their time when shown and their source when several. */
export function visibleText(lines: LogLine[], withTime: boolean, format: (ts: string) => string): string {
  const showSource = new Set(lines.map((l) => l.source).filter(Boolean)).size > 1;
  return lines
    .map((line) => {
      const body = withTime && line.ts ? `${format(line.ts)} ${line.text}` : line.text;
      return showSource && line.source ? `${line.source} | ${body}` : body;
    })
    .join("\n");
}

/** Keeps the newest MAX_CLIENT_LOG_LINES lines. */
export const capLines = (lines: LogLine[]): LogLine[] => (lines.length > MAX_CLIENT_LOG_LINES ? lines.slice(lines.length - MAX_CLIENT_LOG_LINES) : lines);
