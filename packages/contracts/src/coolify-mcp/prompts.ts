// Derived from coollabsio/coolify@91b7e3e:app/Mcp/Prompts/{TroubleshootApplication,ExplainFailedDeploy}.php (Apache-2.0),
// modified.
//
// CoolifyServer's prompts: each one's Prompt::toArray() (laravel/mcp v1.2.0) and the text its handle() answers.
// The text is Coolify's, byte for byte.

/** laravel/mcp's Argument::toArray() */
export interface McpPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface McpPromptDefinition {
  name: string;
  /** Primitive::title(): Str::headline(class_basename) */
  title: string;
  description: string;
  arguments: McpPromptArgument[];
  /** handle(): Response::text() */
  text(args: Record<string, unknown>): string;
}

/** is_string($v) && $v !== '' */
const filled = (v: unknown): v is string => typeof v === "string" && v !== "";

/** TroubleshootApplication */
export const TROUBLESHOOT_APPLICATION_PROMPT: McpPromptDefinition = {
  name: "troubleshoot_application",
  title: "Troubleshoot Application",
  description: "DB-first guided workflow to diagnose an application. Live logs are optional and only when the container is running.",
  arguments: [{ name: "uuid", description: "Application UUID to troubleshoot.", required: true }],
  text(args) {
    const uuid = filled(args.uuid) ? args.uuid : "{application_uuid}";
    return `You are troubleshooting a Coolify application (UUID: \`${uuid}\`) for the authenticated team.

Use Coolify MCP tools over HTTP only (no shell/DB). Do not invent UUIDs. Team scope is enforced by the API token.

## Phase A — always available (Coolify DB / API metadata)
1. \`get_application\` uuid=\`${uuid}\` — name, status, fqdn, git, build pack.
2. If status is not running (or unknown): \`list_unhealthy_resources\` with sample_only=true, then confirm this app is listed.
3. \`list_deployments\` application_uuid=\`${uuid}\` — recent deploy statuses.
4. For any failed/cancelled/in_progress deploy: \`get_deployment\` with that deployment_uuid and **include_log_summary=true** (build failure context without full logs).
5. \`list_env_keys\` resource=application uuid=\`${uuid}\` — key **names only** (never values).
6. \`list_application_previews\` uuid=\`${uuid}\` if the issue may be PR-related.
7. \`list_storages\` / \`list_scheduled_tasks\` if storage or cron is relevant.

## Phase B — optional live host tools (only if status starts with running)
8. \`get_logs\` resource=application uuid=\`${uuid}\` lines=100–200.
   - If response has \`ok: false\`, use \`reason\` and \`next_tools\` — do **not** retry logs blindly.
   - Common reasons: not_running, server_unreachable, no_server.

## Phase C — lifecycle (only if user asked to fix and token has deploy ability)
9. \`control\` or \`deploy\` as appropriate; then poll \`get_deployment\`.

## Summary format
- Current status and whether server is reachable
- Last successful vs last failed deploy (or none)
- Evidence from deploy log_summary if any
- Missing env key names if any
- Recommended next operator actions (or control/deploy if already authorized)

Never request secrets, private keys, or unbounded build logs.`;
  },
};

/** ExplainFailedDeploy */
export const EXPLAIN_FAILED_DEPLOY_PROMPT: McpPromptDefinition = {
  name: "explain_failed_deploy",
  title: "Explain Failed Deploy",
  description: "Guided workflow to explain a failed Coolify deployment using list/get deployment tools and optional log summary.",
  arguments: [
    { name: "deployment_uuid", description: "Optional deployment UUID. Prefer this when known.", required: false },
    { name: "application_uuid", description: "Optional application UUID when deployment UUID is unknown.", required: false },
  ],
  text(args) {
    const deploymentUuid = filled(args.deployment_uuid) ? args.deployment_uuid : null;
    const applicationUuid = filled(args.application_uuid) ? args.application_uuid : null;
    const steps: string[] = [];
    if (deploymentUuid) {
      steps.push(`Call \`get_deployment\` with uuid=\`${deploymentUuid}\` and include_log_summary=true, log_lines=60.`);
      steps.push("Note status, commit, finished_at, and log_summary text (already redacted/truncated).");
      steps.push("If application_uuid is present on the result, call `get_application` for context (branch, build pack, fqdn).");
      steps.push("Optionally `list_deployments` with that application_uuid to compare with the previous successful deploy.");
    } else if (applicationUuid) {
      steps.push(`Call \`list_deployments\` with application_uuid=\`${applicationUuid}\` and review the most recent failed/cancelled items.`);
      steps.push("Pick the failed deployment_uuid and call `get_deployment` with include_log_summary=true.");
      steps.push(`Call \`get_application\` with uuid=\`${applicationUuid}\` for build/git context.`);
      steps.push("If useful, `list_env_keys` (names only) and `get_logs` for runtime errors after a partial deploy.");
    } else {
      steps.push("Call `list_deployments` (no application filter) to list currently in_progress/queued deployments, or ask the user for application_uuid / deployment_uuid.");
      steps.push("Once you have a deployment_uuid, call `get_deployment` with include_log_summary=true.");
    }
    steps.push("Explain the failure in plain language: root cause hypothesis, evidence from log_summary, and safe next steps for the human operator.");
    steps.push("Never request or display secret env values, private keys, or full unbounded build logs.");
    const numbered = steps.map((step, i) => `${i + 1}. ${step}`).join("\n");
    return `You are explaining a failed Coolify deployment for the authenticated team.\n\n${numbered}`;
  },
};

/** CoolifyServer::$prompts */
export const MCP_PROMPTS: readonly McpPromptDefinition[] = [TROUBLESHOOT_APPLICATION_PROMPT, EXPLAIN_FAILED_DEPLOY_PROMPT];

/** Prompt::toArray() */
export function promptListEntry(p: McpPromptDefinition): Record<string, unknown> {
  return { name: p.name, title: p.title, description: p.description, arguments: p.arguments.map((a) => ({ name: a.name, description: a.description, required: a.required })) };
}
