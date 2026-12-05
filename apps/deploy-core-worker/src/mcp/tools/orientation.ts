// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{GetInfrastructureOverview,SearchResources,
// ListUnhealthyResources}.php, app/Mcp/Resources/InfrastructureOverviewResource.php and
// app/Mcp/Concerns/{McpStatusFilters,ResolvesTeam}.php (Apache-2.0), modified.
//
// The orientation tools: what the team has and what looks broken. visibleServers() is every server of the team — a
// Freeploy token always covers the whole team (AccessResolver::coversWholeTeam). Soft-deleted rows are left out where
// the model uses SoftDeletes.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { DATABASE_ENGINES, DATABASE_TABLES } from "@saas/db/deploy";
import { COOLIFY_API } from "@saas/contracts/coolify-api";
import { paginationArgs, paginationMeta, phpInt, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { serviceStatusOf } from "../../api-v1/services.js";
import type { NativeTool } from "../native.js";

/** McpStatusFilters::scopeNotHealthyRunning() as a SQL predicate on `col`. */
export const notHealthyRunning = (col: string): string =>
  `(${col} IS NULL OR ${col} = '' OR LOWER(${col}) NOT LIKE 'running%' OR LOWER(${col}) LIKE '%unhealthy%' OR LOWER(${col}) LIKE '%degraded%' OR LOWER(${col}) LIKE '%restarting%')`;

/** McpStatusFilters::looksHealthy() */
export function looksHealthy(status: string | null | undefined): boolean {
  if (status === null || status === undefined || status.trim() === "") return false;
  const s = status.toLowerCase();
  if (s.includes("unhealthy") || s.includes("degraded") || s.includes("exited") || s.includes("restarting")) return false;
  return s.startsWith("running");
}

/** FILTER_VALIDATE_BOOLEAN */
const filterBool = (v: unknown): boolean =>
  v === true || (typeof v === "number" && v === 1) || (typeof v === "string" && ["1", "true", "on", "yes"].includes(v.trim().toLowerCase()));

/** PHP 8's strtolower(): ASCII only. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
/** strcasecmp($a, $b) === 0 */
const sameAscii = (a: string, b: string): boolean => asciiLower(a) === asciiLower(b);

async function countOf(tx: SqlExecutor, sql: string, params: unknown[] = []): Promise<number> {
  const r = await tx.execute<{ n: string | number }>(`SELECT count(*) AS n FROM (${sql}) c`, params);
  return Number(r.rows[0]?.n ?? 0);
}

/** The team's environments (environment_id IN …): every environment of one of its projects. */
const TEAM_ENVIRONMENTS = "SELECT e.id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id";
/** The database engines in their type()'s alphabetical order (ListUnhealthyResources' sortKeys()). */
const ENGINES_BY_TYPE = [...DATABASE_ENGINES].sort((a, b) => (`standalone-${a}` < `standalone-${b}` ? -1 : 1));

interface ServerRow {
  id: string | number;
  uuid: string;
  name: string;
  ip: string;
  is_reachable: boolean | null;
  is_usable: boolean | null;
  [key: string]: unknown;
}

/** visibleServers() with settings:id,server_id,is_reachable,is_usable */
const SERVERS = `SELECT s.id, s.uuid, s.name, s.ip, ss.is_reachable, ss.is_usable
  FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.deleted_at IS NULL`;

interface ProjectCounts {
  id: string | number;
  uuid: string;
  name: string;
  applications: number;
  services: number;
  databases: number;
}

/** Project::withCount([applications, services, postgresqls, …, sqlites]), the database counts summed. */
async function projectsWithCounts(tx: SqlExecutor): Promise<ProjectCounts[]> {
  const through = (table: string) => `(SELECT count(*) FROM deploy.${table} r JOIN deploy.environments e ON e.id = r.environment_id WHERE e.project_id = p.id AND r.deleted_at IS NULL)`;
  const databases = DATABASE_ENGINES.map((engine) => through(DATABASE_TABLES[engine].table)).join(" + ");
  const r = await tx.execute<{ id: string | number; uuid: string; name: string; applications: string | number; services: string | number; databases: string | number }>(
    `SELECT p.id, p.uuid, p.name, ${through("applications")} AS applications, ${through("services")} AS services, ${databases} AS databases FROM deploy.projects p ORDER BY p.id`,
  );
  return r.rows.map((p) => ({ id: p.id, uuid: p.uuid, name: p.name, applications: Number(p.applications), services: Number(p.services), databases: Number(p.databases) }));
}

interface ServiceRow {
  id: string | number;
  uuid: string;
  name: string;
  project_uuid: string | null;
  project_name: string | null;
  [key: string]: unknown;
}

/** The team's services, oldest first or by name, each with the Service::status accessor. */
async function servicesWithStatus(tx: SqlExecutor, order: "id" | "name"): Promise<Array<ServiceRow & { status: string }>> {
  const r = await tx.execute<ServiceRow>(
    `SELECT s.id, s.uuid, s.name, p.uuid AS project_uuid, p.name AS project_name
       FROM deploy.services s JOIN deploy.environments e ON e.id = s.environment_id JOIN deploy.projects p ON p.id = e.project_id
      WHERE s.deleted_at IS NULL ORDER BY ${order === "name" ? "s.name, s.id" : "s.id"}`,
  );
  const rows = rowsOf(tx);
  const out = [];
  for (const s of r.rows) out.push({ ...s, status: await serviceStatusOf(rows, s.id) });
  return out;
}

/** The team's databases of one engine that are not healthy and running. */
const unhealthyDatabasesSql = (engine: (typeof DATABASE_ENGINES)[number]) =>
  `SELECT d.id, d.uuid, d.name, d.status, p.uuid AS project_uuid, p.name AS project_name
     FROM deploy.${DATABASE_TABLES[engine].table} d JOIN deploy.environments e ON e.id = d.environment_id JOIN deploy.projects p ON p.id = e.project_id
    WHERE d.deleted_at IS NULL AND d.environment_id IN (${TEAM_ENVIRONMENTS}) AND ${notHealthyRunning("d.status")}`;

/** Application::ownedByCurrentTeamAPI() with scopeNotHealthyRunning(), its project joined. */
const UNHEALTHY_APPLICATIONS = `SELECT a.id, a.uuid, a.name, a.status, p.uuid AS project_uuid, p.name AS project_name
  FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id
 WHERE a.deleted_at IS NULL AND ${notHealthyRunning("a.status")}`;

/** GetInfrastructureOverview::handle() */
export const getInfrastructureOverview: NativeTool = async (tx) => {
  const servers = (await tx.execute<ServerRow>(`${SERVERS} ORDER BY s.id`)).rows;
  const serverSummaries = servers.map((s) => ({ uuid: s.uuid, name: s.name, ip: s.ip, is_reachable: s.is_reachable ?? null, is_usable: s.is_usable ?? null }));
  const unreachableServers = await countOf(tx, "SELECT s.id FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.deleted_at IS NULL AND ss.is_reachable = false");

  const projects = await projectsWithCounts(tx);
  let appCount = 0;
  let serviceCount = 0;
  let databaseCount = 0;
  const projectSummaries = projects.map((p) => {
    appCount += p.applications;
    serviceCount += p.services;
    databaseCount += p.databases;
    return { uuid: p.uuid, name: p.name, counts: { applications: p.applications, services: p.services, databases: p.databases } };
  });

  // application_deployment_queues.application_id is varchar: scoped by the team's application ids as strings.
  const openDeployments = await countOf(
    tx,
    `SELECT q.id FROM deploy.application_deployment_queues q
      WHERE q.application_id IN (SELECT a.id::text FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id WHERE a.deleted_at IS NULL)
        AND q.status IN ('in_progress', 'queued')`,
  );
  const nonRunningApps = await countOf(tx, UNHEALTHY_APPLICATIONS);
  const nonRunningServices = (await servicesWithStatus(tx, "id")).filter((s) => !looksHealthy(s.status)).length;
  let nonRunningDatabases = 0;
  if (projects.length > 0) for (const engine of DATABASE_ENGINES) nonRunningDatabases += await countOf(tx, unhealthyDatabasesSql(engine));

  return {
    ok: true,
    data: {
      coolify_version: COOLIFY_API.version,
      servers: serverSummaries,
      projects: projectSummaries,
      counts: { servers: serverSummaries.length, projects: projectSummaries.length, applications: appCount, services: serviceCount, databases: databaseCount, open_deployments: openDeployments },
      health_hints: {
        unreachable_servers: unreachableServers,
        applications_not_running: nonRunningApps,
        services_not_running: nonRunningServices,
        databases_not_running: nonRunningDatabases,
        next: { tool: "list_unhealthy_resources", args: { sample_only: true }, hint: "Sample unhealthy resources + full counts" },
      },
    },
  };
};

/** InfrastructureOverviewResource::handle()'s document (api-edge pretty-prints it). */
export const overviewResource: NativeTool = async (tx) => {
  const servers = (await tx.execute<ServerRow>(`${SERVERS} ORDER BY s.id`)).rows.map((s) => ({ uuid: s.uuid, name: s.name, ip: s.ip, is_reachable: s.is_reachable ?? null, is_usable: s.is_usable ?? null }));
  const projects = (await projectsWithCounts(tx)).map((p) => ({ uuid: p.uuid, name: p.name, counts: { applications: p.applications, services: p.services, databases: p.databases } }));
  return { ok: true, data: { coolify_version: COOLIFY_API.version, servers, projects, counts: { servers: servers.length, projects: projects.length } } };
};

const SEARCH_TYPES = ["application", "service", "database", "server", "project"] as const;

/** SearchResources::handle() */
export const searchResources: NativeTool = async (tx, _c, args) => {
  const query = args.query;
  if (typeof query !== "string" || query.trim() === "") return { ok: false, error: "query argument is required." };
  const needle = query.trim();
  const like = `%${asciiLower(needle)}%`;
  const limit = Math.max(1, Math.min(50, phpInt(args.limit ?? 25, 25)));

  let typesList: string[];
  const types = args.types ?? null;
  if (types !== null) {
    if (typeof types !== "string" && !Array.isArray(types)) return { ok: false, error: "types must be a comma-separated string or omitted." };
    const list = Array.isArray(types)
      ? types.map((t) => (typeof t === "string" || typeof t === "number" ? String(t) : ""))
      : types
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t !== "" && t !== "0");
    typesList = list.filter((t) => (SEARCH_TYPES as readonly string[]).includes(t));
    if (typesList.length === 0) return { ok: false, error: "types must include application, service, database, server, and/or project." };
  } else {
    typesList = [...SEARCH_TYPES];
  }

  const results: Array<Record<string, unknown>> = [];

  if (typesList.includes("project")) {
    const r = await tx.execute<{ uuid: string; name: string }>(
      "SELECT uuid, name FROM deploy.projects WHERE LOWER(name) LIKE $1 OR uuid = $2 OR LOWER(COALESCE(description, '')) LIKE $1 ORDER BY id LIMIT $3",
      [like, needle, limit],
    );
    for (const p of r.rows) results.push({ type: "project", uuid: p.uuid, name: p.name, match: "name_or_uuid" });
  }

  if (typesList.includes("server")) {
    const r = await tx.execute<{ uuid: string; name: string; ip: string }>(
      "SELECT uuid, name, ip FROM deploy.servers WHERE deleted_at IS NULL AND (LOWER(name) LIKE $1 OR uuid = $2 OR LOWER(ip) LIKE $1) ORDER BY id LIMIT $3",
      [like, needle, limit],
    );
    for (const s of r.rows) results.push({ type: "server", uuid: s.uuid, name: s.name, ip: s.ip, match: "name_ip_or_uuid" });
  }

  if (typesList.includes("application")) {
    const r = await tx.execute<{ uuid: string; name: string; status: string | null; fqdn: string | null; project_uuid: string | null; project_name: string | null }>(
      `SELECT a.uuid, a.name, a.status, a.fqdn, p.uuid AS project_uuid, p.name AS project_name
         FROM deploy.applications a JOIN deploy.environments e ON e.id = a.environment_id JOIN deploy.projects p ON p.id = e.project_id
        WHERE a.deleted_at IS NULL AND (LOWER(a.name) LIKE $1 OR a.uuid = $2 OR LOWER(COALESCE(a.fqdn, '')) LIKE $1 OR LOWER(COALESCE(a.git_repository, '')) LIKE $1)
        ORDER BY a.name, a.id LIMIT $3`,
      [like, needle, limit],
    );
    for (const a of r.rows) {
      results.push({ type: "application", uuid: a.uuid, name: a.name, status: a.status, fqdn: a.fqdn, project_uuid: a.project_uuid, project_name: a.project_name, match: "name_domain_repo_or_uuid" });
    }
  }

  if (typesList.includes("service")) {
    const r = await tx.execute<ServiceRow>(
      `SELECT s.id, s.uuid, s.name, p.uuid AS project_uuid, p.name AS project_name
         FROM deploy.services s JOIN deploy.environments e ON e.id = s.environment_id JOIN deploy.projects p ON p.id = e.project_id
        WHERE s.deleted_at IS NULL AND (LOWER(s.name) LIKE $1 OR s.uuid = $2) ORDER BY s.id LIMIT $3`,
      [like, needle, limit],
    );
    const rows = rowsOf(tx);
    for (const s of r.rows) {
      results.push({ type: "service", uuid: s.uuid, name: s.name, status: await serviceStatusOf(rows, s.id), project_uuid: s.project_uuid, project_name: s.project_name, match: "name_or_uuid" });
    }
  }

  if (typesList.includes("database")) {
    for (const engine of DATABASE_ENGINES) {
      const r = await tx.execute<{ uuid: string; name: string; status: string | null; project_uuid: string | null; project_name: string | null }>(
        `SELECT d.uuid, d.name, d.status, p.uuid AS project_uuid, p.name AS project_name
           FROM deploy.${DATABASE_TABLES[engine].table} d JOIN deploy.environments e ON e.id = d.environment_id JOIN deploy.projects p ON p.id = e.project_id
          WHERE d.deleted_at IS NULL AND (LOWER(d.name) LIKE $1 OR d.uuid = $2) ORDER BY d.id LIMIT $3`,
        [like, needle, limit],
      );
      for (const d of r.rows) {
        results.push({ type: `standalone-${engine}`, resource_kind: "database", uuid: d.uuid, name: d.name, status: d.status ?? null, project_uuid: d.project_uuid, project_name: d.project_name, match: "name_or_uuid" });
      }
    }
  }

  // sortBy(exact match first): a stable sort.
  const exact = (item: Record<string, unknown>) => (sameAscii(String(item.uuid ?? ""), needle) || sameAscii(String(item.name ?? ""), needle) ? 0 : 1);
  const ranked = results
    .map((item, i) => ({ item, i }))
    .sort((a, b) => exact(a.item) - exact(b.item) || a.i - b.i)
    .slice(0, limit)
    .map(({ item }) => item);
  return { ok: true, data: { query: needle, results: ranked, count: ranked.length } };
};

