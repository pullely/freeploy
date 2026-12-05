// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListProjects,GetProject,GetEnvironment,ListResources,
// ListResourceTags,ListTags,GetInfrastructureOverview,SearchResources,ListUnhealthyResources,GetCurrentTeam,
// ListTeamMembers,ListServers,GetServer,GetServerDomains,GetServerResources,ListDestinations,GetDestination,
// GetServerMetrics}.php and app/Mcp/Resources/InfrastructureOverviewResource.php (Apache-2.0), modified.
//
// The read tools' definitions (freeploy-mcp-server MC2): name, description, annotations and schema() as Coolify's
// classes declare them. Each runs in deploy-core-worker (kind native); api-edge serves the definition.
import type { McpToolDefinition } from "./tools.js";
import type { SchemaFactory } from "./schema.js";

const READ_ONLY = [["readOnlyHint", true]] as const;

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

/** Resource::toArray() */
export function resourceListEntry(r: McpResourceDefinition): Record<string, string> {
  const entry: Record<string, string> = { name: r.name, title: r.title, description: r.description, mimeType: r.mimeType };
  if (r.uriTemplate !== undefined) entry.uriTemplate = r.uriTemplate;
  else entry.uri = r.uri ?? "";
  return entry;
}
