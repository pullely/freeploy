// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListProjects,GetProject,GetEnvironment,ListResources,
// ListResourceTags,ListTags,GetInfrastructureOverview,SearchResources,ListUnhealthyResources,GetCurrentTeam,
// ListTeamMembers,ListServers,GetServer,GetServerDomains,GetServerResources,ListDestinations,GetDestination,
// GetServerMetrics,ListApplications,GetApplication,ListApplicationPreviews,GetApplicationPreview,ListRollbackImages}.php
// and app/Mcp/Resources/InfrastructureOverviewResource.php (Apache-2.0), modified.
//
// The read tools' definitions (freeploy-mcp-server MC2): name, description, annotations and schema() as Coolify's
// classes declare them. Each runs in deploy-core-worker (kind native); api-edge serves the definition.
import { tokenCan, type McpToolDefinition } from "./tools.js";
import type { SchemaFactory } from "./schema.js";

const READ_ONLY = [["readOnlyHint", true]] as const;
/** #[IsReadOnly] #[IsOpenWorld]: a tool that asks GitHub. */
const READ_ONLY_OPEN_WORLD = [["readOnlyHint", true], ["openWorldHint", true]] as const;

/** The page / per_page pair every paginated list tool takes. */
const pageSchema = (s: SchemaFactory) => ({
  page: s.integer().description("Page number (default 1)."),
  per_page: s.integer().description("Items per page (default 50, max 100)."),
});

export const LIST_PROJECTS: McpToolDefinition = {
  name: "list_projects",
  title: "List Projects",
  description: "List projects owned by the authenticated team. Returns summary (uuid, name, description).",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => pageSchema(s),
};

export const GET_PROJECT: McpToolDefinition = {
  name: "get_project",
  title: "Get Project",
  description: "Get a project by UUID for the authenticated team, including environments and resource counts.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Project UUID.").required() }),
};

export const GET_ENVIRONMENT: McpToolDefinition = {
  name: "get_environment",
  title: "Get Environment",
  description:
    "Get an environment by name or UUID within a team-owned project, with capped resource summaries and counts. Use list_applications / list_services / list_databases with environment_uuid for full inventory.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    project_uuid: s.string().description("Project UUID.").required(),
    environment_name_or_uuid: s.string().description("Environment name or UUID.").required(),
    sample_per_type: s.integer().description("Max resources per type in the sample (default 50, max 100). Use list_* tools for full inventory."),
  }),
};

export const LIST_RESOURCES: McpToolDefinition = {
  name: "list_resources",
  title: "List Resources",
  description: "List all resources (applications, services, databases) owned by the authenticated team. Optional filters: type, project_uuid, tag.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    type: s.string().description("Optional filter: application, service, or database."),
    project_uuid: s.string().description("Optional project UUID filter."),
    tag: s.string().description("Optional tag name filter."),
    ...pageSchema(s),
  }),
};

export const LIST_RESOURCE_TAGS: McpToolDefinition = {
  name: "list_resource_tags",
  title: "List Resource Tags",
  description: "List tags attached to an application, database, or service owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    resource: s.string().description("application | database | service").required(),
    uuid: s.string().description("Resource UUID.").required(),
  }),
};

export const LIST_TAGS: McpToolDefinition = {
  name: "list_tags",
  title: "List Tags",
  description: "List tags owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => pageSchema(s),
};

export const GET_INFRASTRUCTURE_OVERVIEW: McpToolDefinition = {
  name: "get_infrastructure_overview",
  title: "Get Infrastructure Overview",
  description:
    "High-level overview of the authenticated team: Coolify version, servers, projects with resource counts, open deployments, and SQL-based health_hints counts. Start here or with coolify_help / search_resources.",
  annotations: READ_ONLY,
  kind: "native",
  schema: () => ({}),
};

