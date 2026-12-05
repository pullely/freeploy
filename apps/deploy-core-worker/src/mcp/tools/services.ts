// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListServices,GetService,ListServiceApplications,
// GetServiceApplication,ListServiceDatabases,GetServiceDatabase,ListServiceTemplates}.php (Apache-2.0), modified.
//
// freeploy-mcp-server MC2 (mc2-databases-services, part B): the service read tools that run in deploy-core. A service is
// one of the org's not deleted (Service::whereRelation('environment.project.team', …); SoftDeletes); its applications and
// databases are the ones not deleted.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { ApiRow } from "@saas/db/deploy";
import { phpJsonEncode, sqlDate } from "@saas/contracts/coolify-api";
import { actionsForService, paginationArgs, paginationMeta, scrubSensitive, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { rowsOf } from "../../api-v1/context.js";
import { rowValue } from "../../api-v1/models.js";
import { serviceStatusOf, serviceToArray } from "../../api-v1/services.js";
import { serviceTemplates } from "../../services/catalogue.js";
import type { NativeTool } from "../native.js";
import { utcDate } from "./servers.js";

const STANDALONE_DOCKER = "App\\Models\\StandaloneDocker";
const SWARM_DOCKER = "App\\Models\\SwarmDocker";
/** Service::COMPOSE_ATTRIBUTES */
const COMPOSE_ATTRIBUTES = ["docker_compose_raw", "docker_compose"];

const fail = (error: string, context?: Record<string, unknown>): NativeToolResult => ({ ok: false, error, ...(context ? { context } : {}) });
const isUuid = (v: unknown): v is string => typeof v === "string" && v !== "";
const isFilled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
/** strtolower(): ASCII only. */
const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
/** A timestamp column with no cast: the string PostgreSQL gives Eloquent. */
const rawDate = (v: unknown): string | null => (v === null || v === undefined ? null : sqlDate(`${String(v).replace(" ", "T")}Z`));

// ── list_services ────────────────────────────────────────────────────────────

/** ListServices::handle() */
export const listServices: NativeTool = async (tx, _c, args) => {
  const { project_uuid: projectUuid, environment_uuid: environmentUuid, server_uuid: serverUuid, status, name } = args;
  if (projectUuid !== undefined && projectUuid !== null && !isUuid(projectUuid)) return fail("project_uuid must be a non-empty string.");
  if (environmentUuid !== undefined && environmentUuid !== null && !isUuid(environmentUuid)) return fail("environment_uuid must be a non-empty string.");
  if (serverUuid !== undefined && serverUuid !== null && !isUuid(serverUuid)) return fail("server_uuid must be a non-empty string.");
  if (status !== undefined && status !== null && !isFilled(status)) return fail("status must be a non-empty string.");
  if (name !== undefined && name !== null && !isFilled(name)) return fail("name argument must be a non-empty string.");

  const page = paginationArgs(args);
  const where = ["s.deleted_at IS NULL", "p.id IS NOT NULL"];
  const params: unknown[] = [];
  const bind = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  // An unknown project, environment or server matches nothing (whereRaw('1 = 0')).
  if (isUuid(projectUuid)) where.push(`e.project_id = (SELECT x.id FROM deploy.projects x WHERE x.uuid = ${bind(projectUuid)})`);
  if (isUuid(environmentUuid)) where.push(`s.environment_id = (SELECT x.id FROM deploy.environments x JOIN deploy.projects xp ON xp.id = x.project_id WHERE x.uuid = ${bind(environmentUuid)} LIMIT 1)`);
  if (isUuid(serverUuid)) {
    const server = `(SELECT x.id FROM deploy.servers x WHERE x.deleted_at IS NULL AND x.uuid = ${bind(serverUuid)})`;
    where.push(
      `(s.server_id = ${server}` +
        ` OR (s.destination_type = ${bind(STANDALONE_DOCKER)} AND s.destination_id IN (SELECT d.id FROM deploy.standalone_dockers d WHERE d.server_id = ${server}))` +
        ` OR (s.destination_type = ${bind(SWARM_DOCKER)} AND s.destination_id IN (SELECT d.id FROM deploy.swarm_dockers d WHERE d.server_id = ${server})))`,
    );
  }
  if (isFilled(name)) where.push(`LOWER(s.name) LIKE ${bind(`%${asciiLower(name)}%`)}`);

  const from = `deploy.services s LEFT JOIN deploy.environments e ON e.id = s.environment_id LEFT JOIN deploy.projects p ON p.id = e.project_id WHERE ${where.join(" AND ")}`;
  const columns = "s.id, s.uuid, s.name, p.uuid AS project_uuid, p.name AS project_name, e.name AS environment_name, e.uuid AS environment_uuid";
  type Row = { id: string; uuid: string; name: string; project_uuid: string | null; project_name: string | null; environment_name: string | null; environment_uuid: string | null };
  const statusOf = (id: string) => serviceStatusOf(rowsOf(tx), id);
  let total: number;
  let picked: Array<{ row: Row; status: string }> = [];
  if (isFilled(status)) {
    // paginateServicesByStatus(): the status accessor is computed, so every service is read in order and matched in PHP.
    const needle = asciiLower(status.trim());
    total = 0;
    for (const row of (await tx.execute<Row>(`SELECT ${columns} FROM ${from} ORDER BY s.name, s.id`, params)).rows) {
      const its = await statusOf(row.id);
      if (!asciiLower(its).includes(needle)) continue;
      if (total >= page.offset && total < page.offset + page.per_page) picked.push({ row, status: its });
      total++;
    }
  } else {
    total = Number((await tx.execute<{ n: string }>(`SELECT count(*) AS n FROM ${from}`, params)).rows[0]!.n);
    const rows = (await tx.execute<Row>(`SELECT ${columns} FROM ${from} ORDER BY s.name, s.id LIMIT ${bind(page.per_page)} OFFSET ${bind(page.offset)}`, params)).rows;
    picked = [];
    for (const row of rows) picked.push({ row, status: await statusOf(row.id) });
  }
  const data = picked.map(({ row, status: its }) => ({
    uuid: row.uuid,
    name: row.name,
    status: its,
    project_uuid: row.project_uuid,
    project_name: row.project_name,
    environment_name: row.environment_name,
    environment_uuid: row.environment_uuid,
  }));
  const extra: Record<string, unknown> = {};
  for (const [k, v] of [["project_uuid", projectUuid], ["environment_uuid", environmentUuid], ["server_uuid", serverUuid], ["status", status], ["name", name]] as const) {
    if (v !== undefined && v !== null) extra[k] = v;
  }
  return { ok: true, data, pagination: paginationMeta("list_services", page, total, extra) };
};

// ── get_service ──────────────────────────────────────────────────────────────

/** Service::whereRelation('environment.project.team', 'id', $teamId)->where('uuid', $uuid)->first() */
async function serviceRow(tx: SqlExecutor, uuid: string): Promise<ApiRow | null> {
  return (await rowsOf(tx)("services", "t.deleted_at IS NULL AND t.uuid = $1 AND t.environment_id IN (SELECT e.id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id)", [uuid]))[0] ?? null;
}

/** GetService::handle(): toArray() with no relation, the Compose files for a token that may read secrets, scrubbed, locked values redacted. */
export const getService: NativeTool = async (tx, c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const row = await serviceRow(tx, uuid);
  if (!row) return fail(`Service [${uuid}] not found.`, { resource_uuid: uuid });
  const visible = c.canReadSensitive ? COMPOSE_ATTRIBUTES : [];
  const model = await serviceToArray(tx, c.orgId, c.env.DEPLOY_ENCRYPTION_KEY, row, visible);
  const data = scrubSensitive(JSON.parse(phpJsonEncode(model)) as Record<string, unknown>, visible);
  return { ok: true, data, actions: actionsForService(uuid, typeof data.status === "string" ? data.status : null), context: { resource_uuid: uuid } };
};

// ── list_service_applications / list_service_databases ───────────────────────

/** $service->applications()->get() / $service->databases()->get(): the parts not deleted. */
async function partsOf(tx: SqlExecutor, table: "service_applications" | "service_databases", serviceId: unknown) {
  return (await tx.execute<Record<string, unknown>>(`SELECT * FROM deploy.${table} WHERE service_id = $1 AND deleted_at IS NULL ORDER BY id`, [serviceId])).rows;
}

/** ListServiceApplications::handle() */
export const listServiceApplications: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const row = await serviceRow(tx, uuid);
  if (!row) return fail(`Service [${uuid}] not found.`, { resource_uuid: uuid });
  const applications = (await partsOf(tx, "service_applications", rowValue(row, "id"))).map((a) =>
    scrubSensitive({ uuid: a.uuid, name: a.name, human_name: a.human_name ?? null, status: a.status, fqdn: a.fqdn, image: a.image ?? null }),
  );
  return { ok: true, data: { service_uuid: uuid, applications }, actions: [], context: { resource_uuid: uuid } };
};

