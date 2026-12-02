// Derived from coollabsio/coolify@91b7e3e:app/Support/RuntimeLogTargets.php and app/Support/ValidationPatterns.php
// (isValidContainerName) (Apache-2.0), modified.
//
// The runtime Logs page's choice of what to show (DP-172): every container of the resource, on every server it runs
// on, grouped into a deployment (production, then pull requests from newest to oldest; an application only) and a
// service (one stream: all its containers, merged by timestamp). Pure: the containers come from `docker ps` on each
// server (page.ts).
import { CONTAINER_NAME_PATTERN } from "../applications/validation.js";
import { headline } from "../services/catalogue-build.js";
import { dockerLabels, type DockerContainer } from "../servers/container-logs.js";

export type { DockerContainer };

/** ValidationPatterns::isValidContainerName() */
export const isValidContainerName = (name: string): boolean => CONTAINER_NAME_PATTERN.test(name);

/** One server of the page: its uuid, name and the containers `docker ps` listed there. */
export interface LogServer {
  uuid: string;
  name: string;
  containers: DockerContainer[];
}

export interface LogOption {
  value: string;
  label: string;
  /** success | warning | error */
  dot: string;
  state?: string;
  description?: string;
}

export interface LogSource {
  /** The server's uuid. */
  server: string;
  container: string;
  label: string;
}

export interface LogTargets {
  deployments: LogOption[];
  services: LogOption[];
  deployment: string;
  service: string;
  sources: LogSource[];
  streamKey: string;
}

interface Container {
  name: string;
  key: string;
  state: string;
  deployment: string;
  server: string;
  serverName: string;
  serverIndex: number;
}

const EMPTY: LogTargets = { deployments: [], services: [], deployment: "0", service: "", sources: [], streamKey: "" };

/** Str::beforeLast($value, '-'): the whole value when it has no "-". */
const beforeLastDash = (value: string): string => (value.includes("-") ? value.slice(0, value.lastIndexOf("-")) : value);

function serviceKey(containerName: string, labels: Map<string, string>): string {
  const compose = (labels.get("com.docker.compose.service") ?? "").trim();
  if (compose !== "") return compose;
  const name = (labels.get("coolify.name") ?? "").trim();
  if (name !== "") return name;
  const title = headline(beforeLastDash(containerName));
  return title !== "" ? title : containerName;
}

/** RuntimeLogTargets::normalizeDeployment(): a pull request id, or "0" for production. */
export function normalizeDeployment(deployment: string): string {
  if (deployment === "" || !/^\d+$/.test(deployment) || Number(deployment) === 0) return "0";
  return String(Number.parseInt(deployment, 10));
}

function containersOf(servers: LogServer[], groupDeployments: boolean): Container[] {
  const out: Container[] = [];
  servers.forEach((server, index) => {
    for (const container of server.containers) {
      if (container === null || typeof container !== "object") continue;
      const name = container.Names === undefined || container.Names === null ? "" : String(container.Names);
      if (!isValidContainerName(name)) continue;
      const labels = dockerLabels(container.Labels);
      const state = String(container.State === undefined ? "running" : (container.State ?? "")).trim().toLowerCase();
      out.push({
        name,
        key: serviceKey(name, labels),
        state: state !== "" ? state : "running",
        deployment: groupDeployments ? normalizeDeployment(labels.get("coolify.pullRequestId") ?? "") : "0",
        server: server.uuid,
        serverName: server.name,
        serverIndex: index,
      });
    }
  });
  return out;
}

