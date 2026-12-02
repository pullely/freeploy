// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Shared/GetLogs.php (getLogs, copyLogs, downloadAllLogs,
// mergedLogs, dockerSince, joinMergedLines, stripDockerTimestamp, authorizedSources, sinceOptions, resolveLogTail,
// logCommand, runLogCommand, executeLogCommand, boundedLogCommand), bootstrap/helpers/shared.php
// (sanitizeLogsForExport) and bootstrap/helpers/remoteProcess.php (remoteCommandWithTimeout) (Apache-2.0), modified.
//
// The log viewer of the runtime Logs page (DP-172): `docker logs` (or `docker service logs` on Swarm) of one container,
// or of every container of one service merged by timestamp, bounded in bytes on the server. What is shown is the raw
// output; what is copied or downloaded is redacted with the resource's secrets (sanitizeLogsForExport()).
//
// Not Coolify's: a download of every line is bounded at 10 MB, not 50 MB (a Worker holds the whole answer in memory);
// commands run as the server's user (the sudo prefixes of a non-root user are not ported, as in the other SSH paths).
import { redactSensitiveText, remoteCommandWithTimeout, sanitize_utf8_text } from "../helpers/remote-process.js";
import { phpCompareNames } from "../projects/clone-me.js";
import { removeAnsiColors } from "../servers/container-logs.js";
import type { LogRedactionSecrets } from "../deployments/runtime-env.js";
import { isValidContainerName, type LogSource } from "./targets.js";

export const MAX_LOG_LINES = 50000;
export const MAX_DISPLAY_SIZE_BYTES = 5 * 1024 * 1024;
/** Coolify's is 50 MB. */
export const MAX_DOWNLOAD_SIZE_BYTES = 10 * 1024 * 1024;
const DISPLAY_LABEL = "5MB";
const DOWNLOAD_LABEL = "10MB";

/** A Docker log timestamp `--since` accepts, e.g. 2026-09-28T10:15:30.123456789Z. */
export const DOCKER_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;

export const GET_LOGS_MESSAGES = {
  unauthorized: "Unauthorized.",
  invalidContainer: "Invalid container name.",
} as const;

/** A server the resource runs on, as the viewer may read it. */
export interface LogServerRef {
  uuid: string;
  name: string;
  functional: boolean;
  swarm: boolean;
}

/** Runs one command on a server and gives back its stdout (the command merges stderr into it). */
export type LogCommandRunner = (server: LogServerRef, command: string) => Promise<string>;

/** What the viewer asks for: GetLogs' locked properties and the call's arguments. */
export interface LogRequest {
  /** The single container ($container on $server) — the primary source. */
  server: string;
  container: string;
  /** Every container of one service; empty keeps the single-container command. */
  sources: LogSource[];
  /** $numberOfLines: -1 for every line. */
  lines: number | null;
  showTimeStamps: boolean;
  /** getLogs($since): a timestamp, or one per source label. */
  since?: unknown;
}

const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).length;


/** resolveLogTail(): "all" for -1, 1000 for nothing or less than one, at most MAX_LOG_LINES. */
export function resolveLogTail(lines: number | null): number | "all" {
  if (lines === -1) return "all";
  if (lines === null || !Number.isFinite(lines) || lines <= 0) return 1000;
  return Math.min(Math.trunc(lines), MAX_LOG_LINES);
}

/** sinceOptions(): `--since` with `-n`, so dockerd reads from the end of the file. */
export const sinceOptions = (since: string): string => `--since ${since} -n ${MAX_LOG_LINES} -t`;

/** logCommand(): `docker logs` (`docker service logs` on Swarm) with the options, under a 30 s timeout. */
export function logCommand(options: string, server: Pick<LogServerRef, "swarm">, container: string): string {
  const trimmed = options.trim();
  const opts = trimmed === "" ? "" : `${trimmed} `;
  return remoteCommandWithTimeout(server.swarm ? `docker service logs ${opts}${container}` : `docker logs ${opts}${container}`, 30);
}

/** boundedLogCommand(): the output capped at one byte over the limit, so that byte means truncation. */
export const boundedLogCommand = (command: string, maxBytes: number): string => `(${command}) 2>&1 | head -c ${maxBytes + 1}`;

/** mb_strcut($text, 0, $bytes, 'UTF-8'): the longest prefix of whole characters within the bytes. */
function cutBytes(text: string, bytes: number): string {
  const encoded = encoder.encode(text);
  if (encoded.length <= bytes) return text;
  let end = bytes;
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.subarray(0, end));
}