/** ListServiceDatabases::handle() */
export const listServiceDatabases: NativeTool = async (tx, _c, args) => {
  const uuid = args.uuid;
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  const row = await serviceRow(tx, uuid);
  if (!row) return fail(`Service [${uuid}] not found.`, { resource_uuid: uuid });
  const databases = (await partsOf(tx, "service_databases", rowValue(row, "id"))).map((d) =>
    scrubSensitive({ uuid: d.uuid, name: d.name, human_name: d.human_name ?? null, status: d.status, image: d.image ?? null }),
  );
  return { ok: true, data: { service_uuid: uuid, databases }, actions: [], context: { resource_uuid: uuid } };
};

// ── get_service_application / get_service_database ───────────────────────────

/** ServiceApplication|ServiceDatabase::ownedByCurrentTeamAPI($teamId)->where('uuid')->whereHas('service', uuid)->first() */
async function partRow(tx: SqlExecutor, table: "service_applications" | "service_databases", serviceUuid: string, uuid: string) {
  return (
    await tx.execute<Record<string, unknown>>(
      `SELECT t.*, t.last_online_at::text AS last_online_at, t.created_at::text AS created_at, t.updated_at::text AS updated_at
         FROM deploy.${table} t JOIN deploy.services s ON s.id = t.service_id AND s.deleted_at IS NULL
         JOIN deploy.environments e ON e.id = s.environment_id JOIN deploy.projects p ON p.id = e.project_id
        WHERE t.deleted_at IS NULL AND t.uuid = $1 AND s.uuid = $2 ORDER BY t.name LIMIT 1`,
      [uuid, serviceUuid],
    )
  ).rows[0];
}

