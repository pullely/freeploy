// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/{Control,Deploy,CancelDeployment,RollbackApplication}.php
// (Apache-2.0), modified.
//
// freeploy-mcp-server MC3 (mc3-lifecycle): the tools that start, stop, deploy and roll back. Control, Deploy and
// CancelDeployment are native tools: each class's name, description, annotations, shouldRegister() and schema() here,
// its handle() in api-edge (apps/api-edge/src/mcp/tools/lifecycle.ts) and deploy-core-worker
// (apps/deploy-core-worker/src/mcp/tools/lifecycle.ts). RollbackApplication is a RestActionTool, its declarations as
// Coolify's class gives them (fixtures/mcp/rest-tools.php).
import { tokenCan, type McpToolDefinition } from "./tools.js";

/** #[IsReadOnly(false)] #[IsDestructive] */
const DESTRUCTIVE = [["readOnlyHint", false], ["destructiveHint", true]] as const;
/** #[IsReadOnly(false)] #[IsDestructive] #[IsIdempotent] */
const DESTRUCTIVE_IDEMPOTENT = [["readOnlyHint", false], ["destructiveHint", true], ["idempotentHint", true]] as const;

/** CancelPreviousDeployments: none, queued, building. */
export const CANCEL_PREVIOUS = ["none", "queued", "building"] as const;

export const CONTROL: McpToolDefinition = {
  name: "control",
  title: "Control",
  description:
    "Start, stop, or restart an application, database, service, or a single service application or service database (service_uuid + uuid) owned by the authenticated team. Requires deploy ability. Stop requires confirm=true.",
  annotations: DESTRUCTIVE,
  kind: "native",
  ability: "deploy",
  shouldRegister: (t) => tokenCan(t, "deploy"),
  schema: (s) => ({
    resource: s.string().description("application | database | service | service_application | service_database").required(),
    action: s.string().description("start | stop | restart").required(),
    uuid: s.string().description("Resource UUID. For service_application / service_database: the UUID of the service application or service database.").required(),
    service_uuid: s.string().description("Parent service UUID. Required when resource is service_application or service_database."),
    confirm: s.boolean().description("Required true when action=stop."),
  }),
};

export const DEPLOY: McpToolDefinition = {
  name: "deploy",
  title: "Deploy",
  description:
    "Queue a deployment for a team-owned application by UUID, or deploy every resource of the authenticated team that has a tag (tag + confirm=true). Give exactly one of uuid or tag. Requires deploy ability. Optional force rebuild, pull_request_id for previews (uuid only), and cancel_previous to cancel older queued or building deployments.",
  annotations: DESTRUCTIVE,
  kind: "native",
  ability: "deploy",
  shouldRegister: (t) => tokenCan(t, "deploy"),
  schema: (s) => ({
    uuid: s.string().description("Application UUID. Give either uuid or tag."),
    tag: s.string().description("Tag name: deploys every application and service of the authenticated team with this tag. Needs confirm=true."),
    force: s.boolean().description("Force rebuild (default false)."),
    pull_request_id: s.integer().description("Optional PR id for preview deploy (uuid only)."),
    confirm: s.boolean().description("Required true when deploying by tag."),
    cancel_previous: s
      .string()
      .enum(CANCEL_PREVIOUS)
      .description(
        "Cancel older webhook, API, and MCP deployments of the same application, pull request, and server: queued ones, or also ones still building. A deployment that started to replace containers always finishes. Manual, restart, and rollback deployments are never cancelled. Default none.",
      ),
  }),
};

export const CANCEL_DEPLOYMENT: McpToolDefinition = {
  name: "cancel_deployment",
  title: "Cancel Deployment",
  description: "Cancel a queued or in-progress deployment by deployment UUID for the authenticated team. Requires deploy ability.",
  annotations: DESTRUCTIVE_IDEMPOTENT,
  kind: "native",
  ability: "deploy",
  shouldRegister: (t) => tokenCan(t, "deploy"),
  schema: (s) => ({
    uuid: s.string().description("Deployment UUID.").required(),
  }),
};

export const ROLLBACK_APPLICATION: McpToolDefinition = {
  name: "rollback_application",
  title: "Rollback Application",
  description: "Queue a rollback deployment of an application of the authenticated team to a previous image tag (see list_rollback_images). Requires deploy ability. Same validation and permissions as the REST API.",
  annotations: DESTRUCTIVE,
  kind: "rest_action",
  rest: {
    actions: {
      rollback: { method: "POST", path: "applications/{uuid}/rollback", ability: "deploy", confirm: true, description: "roll back to an image tag (data: commit)" },
    },
    pathParams: { uuid: "Application UUID." },
    dataDescription: "Request body, same fields as the REST API: commit (image tag / commit SHA from list_rollback_images).",
  },
};


/** The lifecycle tools served so far: control follows (mc3-lifecycle, part 2). */
export const LIFECYCLE_NATIVE_TOOLS: readonly McpToolDefinition[] = [DEPLOY, CANCEL_DEPLOYMENT];
export const LIFECYCLE_REST_TOOLS: readonly McpToolDefinition[] = [ROLLBACK_APPLICATION];
