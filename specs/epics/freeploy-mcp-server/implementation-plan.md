# freeploy-mcp-server — implementation plan

Milestones land in order, one in flight at a time. Each task is one pull
request on its own branch with an `Orun-Task: <KEY>` trailer on every
commit, merged when CI's `plan` and the scoped suites are green (the DP
epic's rules, `../freeploy-coolify-parity/implementation-plan.md`). Every
task names the inventory rows it ports (`inventory/mcp-tools.json` tool
names) and the Coolify Pest file whose cases it ports. Rows move `planned →
in_progress → ported → verified`. A milestone is marked ✅ here and in
`IMPLEMENTATION-STATUS.md` in the PR that lands its last task.

Task contract templates are in [`tasks/`](tasks/), one per task below. They
are attached to the Orunbase tasks at creation (`orun task create --contract`),
and copied to `tasks/<KEY>.TaskContract.yaml` at the repository root once the
allocator issues the key.

## MC0 — the spec

This doc set, the generated tool inventory, and the Orunbase records: epic
`freeploy-mcp-server`, milestones MC0–MC4, one task per contract template.

- Coolify sources: `app/Mcp/**`, `routes/ai.php`, `app/Http/Middleware/Ensure{,Team}McpEnabled.php`, `tests/Feature/Mcp/**`, laravel/mcp `v1.2.0`.
- Freeploy components: `specs/epics/freeploy-mcp-server/**`.

**Done when**
- the epic, its five milestones and its tasks read in Orunbase (`orun task epic show freeploy-mcp-server`)
- `inventory/mcp-tools.json` counts 83 tools, 147 actions, 2 prompts, 2 resources

## MC1 — endpoint and protocol

One task each:

1. **mc1-endpoint**: `POST /mcp` on api-edge, the five middleware (design
   §1.2), GET/DELETE 405, `ValidateOrigin`, the 404/401/403 bodies; the team
   switch carried on identity-worker's token resolve; the instance switch read
   from deploy-core-worker with the existing settings cache.
2. **mc1-protocol**: laravel/mcp v1.2.0's JSON-RPC server (design §1.3):
   versions and negotiation, the 2026-07-28 header checks, status codes, 202 for
   notifications, `CoolifyServer`'s name, version, instructions and pagination;
   the registry (`toolsForCurrentActor`, `shouldRegister`, annotations);
   `packages/contracts/src/coolify-mcp` with the response envelope, `_actions`
   builders and redaction lists; `mcp.tool.called` audit; `coolify_help`.
3. **mc1-rest-bridge**: `CallsRestApi` (design §3) with the in-process
   sub-request into `handleApiV1()`, the marker header (stripped from the
   outside), blocked prefixes, path-segment rules, size limit, never-return keys,
   scrubbing; the `RestActionTool` base; the native-tool route on
   deploy-core-worker (`/v1/internal/mcp/{orgId}/tools/{tool}`) with its actor
   headers.

- Coolify sources: `routes/ai.php`, `app/Mcp/Servers/CoolifyServer.php`, `app/Mcp/Concerns/*`, `app/Mcp/Tools/{CoolifyHelp,RestActionTool}.php`, the middleware above, laravel/mcp `src/**`.
- Freeploy components: `apps/api-edge/src/{index.ts,mcp/**}`, `apps/identity-worker/src/handlers/api-tokens.ts`, `apps/deploy-core-worker/src/mcp/route.ts`, `packages/contracts/src/coolify-mcp/**`, `tests/api-edge`, `tests/identity-worker`.

**Done when**
- McpEndpointTest (26), CallsRestApiTest (1) and BuildsResponseActionsTest (9) pass as Jest cases
- the `tools/list` goldens for the six token shapes match the reference for `coolify_help` and the server's metadata
- on stage, with both switches on, `claude mcp add --transport http freeploy https://<edge>/mcp --header "Authorization: Bearer …"` connects and lists `coolify_help`; with the team switch off it gets 403, with the instance switch off 404

## MC2 — read tools, prompts and resources

The 50 rows whose `milestone` is `MC2` in the inventory, by area, one task each:

1. **mc2-orientation**: `get_infrastructure_overview`, `search_resources`, `list_unhealthy_resources`, `get_current_team`, `list_team_members`; the `coolify-overview` resource.
2. **mc2-servers**: `list_servers`, `get_server`, `get_server_domains`, `get_server_resources`, `get_server_metrics`, `list_destinations`, `get_destination`.
3. **mc2-projects**: `list_projects`, `get_project`, `get_environment`, `list_resources`, `list_tags`, `list_resource_tags`.
4. **mc2-applications**: `list_applications`, `get_application`, `list_application_previews`, `get_application_preview`, `list_rollback_images`, `list_deployments`, `get_deployment`; the `coolify-application` resource; both prompts. (`get_logs` moved to mc2-databases-services: it resolves databases and services too.)
5. **mc2-databases-services**: `list_databases`, `get_database`, `list_database_backups`, `list_backup_executions`, `get_database_import`, `list_services`, `get_service`, `list_service_applications`, `get_service_application`, `list_service_databases`, `get_service_database`, `list_service_templates`, `get_logs`.
6. **mc2-config**: `list_env_keys`, `list_shared_env_keys`, `get_env_values`, `list_storages`, `list_scheduled_tasks`, `list_scheduled_task_executions`, `list_github_apps`, `list_github_repositories`, `list_github_branches`, `list_audit_events`, `get_vulnerabilities`.