const partArgs = (args: Record<string, unknown>): { serviceUuid: string; uuid: string } | NativeToolResult => {
  const { service_uuid: serviceUuid, uuid } = args;
  if (!isUuid(serviceUuid)) return fail("service_uuid argument is required.");
  if (!isUuid(uuid)) return fail("uuid argument is required.");
  return { serviceUuid, uuid };
};

const logsAction = (resource: "service_application" | "service_database", uuid: string, parentUuid: string) => [
  { tool: "get_logs", args: { resource, uuid, parent_uuid: parentUuid }, hint: "Container logs" },
];

/** GetServiceApplication::handle(): an explicit whitelist of the part's fields. */
export const getServiceApplication: NativeTool = async (tx, _c, args) => {
  const parsed = partArgs(args);
  if ("ok" in parsed) return parsed;
  const { serviceUuid, uuid } = parsed;
  const a = await partRow(tx, "service_applications", serviceUuid, uuid);
  if (!a) return fail(`Service application [${uuid}] not found.`, { resource_uuid: uuid });
  const data = scrubSensitive({
    uuid: a.uuid,
    service_uuid: serviceUuid,
    name: a.name,
    human_name: a.human_name,
    description: a.description,
    status: a.status,
    fqdn: a.fqdn,
    ports: a.ports,
    exposes: a.exposes,
    image: a.image,
    exclude_from_status: a.exclude_from_status,
    required_fqdn: a.required_fqdn,
    is_log_drain_enabled: a.is_log_drain_enabled,
    is_include_timestamps: a.is_include_timestamps,
    is_gzip_enabled: a.is_gzip_enabled,
    is_stripprefix_enabled: a.is_stripprefix_enabled,
    last_online_at: rawDate(a.last_online_at),
    created_at: utcDate(a.created_at),
    updated_at: utcDate(a.updated_at),
  });
  return { ok: true, data, actions: logsAction("service_application", uuid, serviceUuid), context: { resource_uuid: uuid } };
};

