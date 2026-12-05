// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{ListProjects,GetProject,GetEnvironment,ListResources,
// ListResourceTags,ListTags}.php (Apache-2.0), modified.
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

/** The native read tools ported so far, by name. */
export const NATIVE_READ_TOOLS: readonly McpToolDefinition[] = [LIST_PROJECTS, GET_PROJECT, GET_ENVIRONMENT, LIST_RESOURCES, LIST_RESOURCE_TAGS, LIST_TAGS];