export const SEARCH_RESOURCES: McpToolDefinition = {
  name: "search_resources",
  title: "Search Resources",
  description: "Fuzzy search across team-owned applications, services, databases, servers, and projects by name, UUID, or domain. Use when the resource type is unknown.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    query: s.string().description("Search string (name, UUID, domain, IP, git repo).").required(),
    types: s.string().description("Optional comma-separated types: application,service,database,server,project."),
    limit: s.integer().description("Max results (default 25, max 50)."),
  }),
};

export const LIST_UNHEALTHY_RESOURCES: McpToolDefinition = {
  name: "list_unhealthy_resources",
  title: "List Unhealthy Resources",
  description:
    "List team resources that look unhealthy or down. Prefer sample_only=true first (cheap sample + counts). Apps/DBs use SQL filters; services need a lightweight status scan. Full mode paginates without hydrating the full unhealthy set. Default per_page 20.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    sample_only: s.boolean().description("If true, return only a small sample per type plus full summary counts (cheaper). Prefer this first."),
    sample_per_type: s.integer().description("Sample size per type when sample_only=true (default 5, max 20)."),
    page: s.integer().description("Page number (default 1)."),
    per_page: s.integer().description("Items per page (default 20, max 100)."),
  }),
};

export const GET_CURRENT_TEAM: McpToolDefinition = {
  name: "get_current_team",
  title: "Get Current Team",
  description: "Get the team associated with the authenticated API token.",
  annotations: READ_ONLY,
  kind: "native",
  worker: "identity",
  schema: () => ({}),
};

export const LIST_TEAM_MEMBERS: McpToolDefinition = {
  name: "list_team_members",
  title: "List Team Members",
  description: "List members of the team associated with the authenticated API token.",
  annotations: READ_ONLY,
  kind: "native",
  worker: "identity",
  schema: (s) => pageSchema(s),
};

export const LIST_SERVERS: McpToolDefinition = {
  name: "list_servers",
  title: "List Servers",
  description: "List servers visible to the authenticated team token. Optional reachable filter (true/false).",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    reachable: s.boolean().description("Optional filter: only reachable (true) or unreachable (false) servers."),
    ...pageSchema(s),
  }),
};

export const GET_SERVER: McpToolDefinition = {
  name: "get_server",
  title: "Get Server",
  description: "Get full details for a single server by UUID.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Server UUID.").required() }),
};

export const GET_SERVER_DOMAINS: McpToolDefinition = {
  name: "get_server_domains",
  title: "Get Server Domains",
  description: "List domains hosted on a server owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Server UUID.").required() }),
};

export const GET_SERVER_RESOURCES: McpToolDefinition = {
  name: "get_server_resources",
  title: "Get Server Resources",
  description: "List resources defined on a server owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Server UUID.").required() }),
};

export const LIST_DESTINATIONS: McpToolDefinition = {
  name: "list_destinations",
  title: "List Destinations",
  description: "List Docker destinations for the authenticated team. Optional server_uuid filter.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    server_uuid: s.string().description("Optional server UUID filter."),
    ...pageSchema(s),
  }),
};

export const GET_DESTINATION: McpToolDefinition = {
  name: "get_destination",
  title: "Get Destination",
  description: "Get a Docker destination by UUID for the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Destination UUID.").required() }),
};

export const GET_SERVER_METRICS: McpToolDefinition = {
  name: "get_server_metrics",
  title: "Get Server Metrics",
  description:
    "Get current and recent Sentinel metrics (CPU %, memory bytes, root disk %, load, network bytes/s) for one server of the authenticated team. Metrics must be enabled on the server. Requires read ability.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    server_uuid: s.string().description("Server UUID.").required(),
    minutes: s.integer().description("How many minutes of history to return (default 60, max 43200 = 30 days)."),
  }),
};

export const LIST_APPLICATIONS: McpToolDefinition = {
  name: "list_applications",
  title: "List Applications",
  description: "List applications owned by the authenticated team. Filters: tag, project_uuid, environment_uuid, server_uuid, status, name.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    tag: s.string().description("Optional tag name filter."),
    project_uuid: s.string().description("Optional project UUID filter."),
    environment_uuid: s.string().description("Optional environment UUID filter."),
    server_uuid: s.string().description("Optional server UUID filter (via destination)."),
    status: s.string().description("Optional status substring filter (e.g. running, exited)."),
    name: s.string().description("Optional name substring filter."),
    ...pageSchema(s),
  }),
};

