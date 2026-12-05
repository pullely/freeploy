// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Concerns/BuildsResponse.php and CallsRestApi.php (the key lists),
// and laravel/mcp@v1.2.0:src/Response.php (Response::json, Response::error) (Apache-2.0 / MIT), modified.
//
// What every Coolify MCP tool answers: `{ data, _actions?, _pagination? }` as one text content item
// (BuildsResponse::respond()), or an error text (Response::error()). Shared by api-edge (the REST action tools, the
// bridge) and deploy-core-worker (the tools that read the deploy schema), so both answer alike.

/** A tool's answer before ToolInvoker serializes it: laravel/mcp's Response (text content, isError). */
export interface ToolResponse {
  text: string;
  isError: boolean;
}

/** One `_actions` entry: a next step the agent can take. */
export interface McpAction {
  tool: string;
  args?: Record<string, unknown>;
  hint?: string;
  [key: string]: unknown;
}

export interface McpPagination {
  page: number;
  per_page: number;
  total: number;
  total_pages: number;
  next?: { tool: string; args: Record<string, unknown> };
}

/** Objects that PHP holds as objects ((object) [] or stdClass), so an empty one encodes as {} rather than []. */
const phpObjects = new WeakSet<object>();
/** Marks `value` as a PHP object: empty, it encodes as {}. */
export function phpObject<T extends object>(value: T): T {
  phpObjects.add(value);
  return value;
}

/** The key an empty phpObject() carries across a worker boundary as JSON, where its WeakSet mark does not survive. */
const WIRE_OBJECT = "__php_object__";

/** `value` with every empty phpObject() as `{ __php_object__: true }`, for JSON between workers (fromWire() undoes it). */
export function toWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toWire);
  if (!isPlainObject(value)) return value;
  if (phpObjects.has(value) && Object.keys(value).length === 0) return { [WIRE_OBJECT]: true };
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toWire(v)]));
}

/** toWire() undone: each `{ __php_object__: true }` an empty phpObject() again. */
export function fromWire(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(fromWire);
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === WIRE_OBJECT && value[WIRE_OBJECT] === true) return phpObject({});
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromWire(v)]));
}

/**
 * PHP's json_encode(…, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE): JSON.stringify, which escapes neither, except
 * that an empty PHP array is `[]` whether it was built as a list or a map; only phpObject() values stay `{}`.
 */
export function phpJson(value: unknown): string {
  return JSON.stringify(value, function (_key, v: unknown) {
    if (isPlainObject(v) && !phpObjects.has(v) && Object.keys(v).length === 0) return [];
    return v;
  });
}

/** Response::json() */
/**
 * json_encode($value, JSON_PRETTY_PRINT): four spaces, "key": value, slashes and every non-ASCII character escaped
 * (no JSON_UNESCAPED_* flag), an empty PHP array as [].
 */
export function phpPrettyJson(value: unknown): string {
  return escapePhpJson(JSON.stringify(JSON.parse(phpJson(value)), null, 4));
}

/** json_encode($value) with no flags: slashes and every non-ASCII character (as UTF-16 units) escaped. */
export function phpDefaultJson(value: unknown): string {
  return escapePhpJson(phpJson(value));
}

