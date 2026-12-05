// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Servers/CoolifyServer.php and laravel/mcp@v1.2.0:src/Server.php,
// src/Enums/{ProtocolVersion,ErrorCode,MetaKey,RequestHeader}.php (Apache-2.0 / MIT), modified.
//
// CoolifyServer's constants: its name, version, instructions, its tools in their registration order, the tools for
// team-level objects, and its pagination. The server and its methods live in api-edge (apps/api-edge/src/mcp/).

/** CoolifyServer::$name, $version */
export const MCP_SERVER_NAME = "Coolify";
export const MCP_SERVER_VERSION = "0.3.0";

/** CoolifyServer::$maxPaginationLength, $defaultPaginationLength: every tool in one tools/list page. */
export const MCP_PAGINATION_LENGTH = 100;

/** CoolifyServer::$instructions (a PHP nowdoc: no trailing newline). */
export const MCP_SERVER_INSTRUCTIONS = `Coolify MCP for the authenticated team token. Every tool enforces team ownership.

Start here (prefer these before deep get_*):
1. coolify_help — tools this token can use, plus step-by-step recipes (topic=deploy_app_from_git, add_database_to_app, ...).
2. get_infrastructure_overview — counts + health_hints.
3. search_resources — fuzzy name/UUID/domain when type is unknown.
4. list_unhealthy_resources sample_only=true — cheap "what's broken?" sample + counts.

Then: list_*/get_* for details. Debug is DB-first:
- list_deployments → get_deployment(include_log_summary=true)
- list_env_keys / list_shared_env_keys (names only, never values)
- get_logs only if status is running; on failure use reason + next_tools (do not loop)
- get_vulnerabilities — image vulnerability scan results (list for the team, resource for one app/service/database); manage_image_scanning turns scanning on or off

Lifecycle (requires token ability **deploy**):
- control (start|stop|restart; stop needs confirm=true)
- deploy, cancel_deployment, rollback_application

Changes (requires token ability **write**, or **delete** for delete actions): manage_* and create_* tools. They run the same REST API routes, with the same validation and permissions. Destructive actions need confirm=true: ask the user first.

Prompts: troubleshoot_application, explain_failed_deploy.
Resources: coolify://overview, coolify://application/{uuid}.

Responses: \`{ data, _actions?, _pagination? }\`. Private keys, storage secrets, tokens, passwords, and webhook URLs are never returned. Env values only with get_env_values (read:sensitive). Full deploy logs are never returned; optional log summaries are best-effort redacted only.`;

/** CoolifyServer::TOOLS, by tool name, in registration order (tools/list's order). */
export const MCP_TOOLS: readonly string[] = [
  "coolify_help", "get_infrastructure_overview", "search_resources", "list_unhealthy_resources", "get_current_team",
  "list_team_members", "list_servers", "get_server", "get_server_domains", "get_server_resources", "list_destinations",
  "get_destination", "list_projects", "get_project", "get_environment", "list_resources", "list_applications",
  "get_application", "list_application_previews", "list_databases", "get_database", "list_database_backups",
  "list_backup_executions", "list_services", "get_service", "list_service_applications", "get_service_application",
  "list_service_databases", "get_service_database", "list_deployments", "get_deployment", "get_logs", "list_env_keys",
  "list_shared_env_keys", "list_storages", "list_resource_tags", "list_scheduled_tasks",
  "list_scheduled_task_executions", "list_tags", "list_github_apps", "list_github_repositories", "list_github_branches",
  "control", "deploy", "cancel_deployment", "manage_project", "create_database", "manage_database",
  "get_database_import", "list_service_templates", "create_service", "manage_service", "manage_env",
  "manage_shared_env", "get_env_values", "create_application", "manage_application", "manage_preview",
  "get_application_preview", "rollback_application", "list_rollback_images", "manage_scheduled_task", "manage_backup",
  "manage_storage", "manage_tags", "manage_dns", "manage_secret_manager", "manage_server", "manage_proxy",
  "manage_cloudflare_tunnel", "docker_cleanup", "manage_destination", "manage_registry", "manage_private_key",
  "manage_s3_storage", "manage_git_source", "manage_integration_tokens", "cloud_provider", "manage_notifications",
  "list_audit_events", "get_server_metrics", "get_vulnerabilities", "manage_image_scanning",
];