export const GET_APPLICATION: McpToolDefinition = {
  name: "get_application",
  title: "Get Application",
  description:
    "Get full details for a single application by UUID. Commands and custom configuration (build, start, deployment, and healthcheck commands, docker run options, nginx configuration) need read:sensitive.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({ uuid: s.string().description("Application UUID.").required() }),
};

export const LIST_APPLICATION_PREVIEWS: McpToolDefinition = {
  name: "list_application_previews",
  title: "List Application Previews",
  description: "List pull-request preview deployments for an application owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Application UUID.").required(),
    ...pageSchema(s),
  }),
};

export const LIST_DEPLOYMENTS: McpToolDefinition = {
  name: "list_deployments",
  title: "List Deployments",
  description:
    "List deployments for the authenticated team. Without application_uuid, returns in_progress/queued deployments. With application_uuid, returns that app's deployment history (paginated). Build logs are never included.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    application_uuid: s.string().description("Optional application UUID for deployment history."),
    status: s.string().description("Optional status filter when not using application_uuid: in_progress, queued, finished, failed, or all."),
    ...pageSchema(s),
  }),
};

export const GET_DEPLOYMENT: McpToolDefinition = {
  name: "get_deployment",
  title: "Get Deployment",
  description:
    "Get deployment details by deployment UUID for the authenticated team. Optional include_log_summary requires read:sensitive and returns a capped, best-effort-redacted tail of build output (default off). Full logs and configuration snapshots are never returned; residual secrets in free-form log text may remain.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Deployment UUID.").required(),
    include_log_summary: s.boolean().description("If true, include a capped redacted tail of deploy output; requires read:sensitive (default false)."),
    log_lines: s.integer().description("Log summary lines when include_log_summary is true (default 40, max 100)."),
  }),
};

export const LIST_DATABASES: McpToolDefinition = {
  name: "list_databases",
  title: "List Databases",
  description: "List standalone databases owned by the authenticated team. Filters: project_uuid, environment_uuid, server_uuid, status, name.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    project_uuid: s.string().description("Optional project UUID filter."),
    environment_uuid: s.string().description("Optional environment UUID filter."),
    server_uuid: s.string().description("Optional server UUID filter."),
    status: s.string().description("Optional status substring filter."),
    name: s.string().description("Optional name substring filter."),
    ...pageSchema(s),
  }),
};

export const GET_DATABASE: McpToolDefinition = {
  name: "get_database",
  title: "Get Database",
  description:
    "Get full details for a standalone database by UUID. Detects type across postgresql, mysql, mariadb, mongodb, redis, keydb, dragonfly, clickhouse, sqlite. Custom configuration (database config file, docker run options) needs read:sensitive.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Database UUID.").required(),
  }),
};

export const LIST_DATABASE_BACKUPS: McpToolDefinition = {
  name: "list_database_backups",
  title: "List Database Backups",
  description: "List backup schedules for a standalone database owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Database UUID.").required(),
  }),
};

export const LIST_BACKUP_EXECUTIONS: McpToolDefinition = {
  name: "list_backup_executions",
  title: "List Backup Executions",
  description: "List backup executions for a scheduled database backup owned by the authenticated team. Execution messages require read:sensitive and are best-effort redacted.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    database_uuid: s.string().description("Database UUID.").required(),
    scheduled_backup_uuid: s.string().description("Scheduled backup UUID.").required(),
    ...pageSchema(s),
  }),
};