/** JSON text with json_encode()'s default escaping: `/` only ever stands inside a string there. */
function escapePhpJson(json: string): string {
  return json.replace(/\//g, "\\/").replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export const jsonResponse = (content: unknown): ToolResponse => ({ text: phpJson(content), isError: false });
/** Response::error() */
export const errorResponse = (message: string): ToolResponse => ({ text: message, isError: true });

/** BuildsResponse::$defaultPerPage, $maxPerPage */
export const DEFAULT_PER_PAGE = 50;
export const MAX_PER_PAGE = 100;

/**
 * BuildsResponse::$sensitiveKeys: removed at any depth from get_* answers. Raw integer keys (uuid stays), morph types,
 * encrypted secrets, database passwords, free-form commands and bulky payloads never cross the MCP boundary.
 */
export const SENSITIVE_KEYS: readonly string[] = [
  // raw IDs / morph types (uuid is the public identifier)
  "id", "team_id", "tokenable_id", "tokenable_type",
  "server_id", "private_key_id", "cloud_provider_token_id",
  "hetzner_server_id", "digitalocean_droplet_id", "hostinger_virtual_machine_id", "environment_id", "destination_id",
  "source_id", "repository_project_id", "application_id",
  "service_id", "project_id", "parent_id",
  "resourceable", "resourceable_id", "resourceable_type",
  "destination_type", "source_type", "tokenable",
  "build_server_id", "horizon_job_id", "horizon_job_worker",
  "current_process_id", "app_id", "installation_id",
  // sentinel / observability secrets
  "sentinel_token", "sentinel_custom_url",
  "logdrain_newrelic_license_key", "logdrain_axiom_api_key",
  "logdrain_custom_config", "logdrain_custom_config_parser",
  // database passwords
  "postgres_password", "dragonfly_password", "keydb_password",
  "redis_password", "mongo_initdb_root_password",
  "mariadb_password", "mariadb_root_password",
  "mysql_password", "mysql_root_password",
  "clickhouse_admin_password",
  // app/env secrets
  "value", "real_value", "http_basic_auth_password", "git_https_password",
  // free-form commands / configurations can embed credentials
  "git_full_url",
  "install_command", "build_command", "start_command",
  "health_check_command", "health_check_response_text",
  "custom_docker_run_options", "pre_deployment_command", "post_deployment_command",
  "docker_compose_custom_start_command", "docker_compose_custom_build_command",
  "custom_nginx_configuration",
  // raw database configuration blobs
  "postgres_conf", "mysql_conf", "mariadb_conf", "mongo_conf",
  "redis_conf", "keydb_conf",
  // database connection strings embed credentials
  "internal_db_url", "external_db_url", "init_scripts",
  // webhook / oauth / key secrets
  "manual_webhook_secret_bitbucket", "manual_webhook_secret_gitea",
  "manual_webhook_secret_github", "manual_webhook_secret_gitlab",
  "client_secret", "webhook_secret", "client_id",
  "private_key", "public_key",
  // bulky / unsafe blobs
  "dockerfile", "docker_compose", "docker_compose_raw",
  "last_saved_proxy_configuration",
  "custom_labels", "environment_variables",
  "environment_variables_preview", "validation_logs",
  "server_metadata", "logs", "configuration_snapshot",
  "configuration_diff", "fs_path", "content", "file_storage_content",
];

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * BuildsResponse::scrubSensitive(): every SENSITIVE_KEYS key removed at any depth, except `publicKeys`. PHP arrays
 * are lists or maps; only string keys are matched, so list items stay.
 */
export function scrubSensitive<T>(data: T, publicKeys: readonly string[] = []): T {
  const deny = new Set(SENSITIVE_KEYS.filter((k) => !publicKeys.includes(k)));
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isPlainObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, inner] of Object.entries(value)) {
      // A PHP array with numeric keys: those keys are ints, never matched.
      if (!/^\d+$/.test(k) && deny.has(k)) continue;
      out[k] = walk(inner);
    }
    return out;
  };
  return walk(data) as T;
}

/** CallsRestApi::$neverReturnKeyPattern: keys never returned to MCP clients, whatever the token's abilities. */
export const NEVER_RETURN_KEY_PATTERN = /(private_key|secret|api_key|license_key|user_key|webhook_url|password|^(internal|external)_db_url$|(^|_)token$)/i;

/** CallsRestApi::removeNeverReturnedKeys() */
export function removeNeverReturnedKeys(data: unknown): unknown {
  if (Array.isArray(data)) return data.map((v) => (Array.isArray(v) || isPlainObject(v) ? removeNeverReturnedKeys(v) : v));
  if (!isPlainObject(data)) return data;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!/^\d+$/.test(k) && NEVER_RETURN_KEY_PATTERN.test(k)) continue;
    out[k] = Array.isArray(v) || isPlainObject(v) ? removeNeverReturnedKeys(v) : v;
  }
  return out;
}

