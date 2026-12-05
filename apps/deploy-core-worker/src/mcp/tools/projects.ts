// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListProjects,GetProject,GetEnvironment,ListResources,
// ListResourceTags,ListTags}.php and app/Mcp/Concerns/ResolvesResource.php (Apache-2.0), modified.
//
// The project, environment, resource and tag read tools: Coolify's queries on the deploy schema, inside the org's
// transaction (row-level security is ResolvesTeam's team scope). Soft-deleted rows are left out where the model uses
// SoftDeletes (applications, services, the standalone databases).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { APPLICATION_MORPH_CLASS, DATABASE_ENGINES, DATABASE_TABLES, SERVICE_MORPH_CLASS, findDatabaseByUuid, listEnvironmentDatabases, listResourceTagsInPivotOrder, type Taggable } from "@saas/db/deploy";
import { MAX_PER_PAGE, DEFAULT_PER_PAGE, actionsForProject, paginationArgs, paginationMeta, phpInt, scrubSensitive, type McpAction, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { serviceStatusOf } from "../../api-v1/services.js";
import { strnatcasecmp } from "../../projects/service.js";
import type { NativeTool } from "../native.js";

const nonEmptyString = (v: unknown): v is string => typeof v === "string" && v !== "";
/** PHP's trim(): " \t\n\r\0\x0B". */
const phpTrim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => (context ? { ok: false, error, context } : { ok: false, error });

async function count(tx: SqlExecutor, sql: string, params: unknown[] = []): Promise<number> {
  const r = await tx.execute<{ n: string | number }>(`SELECT count(*) AS n FROM (${sql}) c`, params);
  return Number(r.rows[0]?.n ?? 0);
}

/** ListProjects::handle() */
export const listProjects: NativeTool = async (tx, _c, args) => {
  const page = paginationArgs(args);
  const total = await count(tx, "SELECT 1 FROM deploy.projects");
  const r = await tx.execute<{ uuid: string; name: string; description: string | null }>(
    "SELECT uuid, name, description FROM deploy.projects ORDER BY name, id OFFSET $1 LIMIT $2",
    [page.offset, page.per_page],
  );
  return { ok: true, data: r.rows.map((p) => ({ uuid: p.uuid, name: p.name, description: p.description })), pagination: paginationMeta("list_projects", page, total) };
};

type ProjectRow = {
  id: string | number;
  uuid: string;
  name: string;
  description: string | null;
};

const findProject = async (tx: SqlExecutor, uuid: string): Promise<ProjectRow | null> =>
  (await tx.execute<ProjectRow>("SELECT id, uuid, name, description FROM deploy.projects WHERE uuid = $1 ORDER BY id LIMIT 1", [uuid])).rows[0] ?? null;

/** $project->databases(): every engine's rows through the project's environments. */
const projectDatabasesSql = DATABASE_ENGINES.map(
  (engine) => `SELECT d.id FROM deploy.${DATABASE_TABLES[engine].table} d JOIN deploy.environments e ON e.id = d.environment_id WHERE e.project_id = $1 AND d.deleted_at IS NULL`,
).join(" UNION ALL ");

/** GetProject::handle() */
export const getProject: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!nonEmptyString(uuid)) return fail("uuid argument is required.");
  const project = await findProject(tx, uuid);
  if (!project) return fail(`Project [${uuid}] not found.`, { resource_uuid: uuid });
  const envs = await tx.execute<{ uuid: string; name: string }>("SELECT uuid, name FROM deploy.environments WHERE project_id = $1 ORDER BY name, id", [project.id]);
  const through = (table: string) => `SELECT r.id FROM deploy.${table} r JOIN deploy.environments e ON e.id = r.environment_id WHERE e.project_id = $1 AND r.deleted_at IS NULL`;
  const data = {
    uuid: project.uuid,
    name: project.name,
    description: project.description,
    environments: envs.rows.map((e) => ({ uuid: e.uuid, name: e.name })),
    counts: {
      applications: await count(tx, through("applications"), [project.id]),
      services: await count(tx, through("services"), [project.id]),
      databases: await count(tx, projectDatabasesSql, [project.id]),
    },
  };
  return { ok: true, data: scrubSensitive(data), actions: actionsForProject(uuid), context: { resource_uuid: uuid } };
};