/** PHP's strcasecmp(): ASCII case folding, byte order. */
export function strcasecmp(a: string, b: string): number {
  const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const x = fold(a);
  const y = fold(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

const strcmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const LIVE = ["running", "starting", "restarting", "degraded"];

function serviceDot(states: string[]): string {
  const allRunning = states.every((s) => s === "running");
  const anyLive = states.some((s) => LIVE.includes(s));
  if (allRunning) return "success";
  if (!anyLive) return "error";
  return "warning";
}

function serviceStateLabel(states: string[]): string | null {
  const problems: string[] = [];
  let anyLive = false;
  for (const raw of states) {
    const state = raw.toLowerCase();
    if (LIVE.includes(state)) anyLive = true;
    if (state !== "running" && !problems.includes(state)) problems.push(state);
  }
  if (problems.length === 0) return null;
  if (problems.length === 1 && problems[0] === "starting") return "Starting";
  if (problems.length === 1 && problems[0] === "restarting") return "Restarting";
  if (problems.length === 1 && problems[0] === "degraded") return "Degraded";
  if (!anyLive) return "Stopped";
  return "Degraded";
}

function statusOption(value: string, label: string, states: string[]): LogOption {
  const option: LogOption = { value, label, dot: serviceDot(states) };
  const state = serviceStateLabel(states);
  if (state !== null) option.state = state;
  return option;
}

function sourceLabel(container: Container, multipleServers: boolean, onServer: number, total: number): string {
  if (total < 2) return container.name;
  const parts: string[] = [];
  if (multipleServers) {
    const name = container.serverName.trim();
    parts.push(name !== "" ? name : container.server);
  }
  if (onServer > 1 || !multipleServers) parts.push(container.name);
  return parts.join(" ");
}

function countValues(values: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return counts;
}

function uniqueLabels(sources: LogSource[]): LogSource[] {
  let counts = countValues(sources.map((s) => s.label));
  for (const source of sources) {
    if ((counts.get(source.label) ?? 0) < 2) continue;
    if (!source.label.includes(source.container)) source.label = `${source.label} ${source.container}`.trim();
  }
  counts = countValues(sources.map((s) => s.label));
  for (const source of sources) {
    if ((counts.get(source.label) ?? 0) < 2) continue;
    source.label = `${source.label} ${source.server.slice(0, 8)}`;
  }
  return sources;
}

function sourcesFor(containers: Container[]): LogSource[] {
  const sorted = [...containers].sort((a, b) => a.serverIndex - b.serverIndex || strcmp(a.name, b.name));
  const serverCounts = countValues(sorted.map((c) => c.server));
  const multipleServers = serverCounts.size > 1;
  return uniqueLabels(sorted.map((c) => ({ server: c.server, container: c.name, label: sourceLabel(c, multipleServers, serverCounts.get(c.server)!, sorted.length) })));
}

/**
 * RuntimeLogTargets::select(): the deployments and services to choose from, the chosen ones (`deployment`, `service`:
 * what the page's query asks for when it exists), and the chosen service's sources.
 */
export function selectLogTargets(servers: LogServer[], deployment: string, service: string, groupDeployments: boolean): LogTargets {
  const containers = containersOf(servers, groupDeployments);
  if (containers.length === 0) return { ...EMPTY };
  let deploymentIds: string[] = [];
  if (groupDeployments) {
    deploymentIds = [...new Set(containers.map((c) => c.deployment))].sort((l, r) => (l === "0" ? -1 : r === "0" ? 1 : Number(r) - Number(l)));
  }
  const preferred = normalizeDeployment(deployment);
  const chosenDeployment = groupDeployments ? (deploymentIds.includes(preferred) ? preferred : deploymentIds.includes("0") ? "0" : (deploymentIds[0] ?? "0")) : "0";
  const visible = containers.filter((c) => c.deployment === chosenDeployment);
  if (visible.length === 0) return { ...EMPTY };

  const groups = new Map<string, Container[]>();
  for (const c of visible) groups.set(c.key, [...(groups.get(c.key) ?? []), c]);
  const keys = [...groups.keys()].sort(strcasecmp);
  let chosenKey: string | undefined = service !== "" && groups.has(service) ? service : undefined;
  chosenKey ??= keys.find((k) => groups.get(k)!.some((c) => c.state === "running")) ?? keys[0]!;
  const sources = sourcesFor(groups.get(chosenKey)!);
  return {
    deployments: groupDeployments
      ? deploymentIds.map((id) => statusOption(id, id === "0" ? "Production" : `PR #${id}`, containers.filter((c) => c.deployment === id).map((c) => c.state)))
      : [],
    services: keys.map((key) => {
      const members = groups.get(key)!;
      const option = statusOption(key, key, members.map((c) => c.state));
      if (members.length > 1) option.description = `${members.length} containers`;
      return option;
    }),
    deployment: chosenDeployment,
    service: groups.size > 1 ? chosenKey : "",
    sources,
    streamKey: sources.map((s) => `${s.server}:${s.container}`).join("|"),
  };
}