/** GetServiceDatabase::handle(): an explicit whitelist; a service database has no fqdn column, so fqdn is null. */
export const getServiceDatabase: NativeTool = async (tx, _c, args) => {
  const parsed = partArgs(args);
  if ("ok" in parsed) return parsed;
  const { serviceUuid, uuid } = parsed;
  const d = await partRow(tx, "service_databases", serviceUuid, uuid);
  if (!d) return fail(`Service database [${uuid}] not found.`, { resource_uuid: uuid });
  const data = scrubSensitive({
    uuid: d.uuid,
    service_uuid: serviceUuid,
    name: d.name,
    human_name: d.human_name,
    description: d.description,
    status: d.status,
    fqdn: null,
    ports: d.ports,
    exposes: d.exposes,
    image: d.image,
    exclude_from_status: d.exclude_from_status,
    public_port: d.public_port === null || d.public_port === undefined ? null : Number(d.public_port),
    is_public: d.is_public,
    is_log_drain_enabled: d.is_log_drain_enabled,
    is_include_timestamps: d.is_include_timestamps,
    is_gzip_enabled: d.is_gzip_enabled,
    is_stripprefix_enabled: d.is_stripprefix_enabled,
    custom_type: d.custom_type,
    last_online_at: rawDate(d.last_online_at),
    created_at: utcDate(d.created_at),
    updated_at: utcDate(d.updated_at),
  });
  return { ok: true, data, actions: logsAction("service_database", uuid, serviceUuid), context: { resource_uuid: uuid } };
};

// ── list_service_templates ───────────────────────────────────────────────────

/** ListServiceTemplates::handle(): the catalogue without its Compose content, matched, sorted by type, paginated. */
export const listServiceTemplates: NativeTool = async (_tx, _c, args) => {
  const search = typeof args.search === "string" ? args.search.trim().toLowerCase() : "";
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const templates = Object.entries(serviceTemplates())
    .map(([type, t]) => {
      const tags = t.tags === null || t.tags === undefined ? [] : Array.isArray(t.tags) ? t.tags : Object.values(t.tags);
      const port = (t as { port?: unknown }).port;
      return {
        type,
        slogan: str(t.slogan),
        category: str(t.category),
        tags: tags.filter((x): x is string => typeof x === "string"),
        documentation: str(t.documentation),
        port: typeof port === "string" || typeof port === "number" || typeof port === "boolean" ? (port === true ? "1" : port === false ? "" : String(port)) : null,
      };
    })
    .filter((t) => search === "" || [t.type, t.slogan ?? "", t.category ?? "", t.tags.join(" ")].join(" ").toLowerCase().includes(search))
    .sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  const page = paginationArgs(args);
  return {
    ok: true,
    data: templates.slice(page.offset, page.offset + page.per_page),
    pagination: paginationMeta("list_service_templates", page, templates.length, search !== "" ? { search } : {}),
  };
};

export const SERVICE_TOOLS: Record<string, NativeTool> = {
  list_services: listServices,
  get_service: getService,
  list_service_applications: listServiceApplications,
  get_service_application: getServiceApplication,
  list_service_databases: listServiceDatabases,
  get_service_database: getServiceDatabase,
  list_service_templates: listServiceTemplates,
};