/** GetEnvironment::handle() */
export const getEnvironment: NativeTool = async (tx, _c, args) => {
  const projectUuid = args.project_uuid;
  const envKey = args.environment_name_or_uuid;
  if (!nonEmptyString(projectUuid)) return fail("project_uuid argument is required.");
  if (!nonEmptyString(envKey)) return fail("environment_name_or_uuid argument is required.");
  const project = await findProject(tx, projectUuid);
  if (!project) return fail(`Project [${projectUuid}] not found.`, { resource_uuid: projectUuid });
  const environment = (
    await tx.execute<{ id: string | number; uuid: string; name: string }>(
      "SELECT id, uuid, name FROM deploy.environments WHERE project_id = $1 AND (uuid = $2 OR name = $2) ORDER BY id LIMIT 1",
      [project.id, envKey],
    )
  ).rows[0];
  if (!environment) return fail(`Environment [${envKey}] not found.`, { resource_uuid: envKey });

  const samplePerType = Math.max(1, Math.min(MAX_PER_PAGE, phpInt(args.sample_per_type ?? DEFAULT_PER_PAGE, DEFAULT_PER_PAGE)));

  const appsSql = "SELECT uuid, name, status, fqdn FROM deploy.applications WHERE environment_id = $1 AND deleted_at IS NULL";
  const appCount = await count(tx, appsSql, [environment.id]);
  const apps = await tx.execute<{ uuid: string; name: string; status: string | null; fqdn: string | null }>(`${appsSql} ORDER BY name, id LIMIT $2`, [environment.id, samplePerType]);

  const servicesSql = "SELECT id, uuid, name FROM deploy.services WHERE environment_id = $1 AND deleted_at IS NULL";
  const serviceCount = await count(tx, servicesSql, [environment.id]);
  const serviceRows = await tx.execute<{ id: string | number; uuid: string; name: string }>(`${servicesSql} ORDER BY name, id LIMIT $2`, [environment.id, samplePerType]);
  const rows = rowsOf(tx);
  const services = [];
  for (const svc of serviceRows.rows) services.push({ uuid: svc.uuid, name: svc.name, status: await serviceStatusOf(rows, svc.id) });

  // databases() is a merged collection; sortBy(strtolower(name), SORT_NATURAL) is a stable sort.
  const allDatabases = (await listEnvironmentDatabases(tx, environment.id))
    .map((db, i) => ({ db, i }))
    .sort((a, b) => strnatcasecmp(String(a.db.name ?? "").toLowerCase(), String(b.db.name ?? "").toLowerCase()) || a.i - b.i)
    .map(({ db }) => db);
  const databases = allDatabases.slice(0, samplePerType).map((db) => ({ uuid: db.uuid, name: db.name, status: db.status ?? null, type: `standalone-${db.engine}` }));

  const truncated = { applications: appCount > samplePerType, services: serviceCount > samplePerType, databases: allDatabases.length > samplePerType };
  const nextTools: McpAction[] = [];
  const envUuid = environment.uuid;
  if (truncated.applications) nextTools.push({ tool: "list_applications", args: { environment_uuid: envUuid }, hint: "Full application list for this environment" });
  if (truncated.services) nextTools.push({ tool: "list_services", args: { environment_uuid: envUuid }, hint: "Full service list for this environment" });
  if (truncated.databases) nextTools.push({ tool: "list_databases", args: { environment_uuid: envUuid }, hint: "Full database list for this environment" });

  const data = {
    uuid: environment.uuid,
    name: environment.name,
    project: { uuid: project.uuid, name: project.name },
    sample_per_type: samplePerType,
    counts: { applications: appCount, services: serviceCount, databases: allDatabases.length },
    truncated,
    applications: apps.rows.map((a) => ({ uuid: a.uuid, name: a.name, status: a.status, fqdn: a.fqdn })),
    services,
    databases,
    next_tools: nextTools,
  };
  return { ok: true, data: scrubSensitive(data), context: { resource_uuid: environment.uuid } };
};

