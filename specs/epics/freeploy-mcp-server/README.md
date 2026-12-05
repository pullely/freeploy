# Epic: freeploy-mcp-server (MC)

**Coolify ships an MCP server: an AI agent holding a team's API token can
read, deploy and change that team's servers and resources over one
Streamable HTTP endpoint, `/mcp`, with the same permissions as the REST API.
Freeploy already has the switches for it (the instance's and each team's
"MCP server" settings, the `is_mcp` deployment source, the `mcp` audit
source), but no endpoint reads them. This epic ports Coolify's MCP server
at `91b7e3e`: the endpoint and its middleware, the protocol, 83 tools
(147 grouped actions), 2 prompts and 2 resources. Tool names, descriptions,
schemas, annotations, the response envelope, the redaction rules and the
error messages stay exactly as Coolify has them, so an agent prompt or a
client configuration written for Coolify works against Freeploy unchanged.**

A team that turns the MCP server on gets the endpoint
`https://<edge>/mcp` (`https://api.freeploy.io/mcp` once the domain is
attached). Any MCP client that sends a bearer token can use it: Claude Code,
Cursor, VS Code, Claude Desktop through a remote connector, CI jobs. The
token's abilities (`read`, `read:sensitive`, `deploy`, `write`, `delete`,
`root`) decide which tools the client sees. Write tools never touch the
database themselves: they run the same `/api/v1` route that a REST call would,
so validation, policies and audit are the REST API's own.

Freeploy is a port of [Coolify](https://github.com/coollabsio/coolify)
(Apache-2.0) at `91b7e3e`; this epic extends the
[freeploy-coolify-parity](../freeploy-coolify-parity/README.md) epic (DP) and
follows its rules (exact port, measured against the reference).

## Status

| Field | Value |
|-------|-------|
| Status | Planned. Spec only; no code yet |
| Cluster | **MC** (MC0–MC4) |
| Owner(s) | `apps/api-edge` (the `/mcp` route, its middleware, the protocol, the REST bridge) · `apps/deploy-core-worker` (the tools that read the `deploy` schema) · `packages/contracts` (`coolify-mcp`: tool definitions, schemas, the response envelope) · `apps/deploy-web` (the switches' copy and the endpoint callout) · `tools/parity` (the MCP gate) |
| Builds on | DP9 (`/api/v1`: all 330 operations ported), DP-107 (the instance and team MCP switches, the `mcp` audit source), DP-70 (Coolify's API tokens and abilities) |
| Changes | Adds `POST /mcp` to api-edge and one internal route to deploy-core-worker. No new worker, no new service binding, no new table |
| Decisions locked | (1) The endpoint lives on api-edge, the public host that already serves `/api/v1`, as Coolify serves `/mcp` beside `/api/v1`. (2) Write tools run `/api/v1` routes in-process through api-edge's own handler, Coolify's `CallsRestApi` sub-request. (3) Read tools that Coolify answers from the database run in deploy-core-worker over the existing `DEPLOY_CORE_WORKER` binding. (4) Names, descriptions, schemas, annotations and messages are Coolify's, byte for byte. (5) Bearer tokens only (Coolify's Sanctum tokens); OAuth is out of scope |
| Gate | MC1 (the endpoint and protocol) lands before any tool beyond `coolify_help`; every tool PR adds its Pest cases from `tests/Feature/Mcp/*` as Jest cases |
| Design inventory | [`inventory/mcp-tools.json`](inventory/mcp-tools.json), generated from `app/Mcp` at `91b7e3e`: 83 tools, 147 actions, 2 prompts, 2 resources |

## Read order

1. `design.md`: the endpoint, the protocol, where each kind of tool runs, the REST bridge, redaction, audit
2. `implementation-plan.md`: MC0–MC4 and what "done" means for each
3. `risks-and-open-questions.md`: what could go wrong and what was decided
4. `IMPLEMENTATION-STATUS.md`: what actually shipped
5. `inventory/mcp-tools.json`: every tool, its kind, abilities, actions and milestone
6. `tasks/`: the task contract templates, attached to the Orunbase tasks when they are minted

## Milestones at a glance

| Milestone | What it lands | Done when |
|---|---|---|
| MC0 — the spec | this doc set, the tool inventory, the Orunbase epic, milestones and tasks | the epic and its tasks read in Orunbase; the inventory regenerates without drift |
| MC1 — endpoint and protocol | `POST /mcp` on api-edge with Coolify's five middleware, the laravel/mcp v1.2.0 protocol, the tool registry (ability and team-level filters), the response envelope, audit, the REST bridge, `coolify_help` | McpEndpointTest's 26 cases, CallsRestApiTest and BuildsResponseActionsTest pass as Jest cases; Claude Code connects to stage and lists tools |
| MC2 — read tools, prompts and resources | the 50 read-only tools, `troubleshoot_application`, `explain_failed_deploy`, `coolify://overview`, `coolify://application/{uuid}` | McpReadToolsTest, McpDataToolsTest, McpServerToolsTest and McpLogRedactionTest pass; a read-only token on stage lists and inspects real resources |
| MC3 — lifecycle and write tools | `control`, `deploy`, `cancel_deployment` (with `is_mcp` deployments) and the 30 `manage_*`/`create_*` REST action tools | McpWriteToolsTest, McpApplicationToolsTest, McpOperationsToolsTest, McpDeployQueueTest, McpDeployPullRequestIdRangeTest pass; a deploy from Claude Code on stage shows "MCP" as its source |
| MC4 — console, docs, certification | the instance's "API and MCP" section with the endpoint callout, the team switch's copy, the API tokens page's note, docs, the parity rows, prod smoke | a token on prod connects, deploys and reads its audit line with source `mcp`; the inventory reads `verified` for every row |