const rtrimNewlines = (s: string): string => s.replace(/\n+$/, "");

/** executeLogCommand(): the output, cut at the limit, without colours, invalid UTF-8 or trailing newlines. */
export async function executeLogCommand(run: LogCommandRunner, server: LogServerRef, command: string, maxBytes: number): Promise<{ logs: string; truncated: boolean }> {
  const output = await run(server, boundedLogCommand(command, maxBytes));
  const truncated = byteLength(output) > maxBytes;
  const logs = rtrimNewlines(sanitize_utf8_text(removeAnsiColors(truncated ? cutBytes(output, maxBytes) : output)));
  return { logs, truncated };
}

/** The first space-separated word (explode(' ', $line)[0]). */
const firstWord = (line: string): string => {
  const i = line.indexOf(" ");
  return i < 0 ? line : line.slice(0, i);
};

/** runLogCommand(): one container's output; timestamped lines sorted back into order (stdout and stderr interleave). */
async function runLogCommand(run: LogCommandRunner, server: LogServerRef, command: string, maxBytes: number, label: string, timestamped: boolean): Promise<string> {
  const fetched = await executeLogCommand(run, server, command, maxBytes);
  let logs = fetched.logs;
  if (timestamped) logs = logs.split("\n").sort((a, b) => phpCompareNames(firstWord(a), firstWord(b))).join("\n");
  if (fetched.truncated) logs += `\n\n[... Output truncated at ${label} limit ...]`;
  return logs;
}

/** stripDockerTimestamp() */
export function stripDockerTimestamp(line: string): string {
  const m = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z ([\s\S]*)$/.exec(line);
  return m ? m[1]! : line;
}

/** joinMergedLines(): every source's lines by timestamp (then label), each prefixed with its label. */
export function joinMergedLines(groups: Array<{ label: string; logs: string }>, stripTimestamp: boolean, exported: boolean): string {
  const rows: Array<{ timestamp: string; label: string; line: string }> = [];
  for (const group of groups) {
    if (group.logs === "") continue;
    for (const line of group.logs.split("\n")) {
      if (line.trim() === "") continue;
      rows.push({ timestamp: firstWord(line), label: group.label, line });
    }
  }
  rows.sort((l, r) => phpCompareNames(l.timestamp, r.timestamp) || (l.label < r.label ? -1 : l.label > r.label ? 1 : 0));
  return rows
    .map((row) => {
      const text = stripTimestamp ? stripDockerTimestamp(row.line) : row.line;
      return exported ? `${row.label} | ${text}` : `${row.label}\t${text}`;
    })
    .join("\n");
}

/**
 * authorizedSources(): each source on one of the resource's servers, with a safe container name and a unique label
 * without a tab or newline; null when any is not (the whole read is refused). A source on a server that is not
 * functional is left out.
 */
export function authorizedSources(sources: unknown, servers: LogServerRef[]): Array<{ server: LogServerRef; container: string; label: string }> | null {
  if (!Array.isArray(sources)) return null;
  const resolved: Array<{ server: LogServerRef; container: string; label: string }> = [];
  const labels = new Set<string>();
  for (const source of sources) {
    if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
    const s = source as Record<string, unknown>;
    const uuid = typeof s.server === "string" ? s.server : "";
    const container = typeof s.container === "string" ? s.container : "";
    const label = typeof s.label === "string" ? s.label : "";
    if (label === "" || label.includes("\t") || label.includes("\n") || labels.has(label)) return null;
    const server = servers.find((x) => x.uuid === uuid);
    if (!server) return null;
    if (!isValidContainerName(container)) return null;
    if (!server.functional) continue;
    labels.add(label);
    resolved.push({ server, container, label });
  }
  return resolved;
}

function dockerSince(since: unknown, label: string): string | null {
  if (since === null || typeof since !== "object" || Array.isArray(since)) return null;
  const value = (since as Record<string, unknown>)[label];
  return typeof value === "string" && DOCKER_TIMESTAMP_PATTERN.test(value) ? value : null;
}

interface MergedOptions {
  since: unknown;
  maxBytes: number;
  label: string;
  exported: boolean;
  all?: boolean;
  stripTimestamps?: boolean;
}