type Item = Record<string, unknown>;

const mapApplication = (a: { uuid: string; name: string; status: string | null; project_uuid: string | null; project_name: string | null }): Item => ({
  type: "application",
  uuid: a.uuid,
  name: a.name,
  status: a.status,
  project_uuid: a.project_uuid,
  project_name: a.project_name,
  reason: "status_not_running",
});

/** collectUnhealthyServices(): the count, and the unhealthy services in [skip, skip + take). */
async function collectUnhealthyServices(tx: SqlExecutor, skip: number, take: number): Promise<[number, Item[]]> {
  const unhealthy = (await servicesWithStatus(tx, "name")).filter((s) => !looksHealthy(s.status));
  const items = unhealthy.slice(skip, skip + take).map((s) => ({
    type: "service",
    uuid: s.uuid,
    name: s.name,
    status: s.status,
    project_uuid: s.project_uuid,
    project_name: s.project_name,
    reason: "status_not_running",
  }));
  return [unhealthy.length, items];
}

/** collectUnhealthyDatabases(): the count, and the rows in type() order then name, sampled or windowed. */
async function collectUnhealthyDatabases(tx: SqlExecutor, sampleOnly: boolean, samplePerType: number, skip: number, take: number): Promise<[number, Item[]]> {
  const items: Item[] = [];
  let dbCount = 0;
  let skipped = 0;
  const limit = Math.max(0, take);
  for (const engine of ENGINES_BY_TYPE) {
    const sql = unhealthyDatabasesSql(engine);
    const count = await countOf(tx, sql);
    dbCount += count;
    if (limit === 0 || items.length >= limit) continue;
    let rows: Array<{ uuid: string; name: string; status: string | null; project_uuid: string | null; project_name: string | null }>;
    if (sampleOnly) {
      rows = (await tx.execute<(typeof rows)[number]>(`${sql} ORDER BY d.name, d.id LIMIT $1`, [limit - items.length])).rows;
    } else {
      if (skipped + count <= skip) {
        skipped += count;
        continue;
      }
      const localSkip = Math.max(0, skip - skipped);
      const localTake = Math.min(count - localSkip, limit - items.length);
      if (localTake <= 0) {
        skipped += count;
        continue;
      }
      rows = (await tx.execute<(typeof rows)[number]>(`${sql} ORDER BY d.name, d.id OFFSET $1 LIMIT $2`, [localSkip, localTake])).rows;
      skipped += count;
    }
    for (const d of rows) {
      items.push({ type: `standalone-${engine}`, resource_kind: "database", uuid: d.uuid, name: d.name, status: d.status ?? null, project_uuid: d.project_uuid, project_name: d.project_name, reason: "status_not_running" });
    }
    if (sampleOnly && items.length >= limit) break;
  }
  if (sampleOnly) {
    const seen = new Set<unknown>();
    return [dbCount, items.filter((i) => (seen.has(i.uuid) ? false : (seen.add(i.uuid), true))).slice(0, samplePerType)];
  }
  return [dbCount, items];
}