/**
 * BuildsResponse::respond(): `{ data, _actions?, _pagination? }`. `visible` is onlyVisibleTools(): the names of the
 * tools the token can see; a suggestion for any other tool is dropped.
 */
export function respond(data: unknown, actions: readonly McpAction[] = [], pagination: McpPagination | null = null, visible?: ReadonlySet<string>): ToolResponse {
  const payload: Record<string, unknown> = { data };
  const shown = visible ? actions.filter((a) => visible.has(a.tool)) : [...actions];
  if (shown.length > 0) payload._actions = shown;
  if (pagination !== null) payload._pagination = pagination;
  return jsonResponse(payload);
}

/** PHP's (int) cast; `fallback` for null (the `?? default` before it). */
export function phpInt(value: unknown, fallback: number): number {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "string") {
    const m = value.trim().match(/^[+-]?\d+/);
    return m ? Number.parseInt(m[0], 10) : 0;
  }
  return Array.isArray(value) ? (value.length ? 1 : 0) : 1;
}

export interface PaginationArgs {
  page: number;
  per_page: number;
  offset: number;
}

/** BuildsResponse::paginationArgs() */
export function paginationArgs(args: Record<string, unknown>): PaginationArgs {
  const page = Math.max(1, phpInt(args.page ?? 1, 1));
  const perPage = Math.max(1, Math.min(MAX_PER_PAGE, phpInt(args.per_page ?? DEFAULT_PER_PAGE, DEFAULT_PER_PAGE)));
  return { page, per_page: perPage, offset: (page - 1) * perPage };
}

/** BuildsResponse::paginationMeta() */
export function paginationMeta(tool: string, args: PaginationArgs, total: number, extraArgs: Record<string, unknown> = {}): McpPagination {
  const totalPages = Math.ceil(total / Math.max(1, args.per_page));
  const meta: McpPagination = { page: args.page, per_page: args.per_page, total, total_pages: totalPages };
  if (args.page < totalPages) meta.next = { tool, args: { ...extraArgs, page: args.page + 1, per_page: args.per_page } };
  return meta;
}

/** BuildsResponse::actionsForApplication() */
export function actionsForApplication(uuid: string, status: string | null = null): McpAction[] {
  const actions: McpAction[] = [
    { tool: "get_application", args: { uuid }, hint: "Full details" },
    { tool: "list_env_keys", args: { resource: "application", uuid }, hint: "Env key names (no values)" },
    { tool: "list_deployments", args: { application_uuid: uuid }, hint: "Deployment history" },
    { tool: "list_application_previews", args: { uuid }, hint: "PR preview deployments" },
    { tool: "list_storages", args: { resource: "application", uuid }, hint: "Volumes / file mounts" },
    { tool: "list_scheduled_tasks", args: { resource: "application", uuid }, hint: "Scheduled tasks" },
  ];
  const s = (status ?? "").toLowerCase();
  // Match GetLogs/control: any running* status (including unhealthy) can fetch logs / restart / stop.
  if (s.startsWith("running")) {
    actions.push({ tool: "get_logs", args: { resource: "application", uuid }, hint: "Live container logs (requires running)" });
    actions.push({ tool: "control", args: { resource: "application", action: "restart", uuid }, hint: "Restart (needs deploy ability)" });
    actions.push({ tool: "control", args: { resource: "application", action: "stop", uuid, confirm: true }, hint: "Stop (needs deploy + confirm)" });
  } else {
    actions.push({ tool: "deploy", args: { uuid }, hint: "Deploy/start (needs deploy ability)" });
    actions.push({ tool: "control", args: { resource: "application", action: "start", uuid }, hint: "Start (needs deploy ability)" });
  }
  return actions;
}

