// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListServers,GetServer,GetServerDomains,GetServerResources,
// ListDestinations,GetDestination,GetServerMetrics}.php and app/Services/SentinelMetricsClient.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-servers): the server and destination read tools. Each runs in the org's transaction
// (ResolvesTeam's team scope); a server is one not deleted (SoftDeletes), a destination one whose server is the org's.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { ApiRow } from "@saas/db/deploy";
import { laravelDate, phpJsonEncode } from "@saas/contracts/coolify-api";
import { actionsForServer, paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf, type Rows } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { nestedServer } from "../../api-v1/applications.js";
import { definedResources, resourceStatus } from "../../api-v1/servers.js";
import { readSentinelBatch } from "../../servers/settings.js";
import { bucketMs, seriesRows, summaryOf, type FleetRange } from "../../servers/fleet-metrics.js";
import type { Point } from "../../servers/sentinel-metrics.js";
import type { NativeTool } from "../native.js";

const STANDALONE_DOCKER = "App\\Models\\StandaloneDocker";
const SWARM_DOCKER = "App\\Models\\SwarmDocker";

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const isUuid = (v: unknown): v is string => typeof v === "string" && v !== "";
/** A PHP value as json_decode(json_encode()) gives it back: what respond() then encodes. */
const plain = (v: Parameters<typeof phpJsonEncode>[0]): Record<string, unknown> => JSON.parse(phpJsonEncode(v)) as Record<string, unknown>;

/** A timestamp column's text (no zone: UTC, as the database stores it) as Carbon's JSON: 2026-01-01T00:00:00.000000Z. */
export function utcDate(text: unknown): string | null {
  if (typeof text !== "string" || text === "") return null;
  const iso = text.replace(" ", "T");
  return laravelDate(/[+-]\d\d(:?\d\d)?$|Z$/.test(iso) ? iso : `${iso}Z`);
}