- Coolify sources: the `App\Mcp\Tools\*` classes above, `app/Mcp/{Prompts,Resources}/*`, `app/Mcp/Concerns/{McpStatusFilters,ResolvesResource}.php`.
- Freeploy components: `apps/deploy-core-worker/src/mcp/**`, `apps/api-edge/src/mcp/tools/**`, `packages/contracts/src/coolify-mcp/**`, `tests/deploy-core-worker`, `tests/api-edge`.

**Done when**
- McpReadToolsTest (80), McpDataToolsTest (36), McpServerToolsTest (52), McpLogRedactionTest (5) and McpImproveTest (5) pass as Jest cases, each case in the task that ports its tool
- the `tools/list` goldens match for every MC2 tool, the prompts and the resources
- on stage, a `read` token lists and inspects the stage fixtures; `get_logs` on a running application returns redacted lines; a project-limited token sees no team-level tool

## MC3 — lifecycle and write tools

The 33 rows whose `milestone` is `MC3`, one task each group:

1. **mc3-lifecycle**: `control`, `deploy` (by uuid or by tag, `force`, `pull_request_id`, `cancel_previous`), `cancel_deployment`, `rollback_application`; `is_mcp` set on the deployments they queue.
2. **mc3-resources**: `manage_project`, `create_application`, `manage_application`, `manage_preview`, `create_database`, `manage_database`, `create_service`, `manage_service`.
3. **mc3-config**: `manage_env`, `manage_shared_env`, `manage_storage`, `manage_scheduled_task`, `manage_backup`, `manage_tags`, `manage_dns`, `manage_secret_manager`.
4. **mc3-infrastructure**: `manage_server`, `manage_proxy`, `manage_cloudflare_tunnel`, `docker_cleanup`, `manage_destination`, `manage_registry`, `manage_private_key`, `manage_s3_storage`, `manage_git_source`, `manage_integration_tokens`, `cloud_provider`, `manage_notifications`, `manage_image_scanning`.

- Coolify sources: the `App\Mcp\Tools\*` classes above, `app/Actions/**` that `control` and `cancel_deployment` call, `database/migrations/2026_11_03_120133_add_is_mcp_to_application_deployment_queues_table.php`.
- Freeploy components: `apps/api-edge/src/mcp/tools/**`, `apps/deploy-core-worker/src/mcp/**`, `apps/deploy-core-worker/src/api-v1/application-deploy.ts`, `tests/api-edge`, `tests/deploy-core-worker`.

**Done when**
- McpWriteToolsTest (8), McpApplicationToolsTest (25), McpOperationsToolsTest (24), McpDeployQueueTest (3) and McpDeployPullRequestIdRangeTest (1) pass as Jest cases
- the `tools/list` goldens match for all 83 tools and every token shape
- on stage, Claude Code with a `deploy` token restarts and deploys a fixture application; the deployment list shows "MCP" as its source; a `write` token sets an env var; `delete` actions refuse without `confirm=true`

## MC4 — console, docs, certification

1. **mc4-console**: the operator's Settings → Advanced "API and MCP" section
   (the `is_mcp_server_enabled` listbox, its helper, the "MCP endpoint"
   callout with the copy button), the team page's listbox helper as
   Coolify words it, the API tokens page's note "REST API requests are
   rejected. Tokens still authenticate the MCP endpoint when the MCP server is
   enabled.", the global search entry; the visual gate on those screens.
2. **mc4-docs-certification**: `apps/api-edge/docs` (overview, architecture,
   runbook) gain the MCP endpoint; `ai/context/operations.md` gains "Using the
   MCP endpoint"; the inventory reads `verified`; the parity report gains the
   MCP row; prod smoke.

- Coolify sources: `resources/views/livewire/settings/advanced.blade.php`, `app/Livewire/Settings/Advanced.php`, `resources/views/livewire/team/index.blade.php`, `resources/views/livewire/security/api-tokens.blade.php`, `app/Livewire/GlobalSearch.php`.
- Freeploy components: `apps/deploy-web/src/pages/**`, `apps/api-edge/docs/**`, `ai/context/operations.md`, `tools/parity/**`, `specs/epics/freeploy-mcp-server/**`.

**Done when**
- the visual gate (≤ 0.5%) passes on Settings → Advanced, Team and API tokens
- on prod, a token connects, deploys a fixture and finds its `mcp.tool.called` line under the audit log's MCP source
- every inventory row reads `verified`, and the epic reads done in Orunbase