/** BuildsResponse::actionsForDatabase() */
export function actionsForDatabase(uuid: string, status: string | null = null): McpAction[] {
  const actions: McpAction[] = [
    { tool: "get_database", args: { uuid }, hint: "Full details" },
    { tool: "list_env_keys", args: { resource: "database", uuid }, hint: "Env key names (no values)" },
    { tool: "list_database_backups", args: { uuid }, hint: "Backup schedules" },
    { tool: "list_storages", args: { resource: "database", uuid }, hint: "Volumes / file mounts" },
  ];
  const s = (status ?? "").toLowerCase();
  if (s.startsWith("running")) {
    actions.push({ tool: "get_logs", args: { resource: "database", uuid }, hint: "Live logs if running" });
    actions.push({ tool: "control", args: { resource: "database", action: "restart", uuid }, hint: "Restart (needs deploy ability)" });
  } else {
    actions.push({ tool: "control", args: { resource: "database", action: "start", uuid }, hint: "Start (needs deploy ability)" });
  }
  return actions;
}

/** BuildsResponse::actionsForService(): `running` anywhere in the status, as Coolify checks it (str_contains). */
export function actionsForService(uuid: string, status: string | null = null): McpAction[] {
  const actions: McpAction[] = [
    { tool: "get_service", args: { uuid }, hint: "Full details" },
    { tool: "list_service_applications", args: { uuid }, hint: "Service applications" },
    { tool: "list_service_databases", args: { uuid }, hint: "Service databases" },
    { tool: "list_env_keys", args: { resource: "service", uuid }, hint: "Env key names (no values)" },
    { tool: "list_storages", args: { resource: "service", uuid }, hint: "Volumes / file mounts" },
    { tool: "list_scheduled_tasks", args: { resource: "service", uuid }, hint: "Scheduled tasks" },
  ];
  const s = (status ?? "").toLowerCase();
  if (s.includes("running")) {
    actions.push({ tool: "get_logs", args: { resource: "service", uuid }, hint: "Live logs if running" });
    actions.push({ tool: "control", args: { resource: "service", action: "restart", uuid }, hint: "Restart (needs deploy ability)" });
  } else {
    actions.push({ tool: "control", args: { resource: "service", action: "start", uuid }, hint: "Start (needs deploy ability)" });
  }
  return actions;
}

/** BuildsResponse::actionsForServer() */
export function actionsForServer(uuid: string): McpAction[] {
  return [
    { tool: "get_server", args: { uuid }, hint: "Full details" },
    { tool: "get_server_domains", args: { uuid }, hint: "Domains on this server" },
    { tool: "get_server_resources", args: { uuid }, hint: "Resources on this server" },
    { tool: "list_destinations", args: { server_uuid: uuid }, hint: "Docker destinations" },
  ];
}

/** BuildsResponse::actionsForProject() */
export function actionsForProject(uuid: string): McpAction[] {
  return [
    { tool: "get_project", args: { uuid }, hint: "Project details" },
    { tool: "list_applications", args: { project_uuid: uuid }, hint: "Applications in project" },
    { tool: "list_services", args: { project_uuid: uuid }, hint: "Services in project" },
    { tool: "list_databases", args: { project_uuid: uuid }, hint: "Databases in project" },
  ];
}

/** BuildsResponse::actionsForDeployment() */
export function actionsForDeployment(deploymentUuid: string, applicationUuid: string | null = null): McpAction[] {
  const actions: McpAction[] = [{ tool: "get_deployment", args: { uuid: deploymentUuid }, hint: "Deployment details" }];
  if (typeof applicationUuid === "string" && applicationUuid !== "") {
    actions.push({ tool: "get_application", args: { uuid: applicationUuid }, hint: "Parent application" });
    actions.push({ tool: "get_logs", args: { resource: "application", uuid: applicationUuid }, hint: "Application logs" });
  }
  return actions;
}