/** ListUnhealthyResources::handle() */
export const listUnhealthyResources: NativeTool = async (tx, _c, input) => {
  const sampleOnly = filterBool(input.sample_only);
  const samplePerType = Math.max(1, Math.min(20, phpInt(input.sample_per_type ?? 5, 5)));
  // Smaller pages for this heavy tool: 20 unless the caller sets per_page.
  const args = input.per_page === null || input.per_page === undefined ? { ...input, per_page: 20 } : input;
  const page = paginationArgs(args);

  const servers = (
    await tx.execute<ServerRow>(
      "SELECT s.id, s.uuid, s.name, s.ip, ss.is_reachable, ss.is_usable FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id WHERE s.deleted_at IS NULL AND (ss.is_reachable = false OR ss.is_usable = false) ORDER BY s.name, s.id",
    )
  ).rows.map((s) => {
    const reachable = s.is_reachable === true;
    const usable = s.is_usable === true;
    return { type: "server", uuid: s.uuid, name: s.name, status: reachable ? "unreachable_or_unusable" : "unreachable", is_reachable: reachable, is_usable: usable, reason: !reachable ? "server_unreachable" : "server_not_usable" };
  });

  const appCount = await countOf(tx, UNHEALTHY_APPLICATIONS);
  const [serviceCount, serviceSamples] = await collectUnhealthyServices(tx, 0, sampleOnly ? samplePerType : 0);
  const [dbCount, dbSamples] = await collectUnhealthyDatabases(tx, sampleOnly, samplePerType, 0, sampleOnly ? samplePerType : 0);

  const summary = { total: servers.length + appCount + serviceCount + dbCount, servers: servers.length, applications: appCount, services: serviceCount, databases: dbCount };

  if (sampleOnly) {
    const apps = (await tx.execute<Parameters<typeof mapApplication>[0] & { [key: string]: unknown }>(`${UNHEALTHY_APPLICATIONS} ORDER BY a.name, a.id LIMIT $1`, [samplePerType])).rows.map(mapApplication);
    return {
      ok: true,
      data: {
        sample_only: true,
        sample_per_type: samplePerType,
        summary,
        samples: { servers: servers.slice(0, samplePerType), applications: apps, services: serviceSamples, databases: dbSamples },
        next: { tool: "list_unhealthy_resources", args: { sample_only: false, page: 1, per_page: 20 }, hint: "Full paginated unhealthy list" },
      },
    };
  }

  // paginateFullList(): applications, servers, services, then databases by type(), only the page's window.
  let skip = page.offset;
  let need = page.per_page;
  const items: Item[] = [];
  if (need > 0) {
    if (skip >= appCount) skip -= appCount;
    else {
      const take = Math.min(need, appCount - skip);
      const rows = (await tx.execute<Parameters<typeof mapApplication>[0] & { [key: string]: unknown }>(`${UNHEALTHY_APPLICATIONS} ORDER BY a.name, a.id OFFSET $1 LIMIT $2`, [skip, take])).rows.map(mapApplication);
      items.push(...rows);
      need -= rows.length;
      skip = 0;
    }
  }
  if (need > 0) {
    if (skip >= servers.length) skip -= servers.length;
    else {
      const rows = servers.slice(skip, skip + need);
      items.push(...rows);
      need -= rows.length;
      skip = 0;
    }
  }
  if (need > 0) {
    if (skip >= serviceCount) skip -= serviceCount;
    else {
      const [, rows] = await collectUnhealthyServices(tx, skip, need);
      items.push(...rows);
      need -= rows.length;
      skip = 0;
    }
  }
  if (need > 0 && skip < dbCount) {
    const [, rows] = await collectUnhealthyDatabases(tx, false, 1, skip, need);
    items.push(...rows);
  }

  const result: NativeToolResult = { ok: true, data: { unhealthy: items, summary }, pagination: paginationMeta("list_unhealthy_resources", page, summary.total, { sample_only: false }) };
  return result;
};

export const ORIENTATION_TOOLS: Record<string, NativeTool> = {
  get_infrastructure_overview: getInfrastructureOverview,
  search_resources: searchResources,
  list_unhealthy_resources: listUnhealthyResources,
  overview_resource: overviewResource,
};
