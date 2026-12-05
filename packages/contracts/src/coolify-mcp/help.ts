// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Tools/CoolifyHelp.php (Apache-2.0), modified.
//
// coolify_help: the tools this token can use, and step-by-step recipes for multi-step tasks.
import type { McpToolDefinition } from "./tools.js";

export interface RecipeStep {
  tool: string;
  action?: string;
  note: string;
}

/** CoolifyHelp::RECIPES */
export const RECIPES: Record<string, { description: string; steps: RecipeStep[] }> = {
  deploy_app_from_git: {
    description: "Create and deploy an application from a Git repository",
    steps: [
      { tool: "list_projects", note: "Find the project, or create one with manage_project action=create." },
      { tool: "get_project", note: "Pick the environment (name or UUID)." },
      { tool: "list_servers", note: "Pick a reachable server_uuid." },
      { tool: "list_destinations", note: "Needed only when the server has more than one destination." },
      { tool: "list_github_apps", note: "Private repo: use a GitHub app, or a deploy key (manage_private_key)." },
      { tool: "create_application", action: "public", note: "Or action=github_app / deploy_key. Set git_repository, git_branch, build_pack, ports_exposes." },
      { tool: "manage_env", action: "bulk_update", note: "Set environment variables (resource=application)." },
      { tool: "deploy", note: "Queue the first deployment." },
      { tool: "get_deployment", note: "Follow the status; include_log_summary=true on failure." },
    ],
  },
  add_database_to_app: {
    description: "Create a database and connect an application to it",
    steps: [
      { tool: "get_application", note: "Note the project, environment, and server of the app." },
      { tool: "create_database", action: "postgresql", note: "Use the same environment and server_uuid as the app." },
      { tool: "control", note: "Start the database (resource=database, action=start)." },
      { tool: "get_env_values", note: "Read the internal connection URL (needs read:sensitive)." },
      { tool: "manage_env", action: "create", note: "Add DATABASE_URL to the application." },
      { tool: "deploy", note: "Redeploy the app so it gets the new variable." },
    ],
  },
  deploy_service_from_template: {
    description: "Deploy a one-click service",
    steps: [
      { tool: "list_service_templates", note: "Find the template type (search=...)." },
      { tool: "create_service", action: "template", note: "Set type, project, environment, server_uuid." },
      { tool: "manage_service", action: "update_application", note: "Set domains on the service application." },
      { tool: "control", note: "Start it (resource=service, action=start)." },
    ],
  },
  add_server: {
    description: "Connect a new server over SSH",
    steps: [
      { tool: "manage_private_key", action: "create", note: "Add the SSH private key (never returned again)." },
      { tool: "manage_server", action: "create", note: "Set name, ip, port, user, private_key_uuid." },
      { tool: "manage_server", action: "validate", note: "Check the connection and install Docker if needed." },
      { tool: "get_server", note: "Check that the server is reachable and usable." },
      { tool: "manage_proxy", action: "get", note: "Check the proxy." },
    ],
  },
  debug_failed_deploy: {
    description: "Find why a deployment failed",
    steps: [
      { tool: "list_deployments", note: "application_uuid=... for the history." },
      { tool: "get_deployment", note: "include_log_summary=true (needs read:sensitive)." },
      { tool: "list_env_keys", note: "Check for missing variables (names only)." },
      { tool: "get_logs", note: "Only if the container runs (needs read:sensitive)." },
      { tool: "deploy", note: "Redeploy after the fix; force=true to rebuild." },
    ],
  },
  configure_dns: {
    description: "Point the domains of an application or service to its server with Cloudflare DNS",
    steps: [
      { tool: "manage_integration_tokens", action: "create", note: "Add a Cloudflare token once (provider=cloudflare, capabilities=[dns]); the secret is never returned." },
      { tool: "manage_dns", action: "status", note: "Check the providers and records of each domain." },
      { tool: "manage_dns", action: "create", note: "Create the record for one hostname. On a conflict, ask the user before replace." },
    ],
  },
  backup_database: {
    description: "Back up a database to an S3, SFTP, FTPS, or WebDAV storage",
    steps: [
      { tool: "manage_s3_storage", action: "create", note: "Add the storage with its type (s3, sftp, ftps, webdav; bucket and region only for s3). The secret is never returned." },
      { tool: "manage_s3_storage", action: "validate", note: "Check the credentials." },
      { tool: "manage_backup", action: "create", note: "Set frequency, s3_storage_uuid, save_s3=true; backup_now=true runs it at once." },
      { tool: "list_backup_executions", note: "Check the result." },
    ],
  },
};