export const LIST_SERVICES: McpToolDefinition = {
  name: "list_services",
  title: "List Services",
  description: "List services (multi-container stacks) owned by the authenticated team. Filters: project_uuid, environment_uuid, server_uuid, status, name.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    project_uuid: s.string().description("Optional project UUID filter."),
    environment_uuid: s.string().description("Optional environment UUID filter."),
    server_uuid: s.string().description("Optional server UUID filter."),
    status: s.string().description("Optional status substring filter."),
    name: s.string().description("Optional name substring filter."),
    ...pageSchema(s),
  }),
};

export const GET_SERVICE: McpToolDefinition = {
  name: "get_service",
  title: "Get Service",
  description: "Get full details for a single service (multi-container stack) by UUID. The compose files (docker_compose_raw, docker_compose) need read:sensitive.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Service UUID.").required(),
  }),
};

export const LIST_SERVICE_APPLICATIONS: McpToolDefinition = {
  name: "list_service_applications",
  title: "List Service Applications",
  description: "List application components of a service stack owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Service UUID.").required(),
  }),
};

export const GET_SERVICE_APPLICATION: McpToolDefinition = {
  name: "get_service_application",
  title: "Get Service Application",
  description: "Get a service application component by UUID, scoped to the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    service_uuid: s.string().description("Parent service UUID.").required(),
    uuid: s.string().description("Service application UUID.").required(),
  }),
};

export const LIST_SERVICE_DATABASES: McpToolDefinition = {
  name: "list_service_databases",
  title: "List Service Databases",
  description: "List database components of a service stack owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    uuid: s.string().description("Service UUID.").required(),
  }),
};

export const GET_SERVICE_DATABASE: McpToolDefinition = {
  name: "get_service_database",
  title: "Get Service Database",
  description: "Get a service database component by UUID, scoped to the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    service_uuid: s.string().description("Parent service UUID.").required(),
    uuid: s.string().description("Service database UUID.").required(),
  }),
};

export const LIST_SERVICE_TEMPLATES: McpToolDefinition = {
  name: "list_service_templates",
  title: "List Service Templates",
  description:
    "List the one-click service templates that create_service accepts as type (name, slogan, category, tags, documentation, port). Never returns the Compose content. Optional search over name, slogan, category and tags. Requires read ability.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    search: s.string().description("Case-insensitive text to match in the template name, slogan, category, or tags."),
    ...pageSchema(s),
  }),
};

export const GET_LOGS: McpToolDefinition = {
  name: "get_logs",
  title: "Get Logs",
  description:
    "Fetch recent container logs for an application, database, service, or service child. Requires read:sensitive ability. Output is best-effort redacted (not a guarantee). Multi-container services require resource=service_application|service_database. Requires a running container on a reachable server. On failure returns structured reason + next_tools (DB-only follow-ups). Default 100 lines, max 500.",
  annotations: READ_ONLY,
  kind: "native",
  ability: "read:sensitive",
  shouldRegister: (t) => tokenCan(t, "read:sensitive"),
  schema: (s) => ({
    resource: s.string().description("application | database | service | service_application | service_database").required(),
    uuid: s.string().description("Resource UUID.").required(),
    parent_uuid: s.string().description("Optional parent service UUID for service_application / service_database."),
    lines: s.integer().description("Number of log lines (default 100, max 500)."),
    show_timestamps: s.boolean().description("Include timestamps in log output."),
  }),
};

export const LIST_ENV_KEYS: McpToolDefinition = {
  name: "list_env_keys",
  title: "List Env Keys",
  description: "List environment variable key names (never values) for an application, database, or service owned by the authenticated team.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    resource: s.string().description("application | database | service").required(),
    uuid: s.string().description("Resource UUID.").required(),
  }),
};

export const LIST_SHARED_ENV_KEYS: McpToolDefinition = {
  name: "list_shared_env_keys",
  title: "List Shared Env Keys",
  description: "List shared environment variable key names (never values) for a project or environment owned by the authenticated team. Scope: project | environment.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    scope: s.string().description("project | environment").required(),
    uuid: s.string().description("Project UUID, or environment UUID (or name with project_uuid).").required(),
    project_uuid: s.string().description("Optional project UUID when resolving environment by name."),
  }),
};