/**
 * CoolifyServer::TEAM_LEVEL_TOOLS: tools for team-level objects, which a token or member limited to some projects,
 * environments or resources does not get (ApiAbility::SCOPED_ACCESS_ROUTES' rule for REST).
 */
export const MCP_TEAM_LEVEL_TOOLS: readonly string[] = [
  "get_current_team", "list_team_members", "list_servers", "get_server", "get_server_domains", "get_server_resources",
  "get_server_metrics", "list_destinations", "get_destination", "list_tags", "list_github_apps",
  "list_github_repositories", "list_github_branches", "list_audit_events", "manage_tags", "manage_server",
  "manage_proxy", "manage_image_scanning", "manage_cloudflare_tunnel", "docker_cleanup", "manage_destination",
  "manage_registry", "manage_private_key", "manage_s3_storage", "manage_git_source", "manage_integration_tokens",
  "cloud_provider", "manage_notifications",
];

/** CoolifyServer::toolsForCurrentActor() */
export function toolsForActor(coversWholeTeam: boolean): readonly string[] {
  return coversWholeTeam ? MCP_TOOLS : MCP_TOOLS.filter((t) => !MCP_TEAM_LEVEL_TOOLS.includes(t));
}

/** ProtocolVersion */
export const PROTOCOL_VERSION = {
  V2026_07_28: "2026-07-28",
  V2025_11_25: "2025-11-25",
  V2025_06_18: "2025-06-18",
  V2025_03_26: "2025-03-26",
  V2024_11_05: "2024-11-05",
} as const;
/** ProtocolVersion::serverSupported(): the versions a request's _meta may name (CoolifyServer sets none of its own). */
export const SERVER_SUPPORTED_VERSIONS: readonly string[] = [PROTOCOL_VERSION.V2026_07_28];
/** ProtocolVersion::initializeSupported(): the versions `initialize` negotiates, newest first. */
export const INITIALIZE_SUPPORTED_VERSIONS: readonly string[] = [PROTOCOL_VERSION.V2025_11_25, PROTOCOL_VERSION.V2025_06_18, PROTOCOL_VERSION.V2025_03_26];

/** ErrorCode */
export const JSONRPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  HEADER_MISMATCH: -32020,
  MISSING_REQUIRED_CLIENT_CAPABILITY: -32021,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
} as const;

/** MetaKey */
export const META_KEY = {
  PROTOCOL_VERSION: "io.modelcontextprotocol/protocolVersion",
  CLIENT_CAPABILITIES: "io.modelcontextprotocol/clientCapabilities",
  CLIENT_INFO: "io.modelcontextprotocol/clientInfo",
  SERVER_INFO: "io.modelcontextprotocol/serverInfo",
  SUBSCRIPTION_ID: "io.modelcontextprotocol/subscriptionId",
} as const;

/** RequestHeader */
export const MCP_HEADER = {
  PROTOCOL_VERSION: "MCP-Protocol-Version",
  METHOD: "Mcp-Method",
  NAME: "Mcp-Name",
} as const;

/** Server::CACHEABLE_METHODS: results that carry cache hints (Cacheable's default: ttlMs 0, private). */
export const CACHEABLE_METHODS: readonly string[] = ["server/discover", "tools/list", "prompts/list", "resources/list", "resources/templates/list", "resources/read"];

/** EnsureTeamMcpEnabled's 403 */
export const MCP_TEAM_DISABLED_MESSAGE = "MCP server is disabled for this team.";