const RESOURCE_TYPES = ["application", "service", "database"] as const;

/** ListResources::buildResourceUnion(): one SELECT per model, the project and tag filters as bound parameters. */
function resourceUnion(typeFilter: string | null, projectUuid: string | null, tagName: string | null): { sql: string; params: unknown[] } | null {
  const params: unknown[] = [];
  const bind = (v: unknown) => (params.push(v), `$${params.length}`);
  const projectParam = projectUuid !== null ? bind(projectUuid) : null;
  const tagParam = tagName !== null ? bind(tagName) : null;
  const part = (table: string, typeLiteral: string, status: string, morphClass: string) => {
    let sql = `SELECT r.uuid, r.name, '${typeLiteral}' AS type, ${status} AS status, p.uuid AS project_uuid, p.name AS project_name
      FROM deploy.${table} r JOIN deploy.environments e ON r.environment_id = e.id JOIN deploy.projects p ON e.project_id = p.id
     WHERE r.deleted_at IS NULL`;
    if (projectParam) sql += ` AND p.uuid = ${projectParam}`;
    if (tagParam) {
      sql += ` AND EXISTS (SELECT 1 FROM deploy.taggables tg JOIN deploy.tags t ON t.id = tg.tag_id
        WHERE tg.taggable_id = r.id AND tg.taggable_type = ${bind(morphClass)} AND t.name = ${tagParam})`;
    }
    return sql;
  };
  const parts: string[] = [];
  if (typeFilter === null || typeFilter === "application") parts.push(part("applications", "application", "r.status::text", APPLICATION_MORPH_CLASS));
  // Service status is a computed accessor, not a column — filled per page later.
  if (typeFilter === null || typeFilter === "service") parts.push(part("services", "service", "NULL::text", SERVICE_MORPH_CLASS));
  if (typeFilter === null || typeFilter === "database") {
    for (const engine of DATABASE_ENGINES) parts.push(part(DATABASE_TABLES[engine].table, `standalone-${engine}`, "r.status::text", DATABASE_TABLES[engine].morphClass));
  }
  return parts.length === 0 ? null : { sql: parts.join(" UNION ALL "), params };
}

/** ListResources::handle() */
export const listResources: NativeTool = async (tx, _c, args) => {
  const typeFilter = args.type ?? null;
  if (typeFilter !== null && (typeof typeFilter !== "string" || !(RESOURCE_TYPES as readonly string[]).includes(typeFilter))) return fail("type must be one of: application, service, database.");
  const projectUuid = args.project_uuid ?? null;
  if (projectUuid !== null && !nonEmptyString(projectUuid)) return fail("project_uuid must be a non-empty string.");
  const tagName = args.tag ?? null;
  if (tagName !== null && (typeof tagName !== "string" || phpTrim(tagName) === "")) return fail("tag argument must be a non-empty string.");

  const page = paginationArgs(args);
  const extra: Record<string, unknown> = {};
  if (typeFilter !== null) extra.type = typeFilter;
  if (projectUuid !== null) extra.project_uuid = projectUuid;
  if (tagName !== null) extra.tag = tagName;

  const union = resourceUnion(typeFilter as string | null, projectUuid as string | null, tagName as string | null);
  if (union === null) return { ok: true, data: [], pagination: paginationMeta("list_resources", page, 0, extra) };

  const total = await count(tx, union.sql, union.params);
  const n = union.params.length;
  const r = await tx.execute<{ uuid: string; name: string; type: string; status: string | null; project_uuid: string; project_name: string }>(
    `SELECT * FROM (${union.sql}) resources ORDER BY name, uuid OFFSET $${n + 1} LIMIT $${n + 2}`,
    [...union.params, page.offset, page.per_page],
  );
  const items = r.rows.map((row) => ({ uuid: row.uuid, name: row.name, type: row.type, status: row.status, project_uuid: row.project_uuid, project_name: row.project_name }));

  const serviceUuids = items.filter((i) => i.type === "service").map((i) => i.uuid);
  if (serviceUuids.length > 0) {
    const services = await tx.execute<{ id: string | number; uuid: string }>("SELECT id, uuid FROM deploy.services WHERE uuid = ANY($1) AND deleted_at IS NULL", [serviceUuids]);
    const rows = rowsOf(tx);
    const status = new Map<string, string>();
    for (const s of services.rows) status.set(s.uuid, await serviceStatusOf(rows, s.id));
    for (const item of items) if (item.type === "service") item.status = status.get(item.uuid) ?? null;
  }
  return { ok: true, data: items, pagination: paginationMeta("list_resources", page, total, extra) };
};

