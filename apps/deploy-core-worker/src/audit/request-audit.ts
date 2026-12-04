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
// DP-252: also /api/v1's lines of an application's, a database's and a service's variables, storages, volume
// backups and scheduled tasks, an application's previews, a database's backups, tags, shared variables,
// destinations, S3 storages and a server's proxy, Sentinel, Docker cleanup, log drains and Cloudflare Tunnel, the
// Patching page's lines, and Handler::render()'s api.auth.policy_denied (withPolicyDenialAudit()). A deleted
// sub-resource's key, path or name is read before the request (`lookups`).
//
// DP-267: the console's own lines of the proxy (Navbar), Cloudflare Tunnel, Sentinel, Docker cleanup and S3 pages.
// DP-305: the proxy configuration's lines (Server\Proxy: configuration_saved, configuration_reset).
//
// DP-272: Auditable's field changes (`changed_fields`, `changes`) from the row before and after the request
// (`model`, model-mutations.ts), and the model lines of the variables, tags, S3 and Git sources pages.
//
// DP-317: the lines the server settings, previews, database backups and storage backups pages write themselves
// (component-lines.ts: a row read before and after the request, `state`), and a tag's and a shared variable's created.
//
// DP-328: the field changes of the API's updated lines (api-lines.ts), a service database's backup lines, a tag a
// resource's Tags page creates and the shared variables the developer view creates, and Update image's line
// (component-lines.ts).
//
// DP-327 and DP-329: the Cloudflare Tunnel's and the proxy page's lines. DP-340: the failure lines of an action that ran
// (action-lines.ts) and ApiAbility's token denials (api-edge's). Not ported: the lines Coolify's jobs write (see the
// status doc's Remaining gaps).
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "../env.js";
import type { AuditContext, AuditSink } from "./audit-log.js";
import { AUDITABLE_MODELS, AUDITABLE_TABLES, databaseModel, modelMutation, type AuditableModel, type AuditRowValues } from "./model-mutations.js";
import { COMPONENT_AUDIT_ROUTES, readAuditState, type AuditStateLine, type AuditStateQuery } from "./component-lines.js";
import { API_UPDATED_FIELDS, applicationUpdatedLine, changedFieldsOf, databaseChangedFields } from "./api-lines.js";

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
  /**
   * Where the resource's uuid is: a capture group of `pattern`, or the answer's (a create); DP-252: null when the
   * line has no `<resource>_uuid` (its context is all `extra`'s).
   */
  uuid: number | "response" | null;
  /** DP-252: false when Coolify's line names no `<resource>_name` (an application's variable, storage or preview). */
  name?: boolean;
  /** DP-252: values read before the request (a deleted variable's key, a storage's mount path, a tag's name). */
  lookups?: AuditLookup[];
  /** More of the line's context, from the path, the answer and the query (DP-252: the body, the lookups, a list answer). */
  extra?: (match: RegExpMatchArray, answer: Record<string, unknown>, request: URL, more: AuditMore) => AuditContext;
  /**
   * DP-272: an Auditable model's line — its row read before and after the request gives `changed_fields` and the
   * `changes` (model-mutations.ts); an update that changed nothing writes no line. `name` is the model (a database's
   * is its row's type); `group` is where its key is (or the answer's uuid), `by` which column that key is. Without
   * `kind`, the line's `<model>_uuid` and `<model>_name` are the row's.
   */
  model?: { name: keyof typeof AUDITABLE_MODELS | "database"; group: number | "response"; by?: AuditSnapshotKey };
  /**
   * DP-317: a line a component writes itself (component-lines.ts): the row `query` finds by `key` (from the path and
   * the body) is read before the request and, by `keyAfter` (else `key`), after it; `line` decides the line's context
   * (and its event, when not the route's) from both, or that there is none.
   */
  state?: {
    query: AuditStateQuery;
    key: (match: RegExpMatchArray, body: Record<string, unknown>) => string | null;
    keyAfter?: (match: RegExpMatchArray, body: Record<string, unknown>, answer: Record<string, unknown>) => string | null;
    line: (before: AuditRowValues | null, after: AuditRowValues | null, more: { body: Record<string, unknown>; answer: Record<string, unknown>; match: RegExpMatchArray; looked: AuditContext; url: URL }) => AuditStateLine;
  };
  /** DP-328: whether the answer is one the line is written for (Update image: only when the update started). */
  when?: (answer: Record<string, unknown>) => boolean;
}

/** DP-272: the column a model's row is found by. */
export type AuditSnapshotKey = "uuid" | "id" | "name";
/** DP-272: one row of an Auditable model's table, every column. */
export type AuditSnapshotReader = (table: string, by: AuditSnapshotKey, value: string) => Promise<AuditRowValues | null>;

/** The row through withOrg(): only the org's own; the table is one of AUDITABLE_TABLES. */
export async function readAuditSnapshot(tx: SqlExecutor, table: string, by: AuditSnapshotKey, value: string): Promise<AuditRowValues | null> {
  if (!AUDITABLE_TABLES.includes(table)) return null;
  if (by === "id" && !/^\d{1,18}$/.test(value)) return null;
  const r = await tx.execute<{ v: AuditRowValues }>(`SELECT row_to_json(t) AS v FROM deploy.${table} t WHERE ${by} = $1 LIMIT 1`, [value]);
  return r.rows[0]?.v ?? null;
}

export function hyperdriveSnapshotReader(env: Env, orgId: string): AuditSnapshotReader {
  return async (table, by, value) => {
    if (!env.PLATFORM_DB) return null;
    const db = createSqlExecutor(env.PLATFORM_DB);
    try {
      return await withOrg(db, orgId, (tx) => readAuditSnapshot(tx, table, by, value));
    } finally {
      await db.dispose();
    }
  };
}

/** DP-317: a component's row (component-lines.ts), by its fixed query and key. */
export type AuditStateReader = (query: AuditStateQuery, key: string) => Promise<AuditRowValues | null>;

export function hyperdriveStateReader(env: Env, orgId: string): AuditStateReader {
  return async (query, key) => {
    if (!env.PLATFORM_DB) return null;
    const db = createSqlExecutor(env.PLATFORM_DB);
    try {
      return await withOrg(db, orgId, (tx) => readAuditState(tx, query, key));
    } finally {
      await db.dispose();
    }
  };
}