export const LIST_STORAGES: McpToolDefinition = {
  name: "list_storages",
  title: "List Storages",
  description: "List persistent and file storage mounts for an application, database, or service owned by the authenticated team. File contents are never returned.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    resource: s.string().description("application | database | service").required(),
    uuid: s.string().description("Resource UUID.").required(),
  }),
};

export const LIST_SCHEDULED_TASKS: McpToolDefinition = {
  name: "list_scheduled_tasks",
  title: "List Scheduled Tasks",
  description: "List scheduled tasks for an application or service owned by the authenticated team. Task command bodies require read:sensitive; without it only metadata is returned.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    resource: s.string().description("application | service").required(),
    uuid: s.string().description("Resource UUID.").required(),
  }),
};

export const LIST_SCHEDULED_TASK_EXECUTIONS: McpToolDefinition = {
  name: "list_scheduled_task_executions",
  title: "List Scheduled Task Executions",
  description: "List recent executions for a scheduled task on an application or service owned by the authenticated team. Execution messages require read:sensitive and are best-effort redacted.",
  annotations: READ_ONLY,
  kind: "native",
  schema: (s) => ({
    resource: s.string().description("application | service").required(),
    uuid: s.string().description("Parent resource UUID.").required(),
    task_uuid: s.string().description("Scheduled task UUID.").required(),
    page: s.integer().description("Page number (default 1)."),
    per_page: s.integer().description("Items per page (default 50, max 100)."),
  }),
};

export const LIST_GITHUB_APPS: McpToolDefinition = {
  name: "list_github_apps",
  title: "List Github Apps",
  description: "List GitHub apps available to the authenticated team (team-owned or system-wide). Secrets are never returned.",
  annotations: READ_ONLY,
  kind: "native",
  schema: pageSchema,
};

export const LIST_GITHUB_REPOSITORIES: McpToolDefinition = {
  name: "list_github_repositories",
  title: "List Github Repositories",
  description: "List repositories via a team GitHub app (calls GitHub API). Prefer list_github_apps first. Soft-registered only when a GitHub app exists.",
  annotations: READ_ONLY_OPEN_WORLD,
  kind: "native",
  // shouldRegister(): GithubApp::query()->exists()
  shouldRegister: (t) => t.githubAppExists === true,
  schema: (s) => ({
    github_app_uuid: s.string().description("GitHub app UUID.").required(),
  }),
};

export const LIST_GITHUB_BRANCHES: McpToolDefinition = {
  name: "list_github_branches",
  title: "List Github Branches",
  description: "List branches for a repository via a team GitHub app (calls GitHub API). Soft-registered only when a GitHub app exists.",
  annotations: READ_ONLY_OPEN_WORLD,
  kind: "native",
  // shouldRegister(): GithubApp::query()->exists()
  shouldRegister: (t) => t.githubAppExists === true,
  schema: (s) => ({
    github_app_uuid: s.string().description("GitHub app UUID.").required(),
    owner: s.string().description("Repository owner.").required(),
    repo: s.string().description("Repository name.").required(),
  }),
};

export const LIST_AUDIT_EVENTS: McpToolDefinition = {
  name: "list_audit_events",
  title: "List Audit Events",
  description:
    "List audit events of the authenticated team, newest first. Only team admins and owners. Actor emails, IPs, and metadata need read:sensitive. Requires read ability. Same validation and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: {
      list: { method: "GET", path: "audit-events", ability: "read", description: "audit events (data: per_page max 100, page, search, action, source all|ui|api|mcp|webhook|system|scheduler)" },
    },
    pathParams: {},
    dataDescription: "Query filters, same as the REST API: per_page, page, search, action, source.",
  },
};

