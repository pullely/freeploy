// Derived from coollabsio/coolify@91b7e3e:app/Traits/Auditable.php (the ui.<model>.created|updated|deleted lines
// of Application, Service, the Standalone* databases, Server, PrivateKey, Project and Environment),
// app/Livewire/Project/Application/Heading.php (ui.application.stopped), app/Livewire/Security/PrivateKey/Rotate.php,
// app/Livewire/Security/CloudProviderToken*.php and app/Http/Controllers/Api/{Applications,Databases,Services,
// Servers,Security,Project,Deploy,CloudProviderTokens}Controller.php (their auditLog() lines) (Apache-2.0), modified.
//
// DP-241: the audit lines of the deploy actions, written once a request has succeeded — the console's
// /v1/organizations/{org}/deploy/… (Coolify's Livewire pages: `ui.*`) and Coolify's /api/v1 (`api.*`). Coolify
// writes each line inside its component or controller; here one table names, per route, the line Coolify writes
// for that action, and route() writes it after a 2xx answer (audit-log.ts). The resource's uuid is the path's
// (or, for a create, the answer's), its name is read from its row (before the request, so that a deleted
// resource keeps its name). Only actions Coolify audits are listed: Coolify's web UI audits an application's
// Stop but not its Deploy or Restart, and its API audits all three.
//
// Not ported: the field changes (Auditable's `changes`, encrypted, and `changed_fields`: the handlers do not
// report which columns they changed), the lines of the pages and endpoints not listed below (environment
// variables, storages, previews, tags, backups, proxy, Sentinel, Cloudflare Tunnel, Docker cleanup and the other
// per-server settings), and a line for a failed or refused action.
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import type { AuditContext, AuditSink } from "./audit-log.js";

/** The kinds of rows a line names, with the table and Coolify's resource type (Str::snake(class_basename)). */
type Kind = "application" | "database" | "service" | "server" | "private_key" | "project" | "environment" | "cloud_token";

const TABLES: Record<Exclude<Kind, "database">, string> = {
  application: "applications",
  service: "services",
  server: "servers",
  private_key: "private_keys",
  project: "projects",
  environment: "environments",
  cloud_token: "cloud_provider_tokens",
};

/** The standalone database tables and their models' snake names. */
const DATABASE_TABLES: Record<string, string> = {
  standalone_postgresqls: "standalone_postgresql",
  standalone_redis: "standalone_redis",
  standalone_mongodbs: "standalone_mongodb",
  standalone_mysqls: "standalone_mysql",
  standalone_mariadbs: "standalone_mariadb",
  standalone_keydbs: "standalone_keydb",
  standalone_dragonflies: "standalone_dragonfly",
  standalone_clickhouses: "standalone_clickhouse",
};

export interface AuditRoute {
  method: string | string[];
  /** Matched against the path below the org (the console's /deploy/…, or /api/v1's). */
  pattern: RegExp;
  /** The line: `{model}` is the database's model (standalone_postgresql…). */
  event: string;
  /** The row the line names; null: the uuid is the line's own (a deployment's), no row is read. */
  kind: Kind | null;
  /** Where the resource's uuid is: a capture group of `pattern`, or the answer's (a create). */
  uuid: number | "response";
  /** More of the line's context, from the path, the answer and the query. */
  extra?: (match: RegExpMatchArray, answer: Record<string, unknown>, request: URL) => AuditContext;
}

const U = "([^/]+)";
const any = ["GET", "POST"];

/** The console's routes (the Livewire actions Coolify audits). */
export const UI_AUDIT_ROUTES: AuditRoute[] = [
  { method: "POST", pattern: /^applications$/, event: "ui.application.created", kind: "application", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^applications/${U}$`), event: "ui.application.updated", kind: "application", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^applications/${U}$`), event: "ui.application.deleted", kind: "application", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^applications/${U}/stop$`), event: "ui.application.stopped", kind: "application", uuid: 1 },
  { method: "POST", pattern: /^databases$/, event: "ui.{model}.created", kind: "database", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^databases/${U}$`), event: "ui.{model}.updated", kind: "database", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}$`), event: "ui.{model}.deleted", kind: "database", uuid: 1 },
  { method: "POST", pattern: /^services$/, event: "ui.service.created", kind: "service", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^services/${U}/configuration$`), event: "ui.service.updated", kind: "service", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/danger$`), event: "ui.service.deleted", kind: "service", uuid: 1 },
  { method: "POST", pattern: /^servers$/, event: "ui.server.created", kind: "server", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^servers/${U}$`), event: "ui.server.updated", kind: "server", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^servers/${U}$`), event: "ui.server.deleted", kind: "server", uuid: 1 },
  { method: "POST", pattern: /^private-keys(?:\/generate)?$/, event: "ui.private_key.created", kind: "private_key", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^private-keys/${U}$`), event: "ui.private_key.updated", kind: "private_key", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^private-keys/${U}$`), event: "ui.private_key.deleted", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^private-keys/${U}/rotate$`), event: "ui.private_key.rotation_started", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: /^projects$/, event: "ui.project.created", kind: "project", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^projects/${U}$`), event: "ui.project.updated", kind: "project", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}$`), event: "ui.project.deleted", kind: "project", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^projects/${U}/environments$`), event: "ui.environment.created", kind: "environment", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "ui.environment.updated", kind: "environment", uuid: 2 },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "ui.environment.deleted", kind: "environment", uuid: 2 },
  { method: "POST", pattern: /^cloud-tokens$/, event: "ui.cloud_token.created", kind: "cloud_token", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "ui.cloud_token.updated", kind: "cloud_token", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "ui.cloud_token.deleted", kind: "cloud_token", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^cloud-tokens/${U}/validate$`), event: "ui.cloud_token.validated", kind: "cloud_token", uuid: 1, extra: (_m, a) => ("valid" in a ? { valid: Boolean(a.valid) } : {}) },
];