/** DP-252: the tables a lookup may read, by the path's uuid or id. */
export type AuditLookupTable =
  | "environment_variables"
  | "shared_environment_variables"
  | "local_persistent_volumes"
  | "local_file_volumes"
  | "tags"
  | "scheduled_tasks"
  | "standalone_dockers"
  | "swarm_dockers"
  | "s3_storages"
  | "servers"
  | "applications"
  | "services"
  | "scheduled_volume_backup_executions"
  | "service_databases";

/** One value read before the request: the first lookup of the same `as` that finds a row wins, with its `tag` values. */
export interface AuditLookup {
  as: string;
  table: AuditLookupTable;
  column: string;
  group: number;
  by?: "uuid" | "id";
  tag?: AuditContext;
}

export interface AuditMore {
  body: Record<string, unknown>;
  before: AuditContext;
  /** The answer when it is a list (a bulk upsert's variables). */
  list: unknown[] | null;
  /** DP-254: who asked (the request's actor) and their address as api-edge forwards it (x-actor-email). */
  actor: { subjectId: string; subjectType: string; email: string | null };
}

const U = "([^/]+)";
const any = ["GET", "POST"];

/** The console's routes (the Livewire actions Coolify audits). */
export const UI_AUDIT_ROUTES: AuditRoute[] = [
  { method: "POST", pattern: /^applications$/, event: "ui.application.created", kind: "application", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^applications/${U}$`), event: "ui.application.updated", kind: "application", uuid: 1, model: { name: "application", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^applications/${U}$`), event: "ui.application.deleted", kind: "application", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^applications/${U}/stop$`), event: "ui.application.stopped", kind: "application", uuid: 1 },
  { method: "POST", pattern: /^databases$/, event: "ui.{model}.created", kind: "database", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^databases/${U}$`), event: "ui.{model}.updated", kind: "database", uuid: 1, model: { name: "database", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}$`), event: "ui.{model}.deleted", kind: "database", uuid: 1 },
  { method: "POST", pattern: /^services$/, event: "ui.service.created", kind: "service", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^services/${U}/configuration$`), event: "ui.service.updated", kind: "service", uuid: 1, model: { name: "service", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^services/${U}/danger$`), event: "ui.service.deleted", kind: "service", uuid: 1 },
  { method: "POST", pattern: /^servers$/, event: "ui.server.created", kind: "server", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^servers/${U}$`), event: "ui.server.updated", kind: "server", uuid: 1, model: { name: "server", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^servers/${U}$`), event: "ui.server.deleted", kind: "server", uuid: 1 },
  // DP-308: Freeploy's own line (Coolify has no power cycle): the reset Hetzner was asked for.
  { method: "POST", pattern: new RegExp(`^servers/${U}/power-cycle$`), event: "ui.server.power_cycled", kind: "server", uuid: 1, extra: () => ({ provider: "hetzner", action: "reset" }) },
  // DP-333: Freeploy's own lines (Coolify creates no swap): the swap settings' changed fields, and Create swap now
  // with what the script did.
  { method: "PATCH", pattern: new RegExp(`^servers/${U}/swap$`), event: "ui.server.swap.updated", kind: "server", uuid: 1, extra: (_m, a) => ({ changed_fields: Array.isArray(a.changedFields) ? a.changedFields : [] }) },
  { method: "POST", pattern: new RegExp(`^servers/${U}/swap/create$`), event: "ui.server.swap_created", kind: "server", uuid: 1, extra: (_m, a) => ({ result: str(a.result), size_mb: typeof a.sizeMb === "number" ? a.sizeMb : null }) },
  { method: "POST", pattern: /^private-keys(?:\/generate)?$/, event: "ui.private_key.created", kind: "private_key", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^private-keys/${U}$`), event: "ui.private_key.updated", kind: "private_key", uuid: 1, model: { name: "private_key", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^private-keys/${U}$`), event: "ui.private_key.deleted", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^private-keys/${U}/rotate$`), event: "ui.private_key.rotation_started", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: /^projects$/, event: "ui.project.created", kind: "project", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^projects/${U}$`), event: "ui.project.updated", kind: "project", uuid: 1, model: { name: "project", group: 1 } },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}$`), event: "ui.project.deleted", kind: "project", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^projects/${U}/environments$`), event: "ui.environment.created", kind: "environment", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "ui.environment.updated", kind: "environment", uuid: 2, model: { name: "environment", group: 2 } },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "ui.environment.deleted", kind: "environment", uuid: 2 },
  { method: "POST", pattern: /^cloud-tokens$/, event: "ui.cloud_token.created", kind: "cloud_token", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "ui.cloud_token.updated", kind: "cloud_token", uuid: 1 },
  { method: "DELETE", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "ui.cloud_token.deleted", kind: "cloud_token", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^cloud-tokens/${U}/validate$`), event: "ui.cloud_token.validated", kind: "cloud_token", uuid: 1, extra: (_m, a) => ("valid" in a ? { valid: Boolean(a.valid) } : {}) },
  // DP-254: the scan gate's Deploy anyway (DeploymentImageScan::logGateBypass()). Coolify writes it when the queued
  // deployment settles the gate, with the user stored as scan_gate_bypassed_by; Freeploy stores no user there (its
  // users are not deploy rows, DEPLOY_ANYWAY_MEMBER), so the line is written once the request queued the deployment,
  // with the request's actor and the new deployment's uuid. The actor's name is not known to deploy-core-worker.
  {
    method: "POST",
    pattern: new RegExp(`^applications/${U}/deployments/${U}/deploy-anyway$`),
    event: "ui.application.image_scan_gate_bypassed",
    kind: "application",
    uuid: 1,
    name: false,
    extra: (_m, a, _u, { actor }) => ({ deployment_uuid: str(a.deploymentUuid), user_id: actor.subjectId, actor_id: actor.subjectId, actor_name: null, actor_email: actor.email }),
  },
  // DP-252: the Patching page (ManagesServerPackageUpdates::auditPatchAction(): the server's uuid and name).
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/security/patches/update$`),
    event: "ui.server.packages_update_requested",
    kind: "server",
    uuid: 1,
    extra: (_m, _a, _u, { body }) => ({ packages: body.all === true ? "all" : typeof body.package === "string" ? [body.package] : Array.isArray(body.packages) ? body.packages : [] }),
  },
  { method: "POST", pattern: new RegExp(`^servers/${U}/security/patches/remove-unused$`), event: "ui.server.packages_update_requested", kind: "server", uuid: 1, extra: () => ({ packages: "unused" }) },
  { method: "POST", pattern: new RegExp(`^servers/${U}/security/patches/reboot$`), event: "ui.server.reboot_requested", kind: "server", uuid: 1, extra: () => ({ result: "started" }) },
  { method: "POST", pattern: new RegExp(`^servers/${U}/security/patches/settings$`), event: "ui.server.patch_settings_updated", kind: "server", uuid: 1 },
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/security/patches/auto-security-updates$`),
    event: "ui.server.auto_security_updates_updated",
    kind: "server",
    uuid: 1,
    extra: (_m, a, _u, { body }) => ({ enabled: a.autoSecurityUpdates === true, time: str(body.time)?.trim() ?? null, result: "success" }),
  },
  // DP-267: the console's own lines of the proxy (Server\Navbar), Cloudflare Tunnel, Sentinel, Docker cleanup and S3
  // pages. A proxy line names the server (Navbar's context), read before the request.
  ...(["started", "restarted", "stopped"] as const).map(
    (action): AuditRoute => ({
      method: "POST",
      pattern: new RegExp(`^servers/${U}/proxy/${action === "started" ? "start" : action === "restarted" ? "restart" : "stop"}$`),
      event: `ui.proxy.${action}`,
      kind: null,
      uuid: null,
      lookups: [{ as: "server_name", table: "servers", column: "name", group: 1 }],
      // Navbar::stop(true): the console's Stop Proxy is the forced stop.
      extra: (m, _a, _u, { before }) => ({ server_uuid: decodeURIComponent(m[1]!), server_name: before.server_name ?? null, ...(action === "stopped" ? { force: true } : {}) }),
    }),
  ),
  // DP-305: Server\Proxy::submit() and resetProxyConfiguration(): proxyAuditContext() (the server's uuid and name).
  ...(["saved", "reset"] as const).map(
    (action): AuditRoute => ({
      method: "POST",
      pattern: new RegExp(`^servers/${U}/proxy/configuration/${action === "saved" ? "save" : "reset"}$`),
      event: `ui.server.proxy.configuration_${action}`,
      kind: null,
      uuid: null,
      lookups: [{ as: "server_name", table: "servers", column: "name", group: 1 }],
      extra: (m, _a, _u, { before }) => ({ server_uuid: decodeURIComponent(m[1]!), server_name: before.server_name ?? null }),
    }),
  ),
  { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/manual$`), event: "ui.server.cloudflare_tunnel.enabled", kind: "server", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/disable$`), event: "ui.server.cloudflare_tunnel.disabled", kind: "server", uuid: 1 },
  // DP-327: CloudflareTunnel's configuration and update lines (auditContext(): the server, and the setup's SSH domain
  // and token). A DNS conflict answers 409, so its setup, which started nothing, writes no line.
  { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/automated$`), event: "ui.server.cloudflare_tunnel.configuration_started", kind: "server", uuid: 1, extra: (_m, a) => ({ ssh_domain: str(a.sshDomain) ?? "" }) },
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/api$`),
    event: "ui.server.cloudflare_tunnel.api_configuration_started",
    kind: "server",
    uuid: 1,
    extra: (_m, a) => ({ ssh_domain: str(a.sshDomain) ?? "", integration_token_uuid: str(a.integrationTokenUuid) ?? null }),
  },
  { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/update$`), event: "ui.server.cloudflare_tunnel.update_started", kind: "server", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^servers/${U}/sentinel/restart$`), event: "ui.server.sentinel.restarted", kind: "server", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^servers/${U}/sentinel/regenerate-token$`), event: "ui.server.sentinel.token_regenerated", kind: "server", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^servers/${U}/sentinel/restore-defaults$`), event: "ui.server.sentinel.defaults_restored", kind: "server", uuid: 1 },
  {
    method: "POST",
    pattern: new RegExp(`^servers/${U}/docker-cleanup/run$`),
    event: "ui.server.docker_cleanup_started",
    kind: "server",
    uuid: 1,
    extra: (_m, a) => ({ delete_unused_volumes: a.deleteUnusedVolumes === true, delete_unused_networks: a.deleteUnusedNetworks === true }),
  },
  // S3Storage is Auditable: its created and deleted lines carry no changed fields.
  { method: "POST", pattern: /^storages$/, event: "ui.s3_storage.created", kind: null, uuid: "response", model: { name: "s3_storage", group: "response" }, extra: (_m, a, _u, { body }) => ({ s3_storage_name: str(a.name ?? body.name), changed_fields: [] }) },
  {
    method: "DELETE",
    pattern: new RegExp(`^storages/${U}$`),
    event: "ui.s3_storage.deleted",
    kind: null,
    uuid: 1,
    model: { name: "s3_storage", group: 1 },
    lookups: [{ as: "s3_storage_name", table: "s3_storages", column: "name", group: 1 }],
    extra: (_m, _a, _u, { before }) => ({ s3_storage_name: before.s3_storage_name ?? null, changed_fields: [] }),
  },
  // DP-272: the Auditable models of the variables, tags, S3 and Git sources pages (recordAuditMutation()): the line
  // names the row, with the columns the request changed.
  { method: "PATCH", pattern: new RegExp(`^storages/${U}$`), event: "ui.s3_storage.updated", kind: null, uuid: null, model: { name: "s3_storage", group: 1 } },
  ...auditableRoutes("environment_variable", new RegExp(`^(?:applications|databases|services)/${U}/environment-variables$`), new RegExp(`^(?:applications|databases|services)/${U}/environment-variables/(?!settings$|dev$)([^/]+)$`), 2),
  { method: "PATCH", pattern: /^shared-variables\/(.+)\/(\d{1,18})$/, event: "ui.shared_environment_variable.updated", kind: null, uuid: null, model: { name: "shared_environment_variable", group: 2, by: "id" } },
  { method: "DELETE", pattern: /^shared-variables\/(.+)\/(\d{1,18})$/, event: "ui.shared_environment_variable.deleted", kind: null, uuid: null, model: { name: "shared_environment_variable", group: 2, by: "id" } },
  { method: "DELETE", pattern: new RegExp(`^tags/${U}$`), event: "ui.tag.deleted", kind: null, uuid: null, model: { name: "tag", group: 1, by: "name" } },
  // DP-317: Tag::create() on the Tags page (the answer names the tag) and a shared variable's saveKey (its id).
  { method: "POST", pattern: /^tags$/, event: "ui.tag.created", kind: null, uuid: null, model: { name: "tag", group: "response", by: "name" } },
  { method: "POST", pattern: /^shared-variables\/(team|(?:project|environment|server)\/[^/]+)$/, event: "ui.shared_environment_variable.created", kind: null, uuid: null, model: { name: "shared_environment_variable", group: "response", by: "id" } },
  ...COMPONENT_AUDIT_ROUTES,
  ...auditableRoutes("github_app", /^sources$/, new RegExp(`^sources/github/${U}$`), 1),
  ...auditableRoutes("gitlab_app", /^sources\/gitlab$/, new RegExp(`^sources/gitlab/${U}$`), 1),
  ...auditableRoutes("gitea_app", /^sources\/gitea$/, new RegExp(`^sources/gitea/${U}$`), 1),
];