export const GET_VULNERABILITIES: McpToolDefinition = {
  name: "get_vulnerabilities",
  title: "Get Vulnerabilities",
  description:
    "Read image vulnerability scan results of the authenticated team: the security status of every resource, or the status, scanned images, and vulnerabilities of one application, service, or database. Requires read ability. Same data and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: {
      list: {
        method: "GET",
        path: "vulnerabilities",
        ability: "read",
        description: "every resource with its security status, worst first (data: status, comma-separated: update_now, update_available, no_fix, check_needed, ok, not_checked)",
      },
      resource: {
        method: "GET",
        paths: { application: "applications/{uuid}/vulnerabilities", service: "services/{uuid}/vulnerabilities", database: "databases/{uuid}/vulnerabilities" },
        ability: "read",
        description:
          "status, scanned images, and vulnerabilities of one resource, worst first (data: state fixed|no_fix|ignored, severity, image, search, page, per_page max 200; state and severity are comma-separated)",
      },
    },
    pathParams: { uuid: "Resource UUID (resource action)." },
    dataDescription: "Filters, sent as query parameters: status (list); state, severity, image, search, page, per_page (resource).",
  },
};

export const GET_ENV_VALUES: McpToolDefinition = {
  name: "get_env_values",
  title: "Get Env Values",
  description:
    "List environment variables with their values for an application, database, or service, or the shared variables of the team, a project, an environment, or a server of the authenticated team. Requires read and read:sensitive abilities and an admin or owner role. Values marked is_shown_once are never returned. Same validation and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: {
      list: {
        method: "GET",
        paths: {
          application: "applications/{uuid}/envs",
          database: "databases/{uuid}/envs",
          service: "services/{uuid}/envs",
          team: "team/envs",
          project: "projects/{uuid}/envs",
          environment: "projects/{uuid}/environments/{environment_name_or_uuid}/envs",
          server: "servers/{uuid}/envs",
        },
        ability: "read:sensitive",
        description: "variables with values",
      },
    },
    pathParams: {
      uuid: "Application, database, service, project, or server UUID. Not used for team.",
      environment_name_or_uuid: "Environment name or UUID (resource environment).",
    },
  },
};

export const GET_DATABASE_IMPORT: McpToolDefinition = {
  name: "get_database_import",
  title: "Get Database Import",
  description:
    "Get the status of a backup import into a standalone database or a service database of the authenticated team. Requires read ability; the import output is only shown with read:sensitive. Same validation and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: {
      get: {
        method: "GET",
        paths: { database: "databases/{uuid}/imports/{activity_id}", service_database: "services/{uuid}/databases/{database_uuid}/imports/{activity_id}" },
        ability: "read",
        description: "import status",
      },
    },
    pathParams: {
      uuid: "Database UUID (resource=database) or service UUID (resource=service_database).",
      database_uuid: "Service database UUID (resource=service_database).",
      activity_id: "Import ID returned by the import action.",
    },
  },
};

export const GET_APPLICATION_PREVIEW: McpToolDefinition = {
  name: "get_application_preview",
  title: "Get Application Preview",
  description:
    "Get a pull request preview deployment of an application of the authenticated team, or its container logs. get requires read ability, logs require read:sensitive. Same validation and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: {
      get: { method: "GET", path: "applications/{uuid}/previews/{pull_request_id}", ability: "read", description: "preview details" },
      logs: { method: "GET", path: "applications/{uuid}/previews/{pull_request_id}/logs", ability: "read:sensitive", description: "preview container logs (data: lines, show_timestamps, service_name)" },
    },
    pathParams: { uuid: "Application UUID.", pull_request_id: "Pull request ID of the preview." },
    dataDescription: "Query fields for logs, same as the REST API: lines, show_timestamps, service_name.",
  },
};

export const LIST_ROLLBACK_IMAGES: McpToolDefinition = {
  name: "list_rollback_images",
  title: "List Rollback Images",
  description: "List the Docker images on the server that an application of the authenticated team can be rolled back to. Requires read ability. Same validation and permissions as the REST API.",
  annotations: READ_ONLY,
  kind: "rest_action",
  rest: {
    actions: { list: { method: "GET", path: "applications/{uuid}/rollback-images", ability: "read", description: "list rollback images and the current tag" } },
    pathParams: { uuid: "Application UUID." },
  },
};