/** Coolify's /api/v1 (the controllers' auditLog() lines). */
export const API_AUDIT_ROUTES: AuditRoute[] = [
  { method: "POST", pattern: /^applications\/(?:public|private-github-app|private-deploy-key|dockerfile|dockerimage|dockercompose)$/, event: "api.application.created", kind: "application", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^applications/${U}$`), event: "api.application.updated", kind: "application", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^applications/${U}$`), event: "api.application.deleted", kind: "application", uuid: 1 },
  {
    method: any,
    pattern: new RegExp(`^applications/${U}/start$`),
    event: "api.application.deployed",
    kind: "application",
    uuid: 1,
    extra: (_m, a, url) => ({ deployment_uuid: a.deployment_uuid ?? null, force_rebuild: ["1", "true"].includes(url.searchParams.get("force") ?? ""), instant_deploy: ["1", "true"].includes(url.searchParams.get("instant_deploy") ?? "") }),
  },
  { method: any, pattern: new RegExp(`^applications/${U}/restart$`), event: "api.application.restarted", kind: "application", uuid: 1, extra: (_m, a) => ({ deployment_uuid: a.deployment_uuid ?? null }) },
  { method: any, pattern: new RegExp(`^applications/${U}/stop$`), event: "api.application.stopped", kind: "application", uuid: 1 },
  { method: "POST", pattern: /^databases\/(?:postgresql|mysql|mariadb|mongodb|redis|keydb|clickhouse|dragonfly)$/, event: "api.database.created", kind: "database", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^databases/${U}$`), event: "api.database.updated", kind: "database", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}$`), event: "api.database.deleted", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/start$`), event: "api.database.started", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/restart$`), event: "api.database.restarted", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/stop$`), event: "api.database.stopped", kind: "database", uuid: 1 },
  { method: "POST", pattern: /^services$/, event: "api.service.created", kind: "service", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^services/${U}$`), event: "api.service.updated", kind: "service", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^services/${U}$`), event: "api.service.deleted", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/start$`), event: "api.service.deployed", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/restart$`), event: "api.service.restarted", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/stop$`), event: "api.service.stopped", kind: "service", uuid: 1 },
  { method: "POST", pattern: /^servers$/, event: "api.server.created", kind: "server", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^servers/${U}$`), event: "api.server.updated", kind: "server", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^servers/${U}$`), event: "api.server.deleted", kind: "server", uuid: 1 },
  { method: "GET", pattern: new RegExp(`^servers/${U}/validate$`), event: "api.server.validated", kind: "server", uuid: 1 },
  { method: "POST", pattern: /^security\/keys$/, event: "api.private_key.created", kind: "private_key", uuid: "response" },
  { method: "PATCH", pattern: /^security\/keys$/, event: "api.private_key.updated", kind: "private_key", uuid: "response" },
  { method: "DELETE", pattern: new RegExp(`^security/keys/${U}$`), event: "api.private_key.deleted", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^projects/${U}/environments$`), event: "api.project.environment_created", kind: "project", uuid: 1, extra: (_m, a) => ({ environment_uuid: a.uuid ?? null }) },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "api.project.environment_deleted", kind: "project", uuid: 1, extra: (m) => ({ environment: decodeURIComponent(m[2]!) }) },
  { method: "POST", pattern: new RegExp(`^deployments/${U}/cancel$`), event: "api.deployment.cancelled", kind: null, uuid: 1 },
  { method: "POST", pattern: /^cloud-tokens$/, event: "api.cloud_token.created", kind: "cloud_token", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "api.cloud_token.updated", kind: "cloud_token", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "api.cloud_token.deleted", kind: "cloud_token", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^cloud-tokens/${U}/validate$`), event: "api.cloud_token.validated", kind: "cloud_token", uuid: 1, extra: (_m, a) => ("valid" in a ? { valid: Boolean(a.valid) } : {}) },
];