/** DP-272: an Auditable model's created (POST, the answer's uuid), updated (PATCH) and deleted (DELETE) lines. */
function auditableRoutes(model: keyof typeof AUDITABLE_MODELS, collection: RegExp, one: RegExp, group: number): AuditRoute[] {
  return [
    { method: "POST", pattern: collection, event: `ui.${model}.created`, kind: null, uuid: null, model: { name: model, group: "response" } },
    { method: "PATCH", pattern: one, event: `ui.${model}.updated`, kind: null, uuid: null, model: { name: model, group } },
    { method: "DELETE", pattern: one, event: `ui.${model}.deleted`, kind: null, uuid: null, model: { name: model, group } },
  ];
}

/** Coolify's /api/v1 (the controllers' auditLog() lines). */
export const API_AUDIT_ROUTES: AuditRoute[] = [
  { method: "POST", pattern: /^applications\/(?:public|private-github-app|private-deploy-key|dockerfile|dockerimage|dockercompose)$/, event: "api.application.created", kind: "application", uuid: "response" },
  // DP-328: the field changes of the API's updated lines (api-lines.ts).
  {
    method: "PATCH",
    pattern: new RegExp(`^applications/${U}$`),
    event: "api.application.updated",
    kind: "application",
    uuid: 1,
    state: { query: "application_with_settings_by_uuid", key: (m) => decodeURIComponent(m[1]!), line: (before, after) => applicationUpdatedLine(before, after) },
  },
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
  { method: "PATCH", pattern: new RegExp(`^databases/${U}$`), event: "api.database.updated", kind: "database", uuid: 1, extra: (_m, _a, _u, { body }) => databaseChangedFields(body) },
  { method: "DELETE", pattern: new RegExp(`^databases/${U}$`), event: "api.database.deleted", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/start$`), event: "api.database.started", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/restart$`), event: "api.database.restarted", kind: "database", uuid: 1 },
  { method: any, pattern: new RegExp(`^databases/${U}/stop$`), event: "api.database.stopped", kind: "database", uuid: 1 },
  { method: "POST", pattern: /^services$/, event: "api.service.created", kind: "service", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^services/${U}$`), event: "api.service.updated", kind: "service", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.service)(body) },
  { method: "DELETE", pattern: new RegExp(`^services/${U}$`), event: "api.service.deleted", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/start$`), event: "api.service.deployed", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/restart$`), event: "api.service.restarted", kind: "service", uuid: 1 },
  { method: any, pattern: new RegExp(`^services/${U}/stop$`), event: "api.service.stopped", kind: "service", uuid: 1 },
  { method: "POST", pattern: /^servers$/, event: "api.server.created", kind: "server", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^servers/${U}$`), event: "api.server.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.server)(body) },
  { method: "DELETE", pattern: new RegExp(`^servers/${U}$`), event: "api.server.deleted", kind: "server", uuid: 1 },
  { method: "GET", pattern: new RegExp(`^servers/${U}/validate$`), event: "api.server.validated", kind: "server", uuid: 1 },
  { method: "POST", pattern: /^security\/keys$/, event: "api.private_key.created", kind: "private_key", uuid: "response" },
  { method: "PATCH", pattern: /^security\/keys$/, event: "api.private_key.updated", kind: "private_key", uuid: "response", extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.private_key)(body) },
  { method: "DELETE", pattern: new RegExp(`^security/keys/${U}$`), event: "api.private_key.deleted", kind: "private_key", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^projects/${U}/environments$`), event: "api.project.environment_created", kind: "project", uuid: 1, extra: (_m, a) => ({ environment_uuid: a.uuid ?? null }) },
  { method: "DELETE", pattern: new RegExp(`^projects/${U}/environments/${U}$`), event: "api.project.environment_deleted", kind: "project", uuid: 1, extra: (m) => ({ environment: decodeURIComponent(m[2]!) }) },
  { method: "POST", pattern: new RegExp(`^deployments/${U}/cancel$`), event: "api.deployment.cancelled", kind: null, uuid: 1 },
  { method: "POST", pattern: /^cloud-tokens$/, event: "api.cloud_token.created", kind: "cloud_token", uuid: "response" },
  { method: "PATCH", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "api.cloud_token.updated", kind: "cloud_token", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.cloud_token)(body) },
  { method: "DELETE", pattern: new RegExp(`^cloud-tokens/${U}$`), event: "api.cloud_token.deleted", kind: "cloud_token", uuid: 1 },
  { method: "POST", pattern: new RegExp(`^cloud-tokens/${U}/validate$`), event: "api.cloud_token.validated", kind: "cloud_token", uuid: 1, extra: (_m, a) => ("valid" in a ? { valid: Boolean(a.valid) } : {}) },
  ...resourcePartRoutes(),
  ...settingsRoutes(),
];

/** (bool) of a request value */
const bool = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === "" || v === "0");
const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v));

/**
 * DP-252: the lines of an application's, a database's and a service's variables, storages and volume backups, an
 * application's previews and a database's backups (Applications-, Databases-, ServicesController, VolumeBackupsController).
 */
function resourcePartRoutes(): AuditRoute[] {
  const routes: AuditRoute[] = [];
  for (const [path, resource] of [["applications", "application"], ["databases", "database"], ["services", "service"]] as const) {
    const kind = resource;
    const preview = (b: Record<string, unknown>): AuditContext => (resource === "application" ? { is_preview: bool(b.is_preview) } : {});
    routes.push(
      { method: "POST", pattern: new RegExp(`^${path}/${U}/envs$`), event: `api.${resource}.env_created`, kind, uuid: 1, name: false, extra: (_m, a, _u, { body }) => ({ env_uuid: str(a.uuid), env_key: str(body.key), ...preview(body) }) },
      { method: "PATCH", pattern: new RegExp(`^${path}/${U}/envs/bulk$`), event: `api.${resource}.env_bulk_upserted`, kind, uuid: 1, name: false, extra: (_m, _a, _u, { list }) => ({ env_count: list?.length ?? 0 }) },
      { method: "PATCH", pattern: new RegExp(`^${path}/${U}/envs$`), event: `api.${resource}.env_updated`, kind, uuid: 1, name: false, extra: (_m, a, _u, { body }) => ({ env_uuid: str(a.uuid), env_key: str(a.key ?? body.key), ...preview(body) }) },
      {
        method: "DELETE",
        pattern: new RegExp(`^${path}/${U}/envs/${U}$`),
        event: `api.${resource}.env_deleted`,
        kind,
        uuid: 1,
        name: false,
        lookups: [{ as: "env_key", table: "environment_variables", column: "key", group: 2 }],
        extra: (m, _a, _u, { before }) => ({ env_uuid: decodeURIComponent(m[2]!), env_key: before.env_key ?? null }),
      },
      { method: "POST", pattern: new RegExp(`^${path}/${U}/storages$`), event: `api.${resource}.storage_created`, kind, uuid: 1, name: false, extra: (_m, a, _u, { body }) => ({ storage_uuid: str(a.uuid), storage_id: a.id ?? null, storage_type: str(body.type), mount_path: str(a.mount_path ?? body.mount_path) }) },
      { method: "PATCH", pattern: new RegExp(`^${path}/${U}/storages$`), event: `api.${resource}.storage_updated`, kind, uuid: 1, name: false, extra: (_m, a, _u, { body }) => ({ storage_uuid: str(a.uuid), storage_id: a.id ?? null, storage_type: str(body.type), mount_path: str(a.mount_path) }) },
      {
        method: "DELETE",
        pattern: new RegExp(`^${path}/${U}/storages/${U}$`),
        event: `api.${resource}.storage_deleted`,
        kind,
        uuid: 1,
        name: false,
        lookups: [
          { as: "mount_path", table: "local_persistent_volumes", column: "mount_path", group: 2, tag: { storage_type: "persistent" } },
          { as: "mount_path", table: "local_file_volumes", column: "mount_path", group: 2, tag: { storage_type: "file" } },
        ],
        extra: (m, _a, _u, { before }) => ({ storage_uuid: decodeURIComponent(m[2]!), storage_type: before.storage_type ?? null, mount_path: before.mount_path ?? null }),
      },
      // VolumeBackupsController: the line's resource is the volume backup; the owner is resource_type/resource_uuid.
      { method: "PUT", pattern: new RegExp(`^${path}/${U}/storages/${U}/backups$`), event: "api.volume_backup.schedule_set", kind: null, uuid: null, extra: (m, a) => ({ resource_type: resource, resource_uuid: decodeURIComponent(m[1]!), storage_uuid: decodeURIComponent(m[2]!), backup_uuid: str(a.uuid) }) },
      { method: "DELETE", pattern: new RegExp(`^${path}/${U}/storages/${U}/backups$`), event: "api.volume_backup.schedule_deleted", kind: null, uuid: null, extra: (m, a) => ({ resource_type: resource, resource_uuid: decodeURIComponent(m[1]!), storage_uuid: decodeURIComponent(m[2]!), backup_uuid: str(a.uuid) }) },
      { method: "POST", pattern: new RegExp(`^${path}/${U}/storages/${U}/backups/run$`), event: "api.volume_backup.run", kind: null, uuid: null, extra: (m, a) => ({ resource_type: resource, resource_uuid: decodeURIComponent(m[1]!), storage_uuid: decodeURIComponent(m[2]!), backup_uuid: str(a.uuid ?? a.backup_uuid) }) },
    );
  }
  // ScheduledTasksController
  for (const [path, resource] of [["applications", "application"], ["services", "service"]] as const) {
    const owner = (m: RegExpMatchArray): AuditContext => ({ resource_type: resource, resource_uuid: decodeURIComponent(m[1]!) });
    const taskName: AuditLookup[] = [{ as: "task_name", table: "scheduled_tasks", column: "name", group: 2 }];
    routes.push(
      { method: "POST", pattern: new RegExp(`^${path}/${U}/scheduled-tasks$`), event: "api.scheduled_task.created", kind: null, uuid: null, extra: (m, a, _u, { body }) => ({ task_uuid: str(a.uuid), task_name: str(a.name ?? body.name), ...owner(m) }) },
      { method: "PATCH", pattern: new RegExp(`^${path}/${U}/scheduled-tasks/${U}$`), event: "api.scheduled_task.updated", kind: null, uuid: null, lookups: taskName, extra: (m, a, _u, { before }) => ({ task_uuid: decodeURIComponent(m[2]!), task_name: str(a.name ?? before.task_name), ...owner(m) }) },
      { method: "DELETE", pattern: new RegExp(`^${path}/${U}/scheduled-tasks/${U}$`), event: "api.scheduled_task.deleted", kind: null, uuid: null, lookups: taskName, extra: (m, _a, _u, { before }) => ({ task_uuid: decodeURIComponent(m[2]!), task_name: before.task_name ?? null, ...owner(m) }) },
      { method: "POST", pattern: new RegExp(`^${path}/${U}/scheduled-tasks/${U}/execute$`), event: "api.scheduled_task.executed", kind: null, uuid: null, lookups: taskName, extra: (m, _a, _u, { before }) => ({ task_uuid: decodeURIComponent(m[2]!), task_name: before.task_name ?? null, ...owner(m) }) },
    );
  }
  routes.push(
    // ApplicationPreviewsController::store, ApplicationsController's preview update and delete.
    { method: "POST", pattern: new RegExp(`^applications/${U}/previews$`), event: "api.application.preview_created", kind: "application", uuid: 1, name: false, extra: (_m, _a, _u, { body }) => ({ pull_request_id: body.pull_request_id ?? null }) },
    { method: "PATCH", pattern: new RegExp(`^applications/${U}/previews/(\\d+)$`), event: "api.application.preview_updated", kind: "application", uuid: 1, name: false, extra: (m, _a, _u, { body }) => ({ pull_request_id: Number(m[2]), changed_fields: ["docker_compose_domains" in body ? "docker_compose_domains" : "domains"] }) },
    { method: "DELETE", pattern: new RegExp(`^applications/${U}/previews/(\\d+)$`), event: "api.application.preview_deleted", kind: "application", uuid: 1, name: false, extra: (m) => ({ pull_request_id: Number(m[2]) }) },
    // DatabasesController's backups.
    { method: "POST", pattern: new RegExp(`^databases/${U}/backups$`), event: "api.database.backup_created", kind: "database", uuid: 1, name: false, extra: (_m, a, _u, { body }) => ({ backup_uuid: str(a.uuid), frequency: str(body.frequency), save_s3: bool(body.save_s3), backup_now: bool(body.backup_now) }) },
    { method: "PATCH", pattern: new RegExp(`^databases/${U}/backups/${U}$`), event: "api.database.backup_updated", kind: null, uuid: null, extra: (m, _a, _u, { body }) => ({ backup_uuid: decodeURIComponent(m[2]!), ...changedFieldsOf(API_UPDATED_FIELDS.backup)(body), backup_now: bool(body.backup_now) }) },
    { method: "DELETE", pattern: new RegExp(`^databases/${U}/backups/${U}$`), event: "api.database.backup_deleted", kind: "database", uuid: 1, name: false, extra: (m, _a, url) => ({ backup_uuid: decodeURIComponent(m[2]!), delete_s3: ["1", "true"].includes(url.searchParams.get("delete_s3") ?? "") }) },
    {
      method: "DELETE",
      pattern: new RegExp(`^databases/${U}/backups/${U}/executions/${U}$`),
      event: "api.database.backup_execution_deleted",
      kind: "database",
      uuid: 1,
      name: false,
      extra: (m, _a, url) => ({ backup_uuid: decodeURIComponent(m[2]!), execution_uuid: decodeURIComponent(m[3]!), delete_s3: ["1", "true"].includes(url.searchParams.get("delete_s3") ?? "") }),
    },
  );
  return routes;
}

/** DP-252: tags, shared variables, destinations, S3 storages and a server's proxy, Sentinel, Docker cleanup, log drains and tunnel. */
function settingsRoutes(): AuditRoute[] {
  const routes: AuditRoute[] = [
    // TagsController
    { method: "POST", pattern: /^tags$/, event: "api.tag.created", kind: null, uuid: "response", extra: (_m, a, _u, { body }) => ({ tag_name: str(a.name ?? body.name) }) },
    { method: "PATCH", pattern: new RegExp(`^tags/${U}$`), event: "api.tag.updated", kind: null, uuid: 1, extra: (_m, a, _u, { body }) => ({ tag_name: str(a.name ?? body.name), changed_fields: ["name"] }) },
    { method: "DELETE", pattern: new RegExp(`^tags/${U}$`), event: "api.tag.deleted", kind: null, uuid: 1, lookups: [{ as: "tag_name", table: "tags", column: "name", group: 1 }], extra: (_m, _a, _u, { before }) => ({ tag_name: before.tag_name ?? null }) },
    // DestinationsController
    {
      method: "POST",
      pattern: new RegExp(`^servers/${U}/destinations$`),
      event: "api.destination.created",
      kind: null,
      uuid: "response",
      extra: (m, a, _u, { body }) => ({ destination_name: str(a.name ?? body.name), destination_type: str(body.type ?? "standalone"), server_uuid: decodeURIComponent(m[1]!) }),
    },
    {
      method: "PATCH",
      pattern: new RegExp(`^destinations/${U}$`),
      event: "api.destination.updated",
      kind: null,
      uuid: 1,
      lookups: [
        { as: "destination_type", table: "standalone_dockers", column: "uuid", group: 1, tag: { destination_type: "standalone" } },
        { as: "destination_type", table: "swarm_dockers", column: "uuid", group: 1, tag: { destination_type: "swarm" } },
      ],
      extra: (_m, a, _u, { body, before }) => ({ destination_name: str(a.name ?? body.name), destination_type: before.destination_type ?? null, changed_fields: ["name"] }),
    },
    {
      method: "DELETE",
      pattern: new RegExp(`^destinations/${U}$`),
      event: "api.destination.deleted",
      kind: null,
      uuid: 1,
      lookups: [
        { as: "destination_name", table: "standalone_dockers", column: "name", group: 1, tag: { destination_type: "standalone" } },
        { as: "destination_name", table: "swarm_dockers", column: "name", group: 1, tag: { destination_type: "swarm" } },
      ],
      extra: (_m, _a, _u, { before }) => ({ destination_name: before.destination_name ?? null, destination_type: before.destination_type ?? null }),
    },
    // S3StoragesController
    { method: "POST", pattern: /^s3-storages$/, event: "api.s3_storage.created", kind: null, uuid: "response", extra: (_m, a, _u, { body }) => ({ s3_storage_name: str(a.name ?? body.name) }) },
    { method: "PATCH", pattern: new RegExp(`^s3-storages/${U}$`), event: "api.s3_storage.updated", kind: null, uuid: 1, lookups: [{ as: "s3_storage_name", table: "s3_storages", column: "name", group: 1 }], extra: (_m, a, _u, { before, body }) => ({ s3_storage_name: str(a.name ?? before.s3_storage_name), ...changedFieldsOf(API_UPDATED_FIELDS.s3_storage)(body) }) },
    { method: "DELETE", pattern: new RegExp(`^s3-storages/${U}$`), event: "api.s3_storage.deleted", kind: null, uuid: 1, lookups: [{ as: "s3_storage_name", table: "s3_storages", column: "name", group: 1 }], extra: (_m, _a, _u, { before }) => ({ s3_storage_name: before.s3_storage_name ?? null }) },
    {
      method: "POST",
      pattern: new RegExp(`^s3-storages/${U}/validate$`),
      event: "api.s3_storage.validated",
      kind: null,
      uuid: 1,
      lookups: [{ as: "s3_storage_name", table: "s3_storages", column: "name", group: 1 }],
      extra: (_m, a, _u, { before }) => ({ s3_storage_name: before.s3_storage_name ?? null, ...("valid" in a ? { valid: Boolean(a.valid) } : {}) }),
    },
    // ServerProxyController, ServerSentinelController, ServerDockerCleanupController, ServerLogDrainsController,
    // ServerCloudflareTunnelController: the server's uuid and name.
    { method: "PATCH", pattern: new RegExp(`^servers/${U}/proxy$`), event: "api.server.proxy.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.proxy)(body) },
    { method: "PUT", pattern: new RegExp(`^servers/${U}/proxy/configuration$`), event: "api.server.proxy.configuration_saved", kind: "server", uuid: 1 },
    { method: "POST", pattern: new RegExp(`^servers/${U}/proxy/restart$`), event: "api.server.proxy.restarted", kind: "server", uuid: 1 },
    { method: "PATCH", pattern: new RegExp(`^servers/${U}/sentinel$`), event: "api.server.sentinel.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.sentinel)(body) },
    { method: "PATCH", pattern: new RegExp(`^servers/${U}/docker-cleanup$`), event: "api.server.docker_cleanup.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.docker_cleanup)(body) },
    {
      method: "POST",
      pattern: new RegExp(`^servers/${U}/docker-cleanup/run$`),
      event: "api.server.docker_cleanup.run",
      kind: "server",
      uuid: 1,
      extra: (_m, _a, _u, { body }) => ({ delete_unused_volumes: bool(body.delete_unused_volumes), delete_unused_networks: bool(body.delete_unused_networks) }),
    },
    { method: "PATCH", pattern: new RegExp(`^servers/${U}/log-drains$`), event: "api.server.log_drains.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => changedFieldsOf(API_UPDATED_FIELDS.log_drains)(body) },
    { method: "PATCH", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel$`), event: "api.server.cloudflare_tunnel.updated", kind: "server", uuid: 1, extra: (_m, _a, _u, { body }) => ({ is_cloudflare_tunnel: bool(body.is_cloudflare_tunnel) }) },
    { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/enable$`), event: "api.server.cloudflare_tunnel.enabled", kind: "server", uuid: 1 },
    { method: "POST", pattern: new RegExp(`^servers/${U}/cloudflare-tunnel/disable$`), event: "api.server.cloudflare_tunnel.disabled", kind: "server", uuid: 1 },
  ];
  // SharedEnvironmentVariablesController: the four scopes.
  const scopes: Array<[string, string]> = [
    ["team/envs", "team"],
    [`projects/${U}/envs`, "project"],
    [`projects/${U}/environments/${U}/envs`, "environment"],
    [`servers/${U}/envs`, "server"],
  ];
  for (const [base, type] of scopes) {
    const idGroup = (base.match(/\(/g) ?? []).length + 1;
    const lookups: AuditLookup[] = [{ as: "env_key", table: "shared_environment_variables", column: "key", group: idGroup, by: "id" }];
    routes.push(
      { method: "POST", pattern: new RegExp(`^${base}$`), event: "api.shared_env.created", kind: null, uuid: null, extra: (_m, a, _u, { body }) => ({ env_id: a.id ?? null, env_key: str(a.key ?? body.key), type }) },
      { method: "PATCH", pattern: new RegExp(`^${base}/${U}$`), event: "api.shared_env.updated", kind: null, uuid: null, lookups, extra: (m, a, _u, { before }) => ({ env_id: a.id ?? phpId(m[idGroup]), env_key: str(a.key ?? before.env_key), type }) },
      { method: "DELETE", pattern: new RegExp(`^${base}/${U}$`), event: "api.shared_env.deleted", kind: null, uuid: null, lookups, extra: (m, _a, _u, { before }) => ({ env_id: phpId(m[idGroup]), env_key: before.env_key ?? null, type }) },
    );
  }
  return routes;
}

/** A path id as Coolify's route parameter holds it: its int when numeric. */
const phpId = (v: string | undefined): unknown => (v !== undefined && /^\d+$/.test(v) ? Number(v) : (v ?? null));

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

/** DP-252: one column of a row of the org, by its uuid or id; null when there is none. */
export type AuditFieldReader = (table: AuditLookupTable, column: string, by: "uuid" | "id", value: string) => Promise<unknown>;

const LOOKUP_TABLES: readonly AuditLookupTable[] = ["environment_variables", "shared_environment_variables", "local_persistent_volumes", "local_file_volumes", "tags", "scheduled_tasks", "standalone_dockers", "swarm_dockers", "s3_storages", "servers", "applications", "services", "scheduled_volume_backup_executions", "service_databases"];

/** One column of a row of the org, through withOrg() (row-level security). The table and column are the routes' own. */
export async function readAuditField(tx: SqlExecutor, table: AuditLookupTable, column: string, by: "uuid" | "id", value: string): Promise<unknown> {
  if (!LOOKUP_TABLES.includes(table) || !/^[a-z_]+$/.test(column)) return null;
  if (by === "id" && !/^\d+$/.test(value)) return null;
  const r = await tx.execute<{ v: unknown }>(`SELECT ${column} AS v FROM deploy.${table} WHERE ${by} = $1 LIMIT 1`, [value]);
  return r.rows[0] ? r.rows[0].v : null;
}

export function hyperdriveFieldReader(env: Env, orgId: string): AuditFieldReader {
  return async (table, column, by, value) => {
    if (!env.PLATFORM_DB) return null;
    const db = createSqlExecutor(env.PLATFORM_DB);
    try {
      return await withOrg(db, orgId, (tx) => readAuditField(tx, table, column, by, value));
    } finally {
      await db.dispose();
    }
  };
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

/** Laravel's default AuthorizationException message, which Handler::render() answers as Coolify's own words. */
const DEFAULT_DENIAL = "This action is unauthorized.";
const DENIAL_ANSWER = "You are not authorized to perform this action.";

/**
 * DP-252: Handler::render()'s `api.auth.policy_denied` (warning): an /api/v1 request a policy refused — the 403 with
 * `error: "Unauthorized"` — with the policy's message (`reason`, Laravel's default where the answer is Coolify's) and
 * the request's path (`route`: Coolify's API routes have no names). Never changes the answer.
 */
export async function withPolicyDenialAudit(response: Response, audit: Pick<RequestAudit, "path" | "orgId" | "actor" | "requestId">, sink: AuditSink): Promise<Response> {
  if (response.status !== 403) return response;
  try {
    const body: unknown = await response.clone().json();
    const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (b.error !== "Unauthorized" || typeof b.message !== "string") return response;
    const reason = b.message === DENIAL_ANSWER ? DEFAULT_DENIAL : b.message;
    await sink({ orgId: audit.orgId, subjectId: audit.actor.subjectId, subjectType: audit.actor.subjectType, requestId: audit.requestId }, "api.auth.policy_denied", { reason, route: `api/v1/${audit.path}` }, "warning");
  } catch {
    // Audit failures must not interrupt the request.
  }
  return response;
}

/** DP-252: the answer when it is a list (/api/v1's body, or the console's `data`). */
async function listOf(response: Response): Promise<unknown[] | null> {
  try {
    const body: unknown = await response.clone().json();
    if (Array.isArray(body)) return body;
    const data = body && typeof body === "object" ? (body as Record<string, unknown>).data : undefined;
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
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
  fields: AuditFieldReader | null = null,
  snapshots: AuditSnapshotReader | null = null,
  states: AuditStateReader | null = null,
): Promise<Response> {
  const found = matchAuditRoute(audit.routes, request.method, audit.path);
  if (!found) return handle();
  const { route, match } = found;
  const pathUuid = typeof route.uuid === "number" ? decodeURIComponent(match[route.uuid] ?? "") : null;
  const kind = route.kind;
  const named = route.name !== false;
  let before: AuditRow | null = null;
  const looked: AuditContext = {};
  let body: Record<string, unknown> = {};
  // DP-272: an Auditable model's row before the request (its key in the path).
  const modelKey = route.model && typeof route.model.group === "number" ? decodeURIComponent(match[route.model.group] ?? "") : null;
  let modelSpec: AuditableModel | null = route.model && route.model.name !== "database" ? AUDITABLE_MODELS[route.model.name]! : null;
  let modelBefore: AuditRowValues | null = null;
  let stateKey: string | null = null;
  let stateBefore: AuditRowValues | null = null;
  try {
    // DP-252: the request's own fields (the handler reads the request itself).
    if ((route.extra || route.state) && request.method !== "GET" && request.method !== "DELETE") {
      const parsed: unknown = await request.clone().json().catch(() => null);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    }
    if (pathUuid && kind && named) before = await rows(kind, pathUuid);
    for (const l of route.lookups ?? []) {
      if (fields === null || looked[l.as] !== undefined) continue;
      const value = decodeURIComponent(match[l.group] ?? "");
      const v = value === "" ? null : await fields(l.table, l.column, l.by ?? "uuid", value);
      if (v !== null && v !== undefined) Object.assign(looked, { [l.as]: v }, l.tag ?? {});
    }
    if (route.model?.name === "database" && before) modelSpec = databaseModel(before.type);
    if (snapshots && modelSpec && modelKey) modelBefore = await snapshots(modelSpec.table, route.model!.by ?? "uuid", modelKey);
    // DP-317: the component's row before the request.
    stateKey = route.state ? route.state.key(match, body) : null;
    if (states && route.state && stateKey) stateBefore = await states(route.state.query, stateKey);
  } catch {
    before = null;
  }
  const response = await handle();
  if (response.status < 200 || response.status >= 300) return response;
  try {
    // DP-272: recordAuditMutation()'s field changes, from the row before and after.
    let mutation: ReturnType<typeof modelMutation> | undefined;
    let modelRow: AuditRowValues | null = modelBefore;
    if (route.model && snapshots && modelSpec) {
      const action = route.event.split(".").pop() as "created" | "updated" | "deleted";
      // A create's key is the answer's (its uuid, or the column `by` names: a tag's name, a shared variable's id).
      const key = modelKey ?? (route.model.group === "response" ? str((await answerOf(response))[route.model.by ?? "uuid"]) : null);
      const after = action === "deleted" || !key ? null : await snapshots(modelSpec.table, route.model.by ?? "uuid", key);
      mutation = modelMutation(action, modelSpec, modelBefore, after);
      // An update that changed nothing: Auditable writes no line.
      if (mutation === null) return response;
      modelRow = after ?? modelBefore;
    }
    const answer = await answerOf(response);
    // DP-328: a line written only for some answers.
    if (route.when && !route.when(answer)) return response;
    // DP-317: the component's row after the request decides its line.
    let stateLine: AuditStateLine | undefined;
    if (route.state) {
      if (!states) return response;
      const keyAfter = route.state.keyAfter ? route.state.keyAfter(match, body, answer) : stateKey;
      const stateAfter = keyAfter ? await states(route.state.query, keyAfter) : null;
      stateLine = route.state.line(stateBefore, stateAfter, { body, answer, match, looked, url: new URL(request.url) });
      if (stateLine === null) return response;
    }
    const list = await listOf(response);
    const uuid = pathUuid ?? (route.uuid === "response" && typeof answer.uuid === "string" ? answer.uuid : null);
    const row = !named ? null : (before ?? (uuid && kind ? await rows(kind, uuid) : null));
    const type = row?.type ?? kind ?? "";
    const event = (stateLine?.event ?? route.event).replace("{model}", type === "" ? "database" : type);
    // Coolify's context: `<resource>_uuid` and `<resource>_name` of the line's resource (the event's second part).
    const resource = event.split(".")[1]!;
    const context: AuditContext = route.uuid === null ? {} : { [`${resource}_uuid`]: uuid };
    if (kind && named) context[`${resource}_name`] = row?.name ?? null;
    // DatabasesController's lines name the engine ($database->type(): "standalone-postgresql").
    if (event.startsWith("api.database.") && row) context.database_type = row.type.replace(/_/g, "-");
    if (row?.provider !== undefined) context.provider = row.provider;
    if (mutation && modelSpec) {
      // Auditable's context: `<model>_uuid`, `<model>_name` (its name, else its key) and `changed_fields`; the
      // changes go with it as `audit_changes` (out of the metadata, as AuditEvent keeps them in `changes`).
      if (!kind) {
        context[`${resource}_uuid`] = str(modelRow?.uuid ?? uuid);
        context[`${resource}_name`] = str(modelRow?.[modelSpec.nameColumn ?? "name"] ?? modelRow?.key ?? null);
      }
      context.changed_fields = mutation.changedFields;
      if (Object.keys(mutation.changes).length > 0) context.audit_changes = mutation.changes;
    }
    if (stateLine) Object.assign(context, stateLine.context);
    Object.assign(context, route.extra?.(match, answer, new URL(request.url), { body, before: looked, list, actor: { subjectId: audit.actor.subjectId, subjectType: audit.actor.subjectType, email: request.headers.get("x-actor-email") } }) ?? {});
    const who = { orgId: audit.orgId, subjectId: audit.actor.subjectId, subjectType: audit.actor.subjectType, requestId: audit.requestId };
    await sink(who, event, context);
    // DP-328: the request's further lines (several rows created at once), each with its own context.
    for (const more of stateLine?.more ?? []) await sink(who, more.event, more.context);
  } catch {
    // Audit failures must not interrupt the action.
  }
  return response;
}