/** Server::whereTeamId($teamId)->whereUuid($uuid)->first() */
async function serverRow(rows: Rows, uuid: string): Promise<ApiRow | null> {
  return (await rows("servers", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0] ?? null;
}

// ── list_servers ─────────────────────────────────────────────────────────────

/** ListServers::handle() */
export const listServers: NativeTool = async (tx, _c, args) => {
  const reachable = args.reachable;
  let filter: boolean | null = null;
  if (reachable !== undefined && reachable !== null) {
    if (typeof reachable === "boolean") filter = reachable;
    else if (typeof reachable === "string" && ["true", "false", "1", "0"].includes(reachable.toLowerCase())) filter = ["true", "1"].includes(reachable.toLowerCase());
    else return fail("reachable must be true or false.");
  }
  const page = paginationArgs(args);
  // whereHas('settings', is_reachable = …): a server with settings whose flag is that value.
  const where = `s.deleted_at IS NULL${filter === null ? "" : " AND EXISTS (SELECT 1 FROM deploy.server_settings f WHERE f.server_id = s.id AND f.is_reachable = $1)"}`;
  const params = filter === null ? [] : [filter];
  const total = Number((await tx.execute<{ n: string }>(`SELECT count(*) AS n FROM deploy.servers s WHERE ${where}`, params)).rows[0]!.n);
  const rows = (
    await tx.execute<{ uuid: string; name: string; ip: string; is_reachable: boolean | null; is_usable: boolean | null }>(
      `SELECT s.uuid, s.name, s.ip, ss.is_reachable, ss.is_usable FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
        WHERE ${where} ORDER BY s.name, s.id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, page.per_page, page.offset],
    )
  ).rows;
  const data = rows.map((s) => ({ uuid: s.uuid, name: s.name, ip: s.ip, is_reachable: s.is_reachable ?? null, is_usable: s.is_usable ?? null }));
  const extra = filter === null ? {} : { reachable: filter ? "true" : "false" };
  return { ok: true, data, pagination: paginationMeta("list_servers", page, total, extra) };
};

// ── get_server ───────────────────────────────────────────────────────────────

/** GetServer::handle(): the server's toArray() with its settings, scrubbed, and three of the settings' values. */
export const getServer: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const rows = rowsOf(tx);
  const server = await serverRow(rows, uuid);
  if (!server) return fail(`Server [${uuid}] not found.`, { resource_uuid: uuid });
  const settings = (await rows("server_settings", "t.server_id = $1", [rowValue(server, "id")]))[0];
  // toArray() makes no hidden column visible, whatever the token may read.
  const data = scrubSensitive(plain(nestedServer({ canReadSensitive: false, orgPublicId: c.orgPublicId }, server, settings)));
  data.is_reachable = settings ? (rowValue(settings, "is_reachable") ?? null) : null;
  data.is_usable = settings ? (rowValue(settings, "is_usable") ?? null) : null;
  data.connection_timeout = settings ? (rowValue(settings, "connection_timeout") ?? null) : null;
  return { ok: true, data, actions: actionsForServer(uuid), context: { resource_uuid: uuid } };
};

// ── get_server_domains ───────────────────────────────────────────────────────

/** domainHostWithoutPort(): "[2a01:4f8::1]:8080" gives "[2a01:4f8::1]", "example.com:3000" gives "example.com". */
export function domainHostWithoutPort(fqdn: string): string {
  const authority = fqdn.replaceAll("http://", "").replaceAll("https://", "").split("/")[0]!;
  if (authority.startsWith("[") && authority.includes("]")) return authority.slice(0, authority.indexOf("]") + 1);
  return authority.split(":")[0]!;
}

/** GetServerDomains::handle(): the org's applications whose destination is one of the server's, with their hosts. */
export const getServerDomains: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const server = await serverRow(rowsOf(tx), uuid);
  if (!server) return fail(`Server [${uuid}] not found.`, { resource_uuid: uuid });
  const apps = (
    await tx.execute<{ uuid: string; name: string; fqdn: string | null }>(
      `SELECT a.uuid, a.name, a.fqdn FROM deploy.applications a
        WHERE a.deleted_at IS NULL AND (
          (a.destination_type = $2 AND a.destination_id IN (SELECT d.id FROM deploy.standalone_dockers d WHERE d.server_id = $1))
          OR (a.destination_type = $3 AND a.destination_id IN (SELECT d.id FROM deploy.swarm_dockers d WHERE d.server_id = $1)))
        ORDER BY a.id`,
      [rowValue(server, "id"), STANDALONE_DOCKER, SWARM_DOCKER],
    )
  ).rows;
  const domains = apps.flatMap((a) => {
    const hosts = String(a.fqdn ?? "")
      .split(",")
      .map(domainHostWithoutPort)
      .filter((h) => h !== "");
    return hosts.length ? [{ resource_type: "application", resource_uuid: a.uuid, resource_name: a.name, domains: hosts }] : [];
  });
  return { ok: true, data: { server_uuid: uuid, domains }, context: { resource_uuid: uuid } };
};

// ── get_server_resources ─────────────────────────────────────────────────────

/** GetServerResources::handle(): definedResources(), each with its type() and status accessor. */
export const getServerResources: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const rows = rowsOf(tx);
  const server = await serverRow(rows, uuid);
  if (!server) return fail(`Server [${uuid}] not found.`, { resource_uuid: uuid });
  const resources = [];
  for (const r of await definedResources(rows, server)) {
    resources.push(
      scrubSensitive({
        uuid: rowValue(r.row, "uuid"),
        name: rowValue(r.row, "name"),
        type: r.type,
        status: await resourceStatus(rows, r),
        created_at: utcDate(rowValue(r.row, "created_at")),
        updated_at: utcDate(rowValue(r.row, "updated_at")),
      }),
    );
  }
  return { ok: true, data: { server_uuid: uuid, resources }, context: { resource_uuid: uuid } };
};

// ── destinations ─────────────────────────────────────────────────────────────

interface DestinationRow extends Record<string, unknown> {
  uuid: string;
  name: string;
  network: string;
  server_uuid: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** StandaloneDocker / SwarmDocker::with('server:id,uuid')->whereHas('server', team): the org's, in id order. */
async function destinations(tx: SqlExecutor, table: "standalone_dockers" | "swarm_dockers", where = "", params: unknown[] = []): Promise<DestinationRow[]> {
  return (
    await tx.execute<DestinationRow>(
      `SELECT d.uuid, d.name, d.network, s.uuid AS server_uuid, d.created_at::text AS created_at, d.updated_at::text AS updated_at
         FROM deploy.${table} d JOIN deploy.servers s ON s.id = d.server_id AND s.deleted_at IS NULL${where ? ` WHERE ${where}` : ""} ORDER BY d.id`,
      params,
    )
  ).rows;
}

const summaryOfDestination = (d: DestinationRow, type: "standalone" | "swarm") => ({ uuid: d.uuid, name: d.name, network: d.network, type, server_uuid: d.server_uuid });

/** ListDestinations::handle() */
export const listDestinations: NativeTool = async (tx, _c, args) => {
  const serverUuid = args.server_uuid;
  let serverId: unknown = null;
  if (serverUuid !== undefined && serverUuid !== null) {
    if (!isUuid(serverUuid)) return fail("server_uuid must be a non-empty string.");
    const server = await serverRow(rowsOf(tx), serverUuid);
    if (!server) return fail(`Server [${serverUuid}] not found.`, { resource_uuid: serverUuid });
    serverId = rowValue(server, "id");
  }
  const where = serverId === null ? "" : "d.server_id = $1";
  const params = serverId === null ? [] : [serverId];
  const all = [
    ...(await destinations(tx, "standalone_dockers", where, params)).map((d) => summaryOfDestination(d, "standalone")),
    ...(await destinations(tx, "swarm_dockers", where, params)).map((d) => summaryOfDestination(d, "swarm")),
  ];
  const page = paginationArgs(args);
  // array_filter(): a falsy server_uuid ("0") is left out.
  const extra = typeof serverUuid === "string" && serverUuid !== "0" ? { server_uuid: serverUuid } : {};
  return { ok: true, data: all.slice(page.offset, page.offset + page.per_page), pagination: paginationMeta("list_destinations", page, all.length, extra) };
};

/** GetDestination::handle(): a standalone destination first, else a swarm one. */
export const getDestination: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const standalone = (await destinations(tx, "standalone_dockers", "d.uuid = $1", [uuid]))[0];
  const found = standalone ? { d: standalone, type: "standalone" as const } : ((d) => (d ? { d, type: "swarm" as const } : null))((await destinations(tx, "swarm_dockers", "d.uuid = $1", [uuid]))[0]);
  if (!found) return fail(`Destination [${uuid}] not found.`, { resource_uuid: uuid });
  return {
    ok: true,
    data: { ...summaryOfDestination(found.d, found.type), created_at: utcDate(found.d.created_at), updated_at: utcDate(found.d.updated_at) },
    context: { resource_uuid: uuid },
  };
};

// ── get_server_metrics ───────────────────────────────────────────────────────

const DEFAULT_MINUTES = 60;
const MAX_MINUTES = 43200;

/** filter_var($v, FILTER_VALIDATE_INT): the integer, or false. */
export function filterValidateInt(v: unknown): number | false {
  if (typeof v === "boolean") return v ? 1 : false;
  if (typeof v === "number") return Number.isSafeInteger(v) ? v : false;
  if (typeof v !== "string") return false;
  const t = v.replace(/^[ \t\n\r\v]+|[ \t\n\r\v]+$/g, "");
  if (!/^[+-]?(0|[1-9]\d*)$/.test(t)) return false;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : false;
}

/** recent(): the points at or after `sinceMs`. */
const recent = (points: Point[], sinceMs: number): Point[] => points.filter((p) => Math.trunc(p[0] ?? 0) >= sinceMs);

/**
 * GetServerMetrics::handle(). SentinelMetricsClient's summary and histories are read in its one batch over SSH
 * (readSentinelBatch(), as the Metrics page reads them); an answer the batch did not give is Coolify's safely() null.
 */
export const getServerMetrics: NativeTool = async (tx, c, args) => {
  const uuid = args.server_uuid;
  if (!isUuid(uuid)) return fail("server_uuid argument is required.");
  const asked = filterValidateInt(args.minutes === undefined ? DEFAULT_MINUTES : args.minutes);
  if (asked === false || asked < 1) return fail("minutes must be a positive integer.");
  const minutes = Math.min(asked, MAX_MINUTES);
  const rows = rowsOf(tx);
  const server = await serverRow(rows, uuid);
  if (!server) return fail(`Server [${uuid}] not found.`, { resource_uuid: uuid });
  const settings = (await rows("server_settings", "t.server_id = $1", [rowValue(server, "id")]))[0];
  if (!settings || rowValue(settings, "is_metrics_enabled") !== true) {
    return fail("Metrics are not enabled for this server. Enable Sentinel metrics in the server settings first.", { resource_uuid: uuid });
  }
  const range: FleetRange = minutes <= 1440 ? "24h" : minutes <= 10080 ? "7d" : "30d";
  const now = c.now();
  const sinceMs = now.getTime() - minutes * 60_000;
  const batch = await readSentinelBatch(c.serverSettings(tx), uuid, range, now);
  const answers = batch?.output == null ? [] : batch.output.split("\x1e");
  if (answers.length !== 7) answers.length = 0;
  const [summaryAnswer, , cpu, memory, disk, load, network] = answers;
  const summary = summaryOf(summaryAnswer);
  const data = {
    server_uuid: uuid,
    server_name: rowValue(server, "name"),
    online: summary !== null,
    minutes,
    bucket_seconds: Math.trunc(bucketMs(range) / 1000),
    current:
      summary === null
        ? null
        : {
            cpu_percent: summary.cpu,
            memory_used_bytes: summary.memUsed,
            memory_total_bytes: summary.memTotal,
            disk_used_bytes: summary.diskUsed,
            disk_total_bytes: summary.diskTotal,
            disk_used_percent: summary.diskPercent,
            load1: summary.load1,
            network_rx_bytes_per_sec: summary.netRx,
            network_tx_bytes_per_sec: summary.netTx,
          },
    series: {
      cpu_percent: recent(seriesRows(cpu, "percent", range), sinceMs),
      memory_used_bytes: recent(seriesRows(memory, "used", range), sinceMs),
      disk_used_percent: recent(seriesRows(disk, "usedPercent", range, true), sinceMs),
      load1: recent(seriesRows(load, "load1", range), sinceMs),
      network_rx_bytes_per_sec: recent(seriesRows(network, "rxBytesPerSec", range), sinceMs),
      network_tx_bytes_per_sec: recent(seriesRows(network, "txBytesPerSec", range), sinceMs),
    },
    series_format: "[timestamp_ms, value] pairs, averaged per bucket",
  };
  return { ok: true, data, context: { resource_uuid: uuid, minutes } };
};

export const SERVER_TOOLS: Record<string, NativeTool> = {
  list_servers: listServers,
  get_server: getServer,
  get_server_domains: getServerDomains,
  get_server_resources: getServerResources,
  list_destinations: listDestinations,
  get_destination: getDestination,
  get_server_metrics: getServerMetrics,
};