/** mergedLogs(): every source read, then one timestamp-ordered stream, bounded as one answer. */
async function mergedLogs(run: LogCommandRunner, request: LogRequest, servers: LogServerRef[], o: MergedOptions): Promise<string> {
  const sources = authorizedSources(request.sources, servers);
  if (sources === null) return o.exported ? "" : GET_LOGS_MESSAGES.unauthorized;
  if (sources.length === 0) return "";
  const tail = resolveLogTail(request.lines);
  const groups: Array<{ label: string; logs: string }> = [];
  let truncated = false;
  for (const source of sources) {
    const sinceValue = dockerSince(o.since, source.label);
    const options = o.all ? "-t" : sinceValue !== null ? sinceOptions(sinceValue) : `-n ${tail} -t`;
    const fetched = await executeLogCommand(run, source.server, logCommand(options, source.server, source.container), o.maxBytes);
    truncated ||= fetched.truncated;
    groups.push({ label: source.label, logs: fetched.logs });
  }
  const strip = o.stripTimestamps ?? (o.exported && !request.showTimeStamps);
  let merged = joinMergedLines(groups, strip, o.exported);
  if (byteLength(merged) > o.maxBytes) {
    merged = rtrimNewlines(cutBytes(merged, o.maxBytes));
    truncated = true;
  }
  if (truncated && merged !== "") merged += `\n\n[... Output truncated at ${o.label} limit ...]`;
  return merged;
}

/** The single container's server when it may be read: one of the resource's, functional, with a safe name. */
function singleContainer(request: LogRequest, servers: LogServerRef[]): { server: LogServerRef; denial: string } | { server: null; denial: string } {
  const server = servers.find((s) => s.uuid === request.server);
  if (!server) return { server: null, denial: GET_LOGS_MESSAGES.unauthorized };
  if (!server.functional || !request.container) return { server: null, denial: "" };
  if (!isValidContainerName(request.container)) return { server: null, denial: GET_LOGS_MESSAGES.invalidContainer };
  return { server, denial: "" };
}

/** getLogs($since): what the viewer shows — timestamped, not redacted. */
export async function getLogs(run: LogCommandRunner, request: LogRequest, servers: LogServerRef[]): Promise<string> {
  if (request.sources.length > 0) {
    const since = request.since !== null && typeof request.since === "object" && !Array.isArray(request.since) ? request.since : null;
    return mergedLogs(run, request, servers, { since, maxBytes: MAX_DISPLAY_SIZE_BYTES, label: DISPLAY_LABEL, exported: false });
  }
  const single = singleContainer(request, servers);
  if (!single.server) return single.denial;
  const options = typeof request.since === "string" && DOCKER_TIMESTAMP_PATTERN.test(request.since) ? sinceOptions(request.since) : `-n ${resolveLogTail(request.lines)} -t`;
  return runLogCommand(run, single.server, logCommand(options, single.server, request.container), MAX_DISPLAY_SIZE_BYTES, DISPLAY_LABEL, true);
}

/** copyLogs(): the shown lines (timestamps only when shown), redacted — what the Download button saves. */
export async function copyLogs(run: LogCommandRunner, request: LogRequest, servers: LogServerRef[], secrets: LogRedactionSecrets): Promise<string> {
  if (request.sources.length > 0) {
    const merged = await mergedLogs(run, request, servers, { since: null, maxBytes: MAX_DISPLAY_SIZE_BYTES, label: DISPLAY_LABEL, exported: false, stripTimestamps: !request.showTimeStamps });
    return redactSensitiveText(merged, secrets.known, secrets.locked);
  }
  const single = singleContainer(request, servers);
  if (!single.server) return "";
  const options = `-n ${resolveLogTail(request.lines)}${request.showTimeStamps ? " -t" : ""}`;
  const logs = await runLogCommand(run, single.server, logCommand(options, single.server, request.container), MAX_DISPLAY_SIZE_BYTES, DISPLAY_LABEL, request.showTimeStamps);
  return redactSensitiveText(logs, secrets.known, secrets.locked);
}

/** downloadAllLogs(): every line, redacted. */
export async function downloadAllLogs(run: LogCommandRunner, request: LogRequest, servers: LogServerRef[], secrets: LogRedactionSecrets): Promise<string> {
  if (request.sources.length > 0) {
    const merged = await mergedLogs(run, request, servers, { since: null, maxBytes: MAX_DOWNLOAD_SIZE_BYTES, label: DOWNLOAD_LABEL, exported: true, all: true });
    return redactSensitiveText(merged, secrets.known, secrets.locked);
  }
  const single = singleContainer(request, servers);
  if (!single.server) return "";
  const command = logCommand(request.showTimeStamps ? "-t" : "", single.server, request.container);
  const logs = await runLogCommand(run, single.server, command, MAX_DOWNLOAD_SIZE_BYTES, DOWNLOAD_LABEL, request.showTimeStamps);
  return redactSensitiveText(logs, secrets.known, secrets.locked);
}