/** The REST action read tools ported so far: api-edge runs them through the REST bridge. */
export const REST_READ_TOOLS: readonly McpToolDefinition[] = [GET_APPLICATION_PREVIEW, LIST_ROLLBACK_IMAGES, GET_DATABASE_IMPORT, GET_ENV_VALUES, LIST_AUDIT_EVENTS, GET_VULNERABILITIES];

/** The native read tools ported so far. */
export const NATIVE_READ_TOOLS: readonly McpToolDefinition[] = [
  GET_INFRASTRUCTURE_OVERVIEW,
  SEARCH_RESOURCES,
  LIST_UNHEALTHY_RESOURCES,
  GET_CURRENT_TEAM,
  LIST_TEAM_MEMBERS,
  LIST_SERVERS,
  GET_SERVER,
  GET_SERVER_DOMAINS,
  GET_SERVER_RESOURCES,
  LIST_DESTINATIONS,
  GET_DESTINATION,
  GET_SERVER_METRICS,
  LIST_PROJECTS,
  GET_PROJECT,
  GET_ENVIRONMENT,
  LIST_RESOURCES,
  LIST_RESOURCE_TAGS,
  LIST_TAGS,
  LIST_APPLICATIONS,
  GET_APPLICATION,
  LIST_APPLICATION_PREVIEWS,
  LIST_DEPLOYMENTS,
  GET_DEPLOYMENT,
  LIST_DATABASES,
  GET_DATABASE,
  LIST_DATABASE_BACKUPS,
  LIST_BACKUP_EXECUTIONS,
  LIST_SERVICES,
  GET_SERVICE,
  LIST_SERVICE_APPLICATIONS,
  GET_SERVICE_APPLICATION,
  LIST_SERVICE_DATABASES,
  GET_SERVICE_DATABASE,
  LIST_SERVICE_TEMPLATES,
  GET_LOGS,
  LIST_ENV_KEYS,
  LIST_SHARED_ENV_KEYS,
  LIST_STORAGES,
  LIST_SCHEDULED_TASKS,
  LIST_SCHEDULED_TASK_EXECUTIONS,
  LIST_GITHUB_APPS,
  LIST_GITHUB_REPOSITORIES,
  LIST_GITHUB_BRANCHES,
];

/** A Resource as laravel/mcp's Resource::toArray() lists it. */
export interface McpResourceDefinition {
  name: string;
  /** Primitive::title(): Str::headline(class_basename) */
  title: string;
  description: string;
  mimeType: string;
  /** A fixed resource's uri. */
  uri?: string;
  /** A template resource's uriTemplate. */
  uriTemplate?: string;
}

/** InfrastructureOverviewResource: get_infrastructure_overview's servers and projects, as pretty-printed JSON. */
export const COOLIFY_OVERVIEW_RESOURCE: McpResourceDefinition = {
  name: "coolify-overview",
  title: "Infrastructure Overview Resource",
  description: "Team infrastructure overview JSON for the authenticated Coolify token.",
  mimeType: "application/json",
  uri: "coolify://overview",
};

/** ApplicationResource: an application's summary as pretty-printed JSON (coolify://application/{uuid}). */
export const COOLIFY_APPLICATION_RESOURCE: McpResourceDefinition = {
  name: "coolify-application",
  title: "Application Resource",
  description: "Application summary JSON for a team-owned application UUID (coolify://application/{uuid}).",
  mimeType: "application/json",
  uriTemplate: "coolify://application/{uuid}",
};

/** Resource::toArray() */
export function resourceListEntry(r: McpResourceDefinition): Record<string, string> {
  const entry: Record<string, string> = { name: r.name, title: r.title, description: r.description, mimeType: r.mimeType };
  if (r.uriTemplate !== undefined) entry.uriTemplate = r.uriTemplate;
  else entry.uri = r.uri ?? "";
  return entry;
}