const PRIMARY_RESOURCE_TYPES = ["application", "database", "service"] as const;
type PrimaryResourceType = (typeof PRIMARY_RESOURCE_TYPES)[number];

/** ResolvesResource::resolveTeamResource(), as the polymorphic pivot names the resource. */
export async function resolveTeamResource(tx: SqlExecutor, type: PrimaryResourceType, uuid: string): Promise<Taggable | null> {
  if (type === "database") {
    const db = await findDatabaseByUuid(tx, uuid);
    return db ? { type: DATABASE_TABLES[db.engine].morphClass, id: db.id } : null;
  }
  const table = type === "application" ? "applications" : "services";
  const row = (await tx.execute<{ id: string | number }>(`SELECT id FROM deploy.${table} WHERE uuid = $1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [uuid])).rows[0];
  return row ? { type: type === "application" ? APPLICATION_MORPH_CLASS : SERVICE_MORPH_CLASS, id: row.id } : null;
}

const ucfirst = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** ListResourceTags::handle() */
export const listResourceTags: NativeTool = async (tx, _c, args) => {
  const resourceType = args.resource;
  const uuid = args.uuid;
  if (typeof resourceType !== "string" || !(PRIMARY_RESOURCE_TYPES as readonly string[]).includes(resourceType)) return fail("resource must be one of: application, database, service.");
  if (!nonEmptyString(uuid)) return fail("uuid argument is required.");
  const resource = await resolveTeamResource(tx, resourceType as PrimaryResourceType, uuid);
  if (!resource) return fail(`${ucfirst(resourceType)} [${uuid}] not found.`, { resource_uuid: uuid });
  const tags = (await listResourceTagsInPivotOrder(tx, resource)).map((t) => ({ uuid: t.uuid, name: t.name }));
  return { ok: true, data: { resource: resourceType, uuid, tags }, context: { resource_uuid: uuid } };
};

/** ListTags::handle() */
export const listTags: NativeTool = async (tx, _c, args) => {
  const page = paginationArgs(args);
  const total = await count(tx, "SELECT 1 FROM deploy.tags");
  const r = await tx.execute<{ uuid: string; name: string }>("SELECT uuid, name FROM deploy.tags ORDER BY name, id OFFSET $1 LIMIT $2", [page.offset, page.per_page]);
  return { ok: true, data: r.rows.map((t) => ({ uuid: t.uuid, name: t.name })), pagination: paginationMeta("list_tags", page, total) };
};

export const PROJECT_TOOLS: Record<string, NativeTool> = {
  list_projects: listProjects,
  get_project: getProject,
  get_environment: getEnvironment,
  list_resources: listResources,
  list_resource_tags: listResourceTags,
  list_tags: listTags,
};