/** CoolifyHelp::START_HERE */
export const START_HERE = ["get_infrastructure_overview", "search_resources", "list_unhealthy_resources"] as const;

export const COOLIFY_HELP: McpToolDefinition = {
  name: "coolify_help",
  title: "Coolify Help",
  description: "Start here. Lists the Coolify MCP tools this token can use and step-by-step recipes for multi-step tasks. Optional: topic (recipe name) or search (filter tools).",
  annotations: [["readOnlyHint", true]],
  kind: "native",
  schema: (s) => ({
    topic: s.string().enum(Object.keys(RECIPES)).description("Optional recipe: step-by-step guide for a multi-step task."),
    search: s.string().description("Optional: only list tools whose name or summary contains this text."),
  }),
};

/** One visible tool as visibleTools() keeps it. */
export interface HelpTool {
  summary: string;
  read_only: boolean;
  actions: string[] | null;
}

/** Str::before($description, '. ').'.' */
export function helpSummary(description: string): string {
  const at = description.indexOf(". ");
  return `${at === -1 ? description : description.slice(0, at)}.`;
}

/** Str::limit($value, 140): rtrim of the first 140 characters, then "..." (ASCII: width = length). */
export function strLimit(value: string, limit = 140): string {
  const chars = [...value];
  if (chars.length <= limit) return value;
  return `${chars.slice(0, limit).join("").replace(/\s+$/u, "")}...`;
}

/** CoolifyHelp::stepAvailable() */
function stepAvailable(step: RecipeStep, tools: Record<string, HelpTool>): boolean {
  const tool = tools[step.tool];
  if (!tool) return false;
  return step.action === undefined || (tool.actions ?? []).includes(step.action);
}

/** CoolifyHelp::summaries() */
function summaries(tools: Record<string, HelpTool>): Record<string, string> {
  return Object.fromEntries(Object.entries(tools).map(([name, t]) => [name, strLimit(`${t.summary.replace(/\.+$/, "")}.`)]));
}

/** CoolifyHelp::handle() after its checks: the data of the answer, or an error message. */
export function coolifyHelpData(args: Record<string, unknown>, visible: Record<string, HelpTool>): { data: Record<string, unknown> } | { error: string } {
  const topic = args.topic ?? null;
  if (topic !== null) {
    if (typeof topic !== "string" || !Object.prototype.hasOwnProperty.call(RECIPES, topic)) {
      return { error: `Unknown topic. Use: ${Object.keys(RECIPES).join(", ")}.` };
    }
    const recipe = RECIPES[topic]!;
    return {
      data: {
        topic,
        description: recipe.description,
        steps: recipe.steps.map((step) => ({ ...step, available: stepAvailable(step, visible) })),
        notes: ["Steps with available=false need more token abilities.", "Ask the user before every action that needs confirm=true."],
      },
    };
  }
  const search = args.search ?? null;
  if (search !== null && (typeof search !== "string" || search.trim() === "")) return { error: "search must be a non-empty string when provided." };
  let tools = visible;
  if (typeof search === "string") {
    const needle = search.trim().toLowerCase();
    tools = Object.fromEntries(Object.entries(visible).filter(([name, t]) => name.includes(needle) || t.summary.toLowerCase().includes(needle)));
  }
  return {
    data: {
      start_here: START_HERE.filter((name) => tools[name] !== undefined),
      read_tools: summaries(Object.fromEntries(Object.entries(tools).filter(([, t]) => t.read_only))),
      change_tools: summaries(Object.fromEntries(Object.entries(tools).filter(([, t]) => !t.read_only))),
      recipes: Object.fromEntries(Object.entries(RECIPES).map(([name, r]) => [name, r.description])),
      workflow: [
        "Resolve a UUID with search_resources or list_*, then get_* for details.",
        "Debug with list_deployments / get_deployment before get_logs.",
        "Change tools use the same validation and permissions as the REST API.",
        "Ask the user before every action that needs confirm=true.",
        "Call coolify_help with topic=<recipe> for step-by-step guides.",
      ],
    },
  };
}