export function matchAuditRoute(routes: AuditRoute[], method: string, path: string): { route: AuditRoute; match: RegExpMatchArray } | null {
  for (const route of routes) {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.includes(method)) continue;
    const match = path.match(route.pattern);
    if (match) return { route, match };
  }
  return null;
}

/** A resource's row: its Coolify resource type and name (and a cloud token's provider). */
export interface AuditRow {
  type: string;
  name: string | null;
  provider?: string | null;
}

export type AuditRowReader = (kind: Kind, uuid: string) => Promise<AuditRow | null>;

/** The row of a resource of the org, through withOrg() (row-level security). */
export async function readAuditRow(tx: SqlExecutor, kind: Kind, uuid: string): Promise<AuditRow | null> {
  if (kind === "database") {
    for (const [table, model] of Object.entries(DATABASE_TABLES)) {
      const r = await tx.execute<{ name: string | null }>(`SELECT name FROM deploy.${table} WHERE uuid = $1 LIMIT 1`, [uuid]);
      if (r.rows[0]) return { type: model, name: r.rows[0].name ?? null };
    }
    return null;
  }
  const columns = kind === "cloud_token" ? "name, provider" : "name";
  const r = await tx.execute<{ name: string | null; provider?: string | null }>(`SELECT ${columns} FROM deploy.${TABLES[kind]} WHERE uuid = $1 LIMIT 1`, [uuid]);
  const row = r.rows[0];
  if (!row) return null;
  return { type: kind, name: row.name ?? null, ...(kind === "cloud_token" ? { provider: row.provider ?? null } : {}) };
}

export function hyperdriveRowReader(env: Env, orgId: string): AuditRowReader {
  return async (kind, uuid) => {
    if (!env.PLATFORM_DB) return null;
    const db = createSqlExecutor(env.PLATFORM_DB);
    try {
      return await withOrg(db, orgId, (tx) => readAuditRow(tx, kind, uuid));
    } finally {
      await db.dispose();
    }
  };
}

/** The answer's object: the console's `data`, or /api/v1's body. */
async function answerOf(response: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await response.clone().json();
    if (!body || typeof body !== "object" || Array.isArray(body)) return {};
    const data = (body as Record<string, unknown>).data;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const d = data as Record<string, unknown>;
      // A console answer that wraps the row (`{ application: {...} }`) names its uuid inside.
      for (const v of Object.values(d)) if (!("uuid" in d) && v && typeof v === "object" && !Array.isArray(v) && typeof (v as Record<string, unknown>).uuid === "string") return { ...(v as Record<string, unknown>), ...d };
      return d;
    }
    return body as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface RequestAudit {
  routes: AuditRoute[];
  /** The path below the org: the console's after /deploy/, /api/v1's after /api/v1/. */
  path: string;
  orgId: string;
  actor: { subjectId: string; subjectType: string };
  requestId: string;
}

/**
 * Runs `handle` and, when its answer is a 2xx of a listed route, writes the route's line. The row is read before
 * `handle` for a path uuid (a delete keeps the name), after it for a create. Never changes the answer.
 */
export async function withRequestAudit(
  request: Request,
  audit: RequestAudit,
  sink: AuditSink,
  rows: AuditRowReader,
  handle: () => Promise<Response>,
): Promise<Response> {
  const found = matchAuditRoute(audit.routes, request.method, audit.path);
  if (!found) return handle();
  const { route, match } = found;
  const pathUuid = typeof route.uuid === "number" ? decodeURIComponent(match[route.uuid] ?? "") : null;
  const kind = route.kind;
  let before: AuditRow | null = null;
  try {
    if (pathUuid && kind) before = await rows(kind, pathUuid);
  } catch {
    before = null;
  }
  const response = await handle();
  if (response.status < 200 || response.status >= 300) return response;
  try {
    const answer = await answerOf(response);
    const uuid = pathUuid ?? (typeof answer.uuid === "string" ? answer.uuid : null);
    const row = before ?? (uuid && kind ? await rows(kind, uuid) : null);
    const type = row?.type ?? kind ?? "";
    const event = route.event.replace("{model}", type === "" ? "database" : type);
    // Coolify's context: `<resource>_uuid` and `<resource>_name` of the line's resource (the event's second part).
    const resource = event.split(".")[1]!;
    const context: AuditContext = { [`${resource}_uuid`]: uuid };
    if (kind) context[`${resource}_name`] = row?.name ?? null;
    // DatabasesController's lines name the engine ($database->type(): "standalone-postgresql").
    if (event.startsWith("api.database.") && row) context.database_type = row.type.replace(/_/g, "-");
    if (row?.provider !== undefined) context.provider = row.provider;
    Object.assign(context, route.extra?.(match, answer, new URL(request.url)) ?? {});
    await sink({ orgId: audit.orgId, subjectId: audit.actor.subjectId, subjectType: audit.actor.subjectType, requestId: audit.requestId }, event, context);
  } catch {
    // Audit failures must not interrupt the action.
  }
  return response;
}
