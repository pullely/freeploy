# freeploy-mcp-server (MC) — Implementation status

As-built ≠ intent. This file records what actually shipped, and every place
the code departed from `design.md`.

| Milestone | State | PR |
|---|---|---|
| MC0 — the spec | Merged; the Orunbase records are still to be created from `tasks/` (blocked on a token) | #239 |
| MC1 — endpoint and protocol | Merged | #254 |
| MC2 — read tools, prompts and resources | In progress: mc2-projects (#255), mc2-orientation (#256), mc2-servers (#257) and mc2-applications (#258, #259) merged; mc2-databases-services part A, the databases (#260); part B, the services (#261); `get_logs` (#262), which completes mc2-databases-services; mc2-config part A, the variable keys, `get_env_values` and storages (#263); part B, the scheduled tasks, `list_audit_events` and `get_vulnerabilities` (#264); part C, the GitHub tools (#265), which ports the last of the 50 MC2 tools; the `tools/list`, prompts and resources goldens (#266). Still to do: the stage check of MC2's exit criteria | #255–#266 |
| MC3 — lifecycle and write tools | All 83 tools of CoolifyServer::TOOLS are served, and the `tools/list` goldens match each for every token shape. mc3-resources (#267), mc3-config (#268), mc3-infrastructure (#269), mc3-lifecycle part 1 (#270) and part 2, `control` (#271). Still to do: the stage check of MC3's exit criteria (a deploy and a control through `/mcp` on stage) | #267–#271 |
| MC4 — console, docs, certification | mc4-console (#272) and mc4-docs-certification's docs and parity row (this PR) merged. Still to do: the prod certification (a token connects, deploys a fixture and finds its `mcp.tool.called` line), after which every inventory row reads `verified`, and the epic's Orunbase records | #272 |

**Inventory.** `inventory/mcp-tools.json`, generated from Coolify's
`app/Mcp` at `91b7e3e`: 83 tools (46 native, 36 REST action, 1 REST bridge;
28 team-level), 147 actions, 2 prompts, 2 resources. A row is `planned` until its task ports it.

**What Freeploy already has.** The instance switch and `/api/v1/mcp/{enable,disable}` (DP-107), the team switch on the
team page (DP-214), the `is_mcp` deployment column and its "MCP" source label,
the audit log's `mcp` source filter, and Coolify's redactor
(`apps/deploy-core-worker/src/helpers/remote-process.ts`). No endpoint reads the switches yet
(`apps/deploy-core-worker/src/api-v1/instance-switches.ts` says so).

## MC1 — as built

**Endpoint** (`apps/api-edge/src/mcp/index.ts`). `POST /mcp` on api-edge, with Coolify's middleware in Coolify's order:
- `mcp.enabled` reads `is_mcp_server_enabled` live from deploy-core's `GET /v1/internal/mcp/enabled`. There is no cache, so a toggle applies to the next request.
- `api.ip.allowed`.
- `auth:sanctum` and `api.token.team` read identity's resolve endpoint, `?mcp=1`.
- `mcp.team.enabled` reads `membership.organizations.is_mcp_server_enabled`, which identity returns as `mcpEnabled` only when `/mcp` asks.

`/mcp` is not throttled: Coolify's `ThrottleFailedApiRequests` covers `api/*` only. GET and DELETE answer 405 with `Allow: POST`, as laravel/mcp's route does.

**Protocol** (`apps/api-edge/src/mcp/protocol.ts`). The laravel/mcp v1.2.0 server is ported:
- the JSON-RPC errors and their HTTP statuses;
- the protocol-version negotiation, the `_meta` serverInfo, and the `resultType`/`ttlMs`/`cacheScope` envelope;
- the `ValidateOrigin` and `ValidateMcpHeaders` middleware;
- cursor pagination of 100, with PHP's `\/` escaping in JSON-RPC output;
- `subscriptions/listen` as SSE, and `completion/complete` → −32601.

**Contracts** (`packages/contracts/src/coolify-mcp*`):
- the 83 tool definitions, in registration order, with their schemas in PHP's attribute order;
- the team-level list (28), the server instructions, and `BuildsResponse` (`respond`, the action suggestions, `scrubSensitive`, `removeNeverReturnedKeys`);
- `coolify_help` and its recipes.

**REST bridge** (`apps/api-edge/src/mcp/rest-bridge.ts`). `CallsRestApi` runs the route through api-edge's own `/api/v1` pipeline (`handleApiV1Bridge`), with the `/mcp` request's token:
- `ApiAllowed`'s `API_ENABLED` check is skipped, as Coolify's `mcp_rest_bridge` attribute skips it; the IP allow-list still applies.
- Sentinel's routes are skipped.
- Audit lines are renamed `api.*` → `mcp.*`, at the edge and in deploy-core (the `x-mcp-rest-bridge: 1` marker, which api-edge always rebuilds, so a client cannot send it).

**Registry.** In MC1 only `coolify_help` is registered; MC2 and MC3 add the rest. The test cases that need later tools are `it.todo` in `tests/api-edge/src/mcp.test.ts`.

**Audit.** `mcp.tool.called` (info) and `mcp.auth.*` (warning) are accepted by deploy-core's edge-line endpoint. As with DP-340's lines, the team is the line's org, not a `team_id` field.

### Departures and corrections
- `design.md` said a hidden tool called by name answers "Missing required permissions". Coolify's test shows it answers −32602 `Tool [x] not found.` The design doc is corrected.
- The test suites are Jest (ts-jest, ESM), not Vitest. The docs are corrected.
- The team switch is read through identity's token store, not membership's role answer, so `/api/v1` pays no extra query.
- Freeploy tokens are always team-wide, so `coversWholeTeam` is always true and the team-level filter never hides a tool. The filter is ported for parity.
- McpEndpointTest's CF-Connecting-IP spoofing case does not apply: on Workers, the header is set by Cloudflare.
- `tests/deploy-core-worker/src/audit-action-lines.test.ts` still expected "another Coolify instance" after DP-332 renamed it. Fixed here.

### Verification
- api-edge: `mcp.test.ts` 38 passed and 9 todo; `mcp-rest-bridge.test.ts` 33 passed.
- deploy-core: `audit-action-lines.test.ts` 11 passed.
- identity: 293 passed.
- contracts: 116 passed.
- Typecheck is clean except `web-console-next`, which has a lucide/React types mismatch that is also on main.
- Pre-existing failures, identical on main: api-edge's `{auth,org,project}-facade` (12) and deploy-core's `server-pages`/`sudo-actions` (2).

## MC2 — as built

### mc2-projects
The following tools are ported, and their inventory rows are `ported`: `list_projects`, `get_project`, `get_environment`, `list_resources`, `list_resource_tags`, `list_tags`. `coolify_help`'s row, ported in MC1, is updated too.

**How a native tool runs:**
- **Definition.** It lives in `packages/contracts/src/coolify-mcp/read-tools.ts`: name, title, description, annotations and schema.
- **api-edge** (`apps/api-edge/src/mcp/tools/native.ts`):
  - runs `ensureAbility()`, using the definition's `ability`, which defaults to `read`;
  - posts `{args, can_read_sensitive, abilities}` to deploy-core's `POST /v1/internal/mcp/{org}/tools/{tool}`, with the token's user as the actor;
  - applies `respond()`, filtering `_actions` to the tools this token sees, and writes the `mcp.tool.called` line.
- **deploy-core** (`apps/deploy-core-worker/src/mcp/native.ts`, `mcp/tools/projects.ts`) runs the tool's queries in one `withOrg()` transaction. Row-level security is ResolvesTeam's team scope. It returns the tool's data, actions, pagination and audit context, or its error message.
- **Failure.** If deploy-core fails (non-2xx), the edge throws, and laravel/mcp answers "An internal server error occurred." The edge's `NativeToolUnavailable` error covers this.

**Queries.** They are Coolify's Eloquent queries in SQL:
- Soft-deleted applications, services and standalone databases are excluded, as `SoftDeletes` excludes them.
- A service's status is the `Service::status` accessor (`serviceStatusOf`).
- `get_environment` sorts databases with `strnatcasecmp` on lower-cased names. This is Coolify's `sortBy(strtolower, SORT_NATURAL)`, a stable sort.
- `list_resources` is one `UNION ALL` across the models. Its project and tag filters are bound parameters.

**Departures:**
- Where Coolify orders by `name` alone, Freeploy adds the row's `id` (for `list_resources`, `uuid`) as a tie-breaker. PostgreSQL leaves the order of ties undefined; this makes pages deterministic without changing the order when names differ.
- `resolveTeamId()`'s "Invalid token." cannot occur: api-edge resolves the token, and its user's membership, on every request (`api.token.team`) before any tool runs.

**Tests:**
- McpReadToolsTest's and McpEndpointTest's cases for these tools run against PGlite with the deploy schema at head: `tests/deploy-core-worker/src/mcp-read-projects.test.ts`, 12 cases. Freeploy adds cases for validation messages and service status.
- The edge's forwarding, audit, `_actions` filtering and failure path: `tests/api-edge/src/mcp.test.ts`.

### mc2-orientation
The following tools are ported, and their inventory rows are `ported`: `get_infrastructure_overview`, `search_resources`, `list_unhealthy_resources`, `get_current_team`, `list_team_members`. The `coolify://overview` resource (InfrastructureOverviewResource) is ported too.

**Where they run:**
- The three orientation tools, and the overview resource's rows (native endpoint `overview_resource`), run in deploy-core: `apps/deploy-core-worker/src/mcp/tools/orientation.ts`.
- `get_current_team` and `list_team_members` run in identity-worker (`apps/identity-worker/src/handlers/mcp-tools.ts`), at the same `POST /v1/internal/mcp/{org}/tools/{tool}` path. Coolify's `teams` and `team_user` are membership-worker's organization and members plus identity's `users`. A definition's `worker: "identity"` tells the edge which worker to call.

**Resources.** The edge serves `resources/list` and `resources/read` for `coolify://overview` (`apps/api-edge/src/mcp/resources.ts`):
- `ensureAbility('read')` runs first. A denial, like any resource `Response::error`, is the JSON-RPC error −32603 carrying the message (laravel/mcp's `toJsonRpcResponse`), audited as `coolify-overview` / `denied`. A success writes no audit line, as in Coolify.
- The text is `json_encode(JSON_PRETTY_PRINT)` (`phpPrettyJson`): four-space indent, escaped `/` and non-ASCII.

**Queries:**
- `open_deployments` matches `application_deployment_queues.application_id` (a string column) against the team's application ids as text, so another team's deployment on a shared server is not counted.
- `list_unhealthy_resources`'s full mode walks applications (by name), servers, services (by name, with the `Service::status` scan), then databases in type order, as Coolify's windowed collectors do.
- `search_resources` lower-cases with ASCII rules (`strtolower`), and sorts exact matches first with a stable sort.

**Departures:**
- `get_current_team`: Freeploy organizations have no description and are never personal teams, so `description` is `null` and `personal_team` is `false`. `member_count` counts active user members that still have a user row.
- `list_team_members`: `role` is the member's org-scope Freeploy roles mapped to Coolify's (`coolifyRole`: owner, admin, member), or `null` when there are none. Members are ordered by name with NULLs last (PostgreSQL's order), in memory, because members and users live in different services.
- Name tie-breakers follow mc2-projects: `id`.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-orientation.test.ts` (PGlite, 11 cases): McpEndpointTest's "get_infrastructure_overview returns counts"; McpReadToolsTest's overview, search, unhealthy (team scope, sample, both full-mode pagination cases) and shared-server deployment cases; McpImproveTest's sample case; the overview resource's rows.
- `tests/identity-worker/src/mcp-team-tools.test.ts` (6 cases): McpReadToolsTest's "get_current_team and list_team_members are team scoped", plus ordering, paging and the handler's refusals.
- `tests/api-edge/src/mcp.test.ts`: worker routing, the overview counts as the edge answers them, and McpReadToolsTest's two resource cases (list; read with batched counts), plus the denied and unknown-resource errors.

### mc2-servers
The following tools are ported, and their inventory rows are `ported`: `list_servers`, `get_server`, `get_server_domains`, `get_server_resources`, `list_destinations`, `get_destination`, `get_server_metrics`. They run in deploy-core (`apps/deploy-core-worker/src/mcp/tools/servers.ts`).

**Reused ports:**
- `get_server`'s data is the server's `toArray()` with its loaded settings: the REST API's `nestedServer()` with no hidden column made visible, then `scrubSensitive()`, then the settings' `is_reachable`, `is_usable` and `connection_timeout`.
- `get_server_resources` is `definedResources()` and the status accessors of `api-v1/servers.ts`.
- `get_server_metrics` reads Sentinel through the Metrics page's SSH batch (`readSentinelBatch()`, split out of `readFleetServer()`), and parses it with `summaryOf()` and `seriesRows()`.

**Queries:**
- A server is the org's and not deleted (`SoftDeletes`). A destination is one whose server is the org's and not deleted (`whereHas('server')`).
- `get_server_domains` matches applications to the server's standalone and swarm destinations by type and id, so a swarm id equal to another server's standalone id is not confused.
- `list_destinations` lists standalone destinations, then swarm ones, each in id order. `list_servers` orders by name, then id.

**Departures:**
- `get_server_metrics` asks Sentinel in one SSH batch, where Coolify's client makes one request per endpoint. The answers are the same. A Sentinel answer that is missing or an error is an empty series, as Coolify's `safely()` gives. Reading the batch can store a new Sentinel token, as `ensureValidSentinelToken()` does in Coolify.
- `minutes` is validated as `FILTER_VALIDATE_INT` (`filterValidateInt`).

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-servers.test.ts` (PGlite, 16 cases) covers:
  - McpReadToolsTest's server, domain and destination cases: team scope, IPv6 hosts, polymorphic destinations, and the reachable filter;
  - McpEndpointTest's `get_server` scrubbing;
  - McpServerToolsTest's four `get_server_metrics` cases, with the SSH remote stubbed as Coolify stubs its client.
- `tests/api-edge/src/mcp.test.ts`: `get_server` through the edge.

### mc2-applications (part A)
The following tools are ported, and their inventory rows are `ported`: `list_applications`, `get_application`, `list_application_previews`, `get_application_preview`, `list_rollback_images`. Part B ports `list_deployments`, `get_deployment`, the two prompts and the application resource. `get_logs` reads databases and services too, so it moves to mc2-databases-services.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/applications.ts`):
- `list_applications` validates and applies Coolify's six filters. The tag filter goes through `taggables`. The server filter matches standalone and swarm destinations by type and id. Status and name use `LOWER(…) LIKE '%…%'`; as in Coolify, `%` and `_` in the value are not escaped. The list is ordered by name, then id. Each row's status is the status accessor (with additional servers).
- `get_application` is the application's `toArray()` (`applicationToArray()` in `api-v1/applications.ts`, shared with the REST API's model), scrubbed. The commands and custom configuration are made visible only to a token that can read sensitive data. Its `_actions` are `actionsForApplication()`.
- `list_application_previews` lists the previews that are not deleted, newest pull request first. `last_online_at` has no cast and is given as Eloquent reads it (`Y-m-d H:i:s`).

**RestActionTool** (api-edge, `apps/api-edge/src/mcp/tools/rest-action.ts`):
- This is the port of `RestActionTool::handle()`, which MC3's action tools also use.
- The action is validated against the actions the token can see. The action's ability is checked before an unknown resource, data or path parameter. `confirm` is checked where the action asks for it.
- The fixed route runs through the REST bridge. A REST error answers its message, plus `errors` and `conflict` as `json_encode()` writes them (`phpDefaultJson`).
- `get_application_preview` and `list_rollback_images` are its first two tools (`REST_READ_TOOLS` in contracts).

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-applications.test.ts` (PGlite, 14 cases) covers McpReadToolsTest's cases for these tools:
  - the status, server (by destination type), project and pagination filters;
  - `get_application`'s secrets, with and without `read:sensitive`;
  - `list_application_previews`'s team scope;
  - tag and name filters and validation.
- `tests/api-edge/src/mcp.test.ts` covers McpApplicationToolsTest's `get_application_preview` and `list_rollback_images` cases (team scope, the `read:sensitive` gate for logs), plus `RestActionTool`'s validation and REST error message.

### mc2-applications (part B)
The following are ported, and their inventory rows are `ported`:
- the tools `list_deployments` and `get_deployment`;
- the prompts `troubleshoot_application` and `explain_failed_deploy`;
- the resource `coolify-application` (`coolify://application/{uuid}`).

`get_logs` moves to mc2-databases-services, because it resolves databases, services and their parts as well as applications.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/deployments.ts`):
- `list_deployments` has two modes.
  - With `application_uuid`, it lists that application's history, newest `created_at` first.
  - Without it, it lists the deployments of the team's applications that are not deleted, newest id first. They are `in_progress` and `queued` by default, one status when given, or every status for `all`.
  - `application_deployment_queues.application_id` is a varchar, so it is matched against the application's id as text, as Coolify does.
- `get_deployment` finds the deployment, then its application, including a deleted one (`withTrashed()`). The application must belong to the team.
  - `include_log_summary` is `buildLogSummary()`: the last `log_lines` (1–100, `(int)` cast) visible entries, `[err] ` before stderr, redacted with `SensitiveDataRedactor`, and capped to the last 8000 bytes. Plain-text logs are split on line breaks.
  - The `read:sensitive` check for `include_log_summary` runs at the edge after the `read` check and before deploy-core is asked, so it is audited as a denial (`ABILITY_FLAGS` in `tools/native.ts`).
- `application_resource` is `ApplicationResource`'s summary (with the status accessor). The edge pretty-prints it as `json_encode(JSON_PRETTY_PRINT)`.

**Edge:**
- `mcp/prompts.ts` lists the prompts as `Prompt::toArray()` does and answers `prompts/get` as GetPrompt does: the description and one user text message. The prompt text is generated from Coolify's source (`contracts/coolify-mcp/prompts.ts`).
- `mcp/resources.ts` adds the template resource. `matchUriTemplate()` ports laravel/mcp's `UriTemplate::match()`: one path segment for each variable.

**Departure:**
- `truncateText()` keeps the last 8000 bytes, as `substr()` does. Where that cuts a multi-byte character, the broken bytes are decoded as U+FFFD. PHP would hand invalid UTF-8 to `json_encode()`.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-deployments.test.ts` (PGlite, 11 cases) covers McpReadToolsTest's cases:
  - deployments are team scoped and their logs scrubbed, including on a shared server;
  - the three `include_log_summary` cases;
  - deployments of a deleted application;
  - status and history filtering, `buildLogSummary()`'s edges, and the resource's document.
- `tests/api-edge/src/mcp.test.ts` covers:
  - the prompts list (as serialized) and both prompts' text;
  - the template list and read;
  - the `include_log_summary` denial.

### mc2-databases-services (part A: databases)
The following tools are ported, and their inventory rows are `ported`: `list_databases`, `get_database`, `list_database_backups`, `list_backup_executions` and `get_database_import`. Part B ports the service tools, `list_service_templates` and `get_logs`.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/databases.ts`):
- `list_databases` is ListDatabases' union over the nine engine tables, in Coolify's steps:
  - the team's projects (one with `project_uuid`), then their environments (one with `environment_uuid`, which must be in those projects);
  - with `server_uuid`, the server's standalone and swarm destination ids, kept apart by type;
  - name and status `LOWER(…) LIKE` (unescaped, as in Coolify);
  - ordered by name, then uuid. Each row's status is the raw column and its type is `standalone-{engine}`.
- `get_database` is the model's `toArray()` (`databaseToArray()` in `api-v1/databases.ts`): the columns in Coolify's order but `$hidden`, the status accessor, then `database_type` and `server_status`. The passwords, init scripts and connection URLs stay hidden. The `CONFIGURATION_ATTRIBUTES` (the engine's configuration file and `custom_docker_run_options`) are visible to a token that can read sensitive data. The result is scrubbed.
- `list_database_backups` lists the database's schedules, newest first, with the primary S3 storage's uuid and every selected storage's uuid, primary first (`selectedBackupStorages()`, the port of `selectedS3Storages()`).
- `list_backup_executions` lists a schedule's runs, ordered by `created_at` then id, both newest first.
  - `size` is cast to an integer.
  - The messages are included and redacted only for a token with `root` or `read:sensitive`. This checks the token's own abilities, as Coolify does here, not the role.

**RestActionTool:** `get_database_import` has one `get` action with two `paths`, `database` and `service_database`, which call Freeploy's import status routes.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-databases.test.ts` (PGlite, 11 cases) covers McpReadToolsTest's database cases:
  - filters, team scope, destination type, query-layer pagination;
  - `get_database` with and without `read:sensitive`;
  - S3 destinations primary first;
  - execution messages.
- `tests/api-edge/src/mcp.test.ts` covers McpDataToolsTest's two `get_database_import` cases.

### mc2-databases-services (part B: services)
The following tools are ported, and their inventory rows are `ported`: `list_services`, `get_service`, `list_service_applications`, `get_service_application`, `list_service_databases`, `get_service_database` and `list_service_templates`.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/services.ts`):
- `list_services` follows ListServices:
  - filters by project, environment, and server. A server matches the service's own `server_id`, or its standalone or swarm destinations, kept apart by type;
  - `LOWER(name) LIKE` for the name filter;
  - ordered by name, then id.
  - With `status`, `paginateServicesByStatus()` applies: every matching service is read in order and its computed status (the Service status accessor over its parts) is matched case-insensitively before the page is cut, so the total counts matches only.
- `get_service` is `setRelations([])->toArray()` (`serviceToArray()` in `api-v1/services.ts`): the columns in Coolify's order, then `server_status` and `status`.
  - The Compose files are visible only to a token that can read sensitive data. The result is scrubbed.
  - `redactLockedApiResourceValues()` then replaces locked values in `docker_compose` with `<locked>`.
- The locked values are `serviceLockedValues()`, a full port of `redactLockedValuesInGeneratedCompose()`'s set:
  - the locked shared variables that `docker_compose_raw` references within the service's scopes (team, project, environment, destination server);
  - then `logRedactionSecretsFor($service)['locked']` (`resourceLogSecrets()`).
  - The REST service routes use the same function now. Before, they missed referenced shared variables.
- `list_service_applications` and `list_service_databases` list the parts that are not deleted, in Coolify's summary fields.
- `get_service_application` and `get_service_database` return the explicit field whitelists:
  - The part must belong to the named service, which must not be deleted.
  - `last_online_at` has no cast, so it is the raw `Y-m-d H:i:s` string. A service database has no `fqdn` column, so `fqdn` is null.
  - The `get_logs` action points at the part with its `parent_uuid`.
- `list_service_templates` is the catalogue without its Compose content:
  - `type`, `slogan`, `category`, string `tags`, `documentation` and a string `port`;
  - matched by the lowercased, trimmed search over type, slogan, category and tags;
  - sorted by type, then paginated.

`NativeToolContext` now carries `orgId` and `env`, for the cipher that decrypts the locked values.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-services.test.ts` (PGlite, 14 cases) covers McpReadToolsTest's service cases and McpDataToolsTest's `list_service_templates` cases:
  - filters, including the status filter before pagination;
  - `get_service` hiding the server and the Compose files, and the locked shared variable redaction;
  - the whitelists and team scope.
- The `coolify_help` expectation in `tests/api-edge/src/mcp.test.ts` lists the new tools.

### mc2-databases-services (get_logs)
`get_logs` is ported, and its inventory row is `ported`. This completes mc2-databases-services.

**Native tool** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/logs.ts`), GetLogs in Coolify's order:
- Registration and arguments:
  - The tool is registered only for a token that can read sensitive data (`shouldRegister`: `read:sensitive` or `root`). The edge's ability check is `read:sensitive`, so a read token gets "Tool [get_logs] not found.".
  - `resource` must be one of the five log resource types, and `uuid` is required.
  - The resource is resolved within the team (`resolveTeamLogResource()`). A service part is resolved by name order, and by its parent when `parent_uuid` is given.
- `lines` is `normalizeMcpLogLines()`: 100 by default, at most 500, and 100 for `all` or a value that is not positive. `show_timestamps` is FILTER_VALIDATE_BOOLEAN.
- `preflightFailure()` reads only the database: a status that is not running, then no server, then an unreachable server. Each answers `{ ok: false, reason, message, resource, uuid, status, server, next_tools }`, audited with `outcome: unavailable`.
- `next_tools` keeps only the tools the token sees (`onlyVisibleTools()`):
  - api-edge now sends `visible_tools` with every native call. `NativeToolContext.visibleTools` holds it.
  - Coolify's `new \stdClass` args stay `{}`: deploy-core encodes an empty `phpObject()` with `toWire()`, and api-edge restores it with `fromWire()`, because a WeakSet mark does not survive JSON.
- `fetchLogs()` reads the logs over the server's SSH remote:
  - an application's first current container (`currentApplicationContainers()`, none on Swarm);
  - a database's container (its uuid);
  - a one-container service's `{name}-{service uuid}` container;
  - a part's own container.
  - Each container is checked with `getContainerStatus()` first.
  - A service with several parts answers `multiple_containers` with `choices`.
  - Any other failure answers `log_fetch_failed`. Without the SSH executor, the message is Freeploy's `needsExecutor()` text.
- The logs and every error message are redacted (`redactSensitiveText()`) with the resource's `logRedactionSecretsFor()` secrets:
  - an application's: `applicationSecrets()`;
  - a database's passwords and variables: `logSecrets()`;
  - a service's, which are also a part's: `serviceSecrets()`.
  - These helpers now take only `{ orgId, env }`.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-logs.test.ts` (PGlite and a stub SSH remote, 9 cases) covers the get_logs cases from McpReadToolsTest, McpImproveTest and McpLogRedactionTest:
  - redacted output and errors for an application and a database;
  - `not_running` with filtered `next_tools`;
  - `server_unreachable`;
  - no executor;
  - multiple containers and a part's container;
  - team scope and validation;
  - line caps.
- `tests/api-edge/src/mcp.test.ts` covers:
  - registration by ability (read, read:sensitive, root);
  - "not found" for a read token;
  - the `visible_tools` sent;
  - `{}` surviving the wire;
  - the `unavailable` audit outcome.

### mc2-config (part A: variables and storages)
The following tools are ported, and their inventory rows are `ported`: `list_env_keys`, `list_shared_env_keys`, `list_storages` and `get_env_values`. Part B ports the scheduled tasks, `list_audit_events` and `get_vulnerabilities`; part C, the GitHub tools.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/config.ts`). Each resolves its resource with `resolveTeamResource()`: a non-deleted application, a database (`findApiDatabase()`) or a service. Access grants confine the rows through `withOrg()`'s row-level security, as Coolify's `canAccess(Read)` does.
- `list_env_keys`:
  - lists `environment_variables` in id order, then an application's preview variables (an application's `environment_variables` are its non-preview ones);
  - deduplicates by uuid;
  - returns Coolify's key fields and their `??` defaults, never a value.
- `list_shared_env_keys`:
  - covers a project's `project` variables, or an environment's `environment` variables, ordered by key;
  - resolves the environment by uuid within the team. Failing that, it tries the uuid or name under `project_uuid`;
  - the answer carries the environment's uuid.
- `list_storages`:
  - an application's or a database's persistent storages, with `is_directory` null because the column does not exist, and its file storages, with `name` null and never the content;
  - a service has neither of its own: it lists its applications' then its databases' persistent storages, each with its `owner`.

**RestActionTool:** `get_env_values` has one `list` action (ability `read:sensitive`) with seven `paths`: `application`, `database`, `service`, `team` (no uuid), `project`, `environment` and `server`. Each calls Freeploy's `/envs` route, which applies the REST API's role check and the `is_shown_once` rule.

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-config.test.ts` (PGlite, 6 cases) covers McpReadToolsTest's `list_env_keys` and `list_shared_env_keys` cases, plus:
  - the database and service keys;
  - the environment by name;
  - the storages of an application and of a service's parts.
- `tests/api-edge/src/mcp.test.ts` covers McpDataToolsTest's `get_env_values` cases at the bridge: the paths, the team without a uuid, and no registration or call without `read:sensitive`.

### mc2-config (part B: scheduled tasks, audit events and vulnerabilities)
The following tools are ported, and their inventory rows are `ported`: `list_scheduled_tasks`, `list_scheduled_task_executions`, `list_audit_events` and `get_vulnerabilities`. Part C ports the GitHub tools.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/config.ts`). Each takes `resource` `application` or `service` (`$scheduledTaskResourceTypes`) and resolves it with the same `resolveTeamResource()` as part A. A token without `root` or `read:sensitive` still gets an answer, only without commands or messages: that is the token's own abilities, not the role check.
- `list_scheduled_tasks`:
  - lists the resource's tasks in id order, with Coolify's casts (`enabled` and `use_shell` booleans, `timeout` an integer);
  - adds `command` only with `root` or `read:sensitive`; `command_included` says which, on each task and on the answer.
- `list_scheduled_task_executions`:
  - validates `resource`, `uuid` and `task_uuid` before it resolves anything;
  - finds the task only under its resource (`Scheduled task [uuid] not found.` otherwise);
  - pages the executions newest first (`created_at`, then id), with `_pagination` naming the resource, uuid and task_uuid;
  - adds `message` only with `root` or `read:sensitive`, redacted as `redactLogText()` does with no known secrets.

**RestActionTools:**
- `list_audit_events` has one `list` action (`GET audit-events`, the events worker's route, DP-107). Its `data` is sent as the query: per_page, page, search, action, source. The route keeps the admin and owner check and the `read:sensitive` rule for actors, IPs and metadata.
- `get_vulnerabilities` has a `list` action (`GET vulnerabilities`, data: status) and a `resource` action with three `paths`: `application`, `service` and `database` (`…/{uuid}/vulnerabilities`, data: state, severity, image, search, page, per_page).

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-config.test.ts` (PGlite, 11 cases) adds McpReadToolsTest's three scheduled task cases (command omitted without `read:sensitive`, newest first across pages, messages redacted), plus a service's tasks, `root`, argument order and team scope.
- `tests/api-edge/src/mcp.test.ts` covers both RestActionTools at the bridge: the query from `data`, the resource paths, a REST error, an unknown resource and each tool's input schema. The harness gains an events worker for `audit-events`.

### mc2-config (part C: the GitHub tools)
The following tools are ported, and their inventory rows are `ported`: `list_github_apps`, `list_github_repositories` and `list_github_branches`. Every MC2 row in the inventory is now `ported`.

**Native tools** (deploy-core, `apps/deploy-core-worker/src/mcp/tools/github.ts`). `GithubApp::where(team_id)->orWhere(is_system_wide)` is the org's rows within `withOrg()`: Freeploy has no system-wide App, as on Coolify Cloud.
- `list_github_apps`:
  - pages the org's Apps by name;
  - returns Coolify's eight fields, `type` being `github` (`GithubApp::type()`), and never a secret.
- `list_github_repositories`:
  - refuses a public source, or one missing `app_id`, `installation_id` or `private_key_id`, with Coolify's message;
  - mints the installation token with the REST API's `githubInstallationTokenOf()` (the App's JWT, or integrations-worker for the Freeploy GitHub App, DP-246);
  - reads up to 20 pages of 100 of `/installation/repositories`, stopping at an empty or short page;
  - returns six fields of each repository.
- `list_github_branches`:
  - validates `github_app_uuid`, `owner` and `repo`, then the path segments (`^[A-Za-z0-9_.-]+$`), before anything is asked;
  - asks anonymously for a public source; refuses a private App without installation credentials, rather than falling back to anonymous access;
  - reads `/repos/{owner}/{repo}/branches` the same way, answering a rate limit with `githubRateLimitMessage()`.
- GitHub is asked as `Http::GitHub(...)->timeout(20)->get(...)` asks it: with the token's headers only for a private App, and with no retry. A failed token or a dropped connection is the tool's `Failed to load …: {message}`; an HTTP error is Coolify's hint with its status.
- `NativeToolContext` gains `providers`, the fetch the REST API's GitHub calls use. `githubInstallationTokenOf()` now takes only the context fields it reads.

**Registration:**
- `list_github_repositories` and `list_github_branches` are registered only when the instance has a GitHub App (`shouldRegister()`: `GithubApp::query()->exists()`, every team's).
- deploy-core's `GET /v1/internal/mcp/enabled` answers `github_app_exists` beside `enabled`, read as the platform, and only for an enabled instance.
- api-edge puts it in `McpTokenFacts.githubAppExists`.
- Both tools carry `openWorldHint` (`#[IsOpenWorld]`).

**Tests:**
- `tests/deploy-core-worker/src/mcp-read-github.test.ts` (PGlite, GitHub faked, 10 cases) covers McpReadToolsTest's five GitHub cases, plus:
  - paging;
  - every page of the repositories with the installation token;
  - GitHub's refusals;
  - a failed token;
  - argument order;
  - a rate limit.
- `tests/deploy-core-worker/src/audit-action-lines.test.ts` covers `github_app_exists` on `/mcp/enabled`.
- `tests/api-edge/src/mcp.test.ts` covers:
  - the soft registration;
  - "not found" without an App;
  - the annotations;
  - McpReadToolsTest's "tools/list includes new read tools", the MC2 todo it replaces. A read token now lists every read tool except the `read:sensitive` ones and the GitHub API tools, in `CoolifyServer::TOOLS`' order.

### mc2 goldens (the list methods against Coolify)
MC2's exit criterion "the `tools/list` goldens match for every MC2 tool, the prompts and the resources" is met.

`tests/api-edge/fixtures/mcp/` holds what Coolify's own `/mcp` answered at 91b7e3e:
- `emit.php` sent each request through Coolify's HTTP kernel, on PostgreSQL with all of Coolify's migrations;
- there are ten cases: `tools/list` for five tokens (`read`; `read`, `read:sensitive`; `root`; `read`, `write`; `read`, `deploy`) and for two of them with a GitHub App, then `prompts/list`, `resources/list` and `resources/templates/list`.

`tests/api-edge/src/mcp-goldens.test.ts` (12 cases) replays each case at the edge:
- the tools Freeploy serves are exactly the golden's tools of those names, in its order: up to 50 tools a case, each entry equal as JSON text;
- the prompts and resources answers are equal whole.

Nothing in the port had to change.

### mc3-resources (the resource write tools)
The following tools are ported, and their inventory rows are `ported`: `manage_project`, `create_application`, `manage_application`, `manage_preview`, `create_database`, `manage_database`, `create_service` and `manage_service`.

**Definitions** (`packages/contracts/src/coolify-mcp/write-tools.ts`, `RESOURCE_WRITE_TOOLS`). Each is a RestActionTool: its class's name, title, description, annotations (`#[IsReadOnly(false)] #[IsDestructive]`), `actions()`, `pathParams()` and `dataDescription()`. They were dumped from Coolify's own classes, with each protected method called through PHP, and generated into TypeScript. `fixtures/mcp/goldens.json` checks every entry for every token shape.

**Execution.** api-edge serves them through the REST bridge, MC1's port of `RestActionTool::handle()`:
- the ability check, before the action;
- `confirm=true` for the actions that need it;
- `resource` paths;
- path parameters that must be scalars without path characters;
- `data` as the body;
- the REST API's errors as the tool's.

Each route's behaviour is the REST API's own, which `/api/v1`'s goldens cover. Nothing in the bridge had to change.

**Tests** (`tests/api-edge/src/mcp.test.ts`):
- McpWriteToolsTest's cases at the bridge:
  - read-only and member tokens;
  - `confirm=true` and the delete ability;
  - REST validation errors;
  - path parameter injection (five values);
  - an unknown action.
- McpApplicationToolsTest's cases on unused path parameters, and on deleting only with `confirm` and a delete token.
- McpEndpointTest's "hidden tools cannot be called", which was a todo.
- `mcp-goldens.test.ts` now compares these eight tools too.

### mc3-config (the configuration write tools)
The following tools are ported, and their inventory rows are `ported`: `manage_env`, `manage_shared_env`, `manage_storage`, `manage_scheduled_task`, `manage_backup`, `manage_tags`, `manage_dns` and `manage_secret_manager`.

**Definitions** (`write-tools.ts`, `CONFIG_WRITE_TOOLS`). They were generated from Coolify's classes the same way as mc3-resources (`fixtures/mcp/rest-tools.php`). Most actions take a `resource` (application, database, service; for shared variables team, project, environment or server) that picks the REST path. api-edge serves them through the unchanged REST bridge.

**What a read token is shown.** `manage_dns` (`status`) and `manage_secret_manager` (`get`) each have an action with the `read` ability. So, as in Coolify, a read token is shown both of them, and `coolify_help` counts them as its change tools. The `tools/list: read` golden has both. Two older expectations in `mcp.test.ts` were written before these were served, and now say so.

**Tests** (`tests/api-edge/src/mcp.test.ts`), McpOperationsToolsTest's cases at the bridge:
- `manage_scheduled_task`:
  - create, update, execute and delete for an application and a service;
  - `confirm` for delete and execute;
  - read-only tokens, tokens without `deploy`, and member tokens.
- `manage_backup`: `confirm` for delete and delete_execution.
- `manage_storage`: `confirm` for delete, remove_backup and run_backup.
- `manage_tags`: create, rename, attach to each resource, detach and delete with `confirm`.

Team isolation is the REST API's, which the `/api/v1` goldens cover.

### mc3-infrastructure (the infrastructure write tools)
The following tools are ported, and their inventory rows are `ported`: `manage_server`, `manage_proxy`, `manage_cloudflare_tunnel`, `docker_cleanup`, `manage_destination`, `manage_registry`, `manage_private_key`, `manage_s3_storage`, `manage_git_source`, `manage_integration_tokens`, `cloud_provider`, `manage_notifications` and `manage_image_scanning`.

**Definitions** (`write-tools.ts`, `INFRASTRUCTURE_WRITE_TOOLS`). They were generated the same way as the earlier groups. Their annotations are the classes' own:
- `cloud_provider` adds `#[IsOpenWorld]`;
- `manage_notifications` adds `#[IsIdempotent]`;
- `manage_image_scanning` declares only `#[IsReadOnly(false)]`.

Every REST action tool of CoolifyServer::TOOLS is now served except `rollback_application`, which mc3-lifecycle ports. Each served tool's `tools/list` entry matches the goldens for every token shape.

**One of Coolify's own tests does not hold at 91b7e3e.** McpEndpointTest's "MCP tools declare read-only and destructive annotations" expects `destructiveHint` on every `manage_*` tool. `ManageImageScanning` has none, and Coolify's own `tools/list` answer, the golden, has none either. The port answers as Coolify's server does, and the test excepts that one tool, with a note saying why.

**Tests** (`tests/api-edge/src/mcp.test.ts`):
- McpEndpointTest's "grouped tools only list the actions the token can use", which was a todo: `manage_proxy`'s `action` enum is `get` for a read token and all four actions for root.
- McpServerToolsTest's cases at the bridge:
  - `docker_cleanup`: get, update, executions and run; `run` needs `confirm` and `deploy`; a read token may only read.
  - `manage_server`: create, update, validate, and delete with `confirm` and the delete ability.
  - `cloud_provider`: catalogs and provisioning routed by `resource`, and the REST API's `Missing required permissions: deploy` for Hostinger passed through.
  - `manage_notifications`: channels by `resource`.
  - The annotations, for a root token.
- Earlier expectations about what a read token is shown now derive from the definitions: every grouped write tool with a `read` action. The paging test's past-the-end cursor moved to offset 500, because a read token now sees more than 50 tools.

### mc3-lifecycle, part 1 (deploy, cancel_deployment, rollback_application)
The following tools are ported, and their inventory rows are `ported`: `deploy`, `cancel_deployment` and `rollback_application`. `control` follows in part 2.

**Definitions** (`packages/contracts/src/coolify-mcp/lifecycle-tools.ts`):
- `deploy` and `cancel_deployment` are native tools. Each has its class's description, annotations, `shouldRegister()` (`currentTokenCan('deploy')`) and `schema()`.
- `rollback_application` is a RestActionTool, generated like the write tools.
- `control` is defined here and served in part 2.

**`deploy`** (`Deploy::handle()`):
- **At the edge** (`apps/api-edge/src/mcp/tools/lifecycle.ts`), in Coolify's order:
  - the deploy ability;
  - exactly one of `uuid` or `tag`;
  - `cancel_previous`.
- **A deploy by tag** runs `deployByTag()` at the edge: `tag` must be a string, no `pull_request_id`, `confirm`, then the REST API's `POST deploy` through the bridge.
- **A deploy by uuid** runs in deploy-core (`apps/deploy-core-worker/src/mcp/tools/lifecycle.ts`):
  - the team's application;
  - `force`;
  - `pull_request_id` between 0 and 2147483647;
  - then `queue_application_deployment()`: DP-131's `queueDeployment()`, with the new `isMcp` option, so the row is `is_mcp`.
- **After the commit**, the started deployment is handed to its Workflow (`ApplicationDeploymentJob::dispatch()`). A job that cannot start fails the call with "Deployment could not be started: …".
- **Queue outcomes:** a full queue and an already queued commit are answered as data (`ok: false`), as Coolify's `skipped` and `queue_full` are.

**`cancel_deployment`** (`CancelDeployment::handle()`), in deploy-core:
- The deployment is found by uuid. Row-level security hides other orgs' deployments, and its application is found even if deleted.
- The status changes atomically: `queued`/`in_progress` → `cancelled-by-user`, with `finished_at`. Anything else answers "Deployment cannot be cancelled. Current status: …".
- Then the console's `cancelDeployment()` runs, with Coolify's "Deployment cancelled by user via MCP." line. It removes the helper container and starts the next queued deployment. Its failures are swallowed, as Coolify's are.

**What the engine cannot do** is the tool's error, as `/api/v1` answers it with a 501:
- deploying without SSH_SESSION and DEPLOYMENT_WORKFLOW;
- `cancel_previous` `queued` or `building`;
- a preview that `queueDeployment()` refuses.

**Audit.** A native tool can now answer its own `auditLog()` line, and api-edge writes it before `mcp.tool.called`: `mcp.deploy` and `mcp.deployment.cancelled`. A deploy by tag writes `mcp.deploy` at the edge. deploy-core's edge audit route accepts those lines and `mcp.control`, at `info`.

**After the commit.** `NativeToolContext` gains `afterCommit()` and `sql()`. What a tool defers runs once its transaction has committed, and may replace the answer.

**Tests:**
- `tests/deploy-core-worker/src/mcp-lifecycle.test.ts`, on real Postgres with the `/api/v1` fixture:
  - McpDeployQueueTest: queues behind an in-progress deployment; skips a commit already in progress.
  - McpDeployPullRequestIdRangeTest: `3000000000` and `-1`.
  - The `is_mcp` row, and its Workflow started after the commit.
  - The engine's refusals.
  - `cancel_deployment`: cancels, logs, refuses a second cancel, and answers not found.
- `tests/api-edge/src/mcp.test.ts`:
  - McpOperationsToolsTest's deploy-by-tag cases: the REST route, a foreign tag, `confirm` / exactly one / `pull_request_id`, read-only and member tokens.
  - Deploy by uuid through deploy-core.
  - The audit lines, and only the tools' own.
  - `cancel_deployment`, `rollback_application`, and the listing.
- The goldens now compare `deploy`, `cancel_deployment` and `rollback_application` for every token shape.

### mc3-lifecycle, part 2 (control): MC3 complete
`control` is ported, and its inventory row is `ported`. Every row of `inventory/mcp-tools.json` (83 tools) is now `ported`.

**At the edge** (`controlTool()`), `Control::handle()`'s checks, in order:
- the deploy ability;
- `resource`;
- `action`;
- `uuid`;
- `confirm=true` for a stop.

A service's application or database (`service_application`, `service_database`) needs `service_uuid`. It runs the REST route `POST services/{service_uuid}/{applications|databases}/{uuid}/{action}` through the bridge, as Coolify's `controlServiceChild()` does, so the REST API's scoping and policies apply. It writes `mcp.control` with `service_uuid`.

**In deploy-core** (`control` in `mcp/tools/lifecycle.ts`), an application, a database or a service:
- **Application:**
  - **stop:** `StopApplication::dispatch($application, false, true)`, DP-134's application stop job.
  - **start and restart:** `queue_application_deployment()` with `is_mcp`. A restart is `restart_only`. The deployment is started after the commit.
  - **Queue outcomes:** a skipped deploy (a commit already in progress) and a full queue are data, as in Coolify.
- **Database:**
  - **stop:** `StopDatabase::dispatch()`.
  - **start:** a running database answers "Database is already running." Otherwise `StartDatabase::reserveOperation()` (DP-196's reservation), so another start, restart or import answers its "in progress" error, then a start or restart job.
  - **If a job cannot be queued,** its reservation is given back.
- **Service:**
  - **start:** a running service answers "Service is already running."
  - **stop, restart and start:** the matching jobs. Restart is `RestartService::dispatch($service, false)`.
- **When a job is dispatched:** each is handed to the deployment Workflow after the commit (`afterCommit()`), as `/api/v1` hands its jobs.
- **Audit:** `mcp.control` is written before `mcp.tool.called`.

**Where Freeploy differs:**
- `StartDatabase::prerequisiteError()` is told by the start job when it runs, not before it is queued. This is as `/api/v1`'s start already does.
- Without the SSH executor and the deployment Workflow, each action answers `/api/v1`'s 501 message as the tool's error.

**Tests:**
- `tests/deploy-core-worker/src/mcp-lifecycle.test.ts`, on real Postgres:
  - an application's start (`is_mcp`), restart (`restart_only`, and skipped while the same commit is in progress) and stop job;
  - McpDeployQueueTest's "control start queues behind a deployment in progress";
  - a database's start, restart refused under the reservation, and stop;
  - already running databases and services;
  - a service's three jobs, and another org's service not found;
  - the engine's refusals.
- `tests/api-edge/src/mcp.test.ts`:
  - McpOperationsToolsTest's service-part cases: start, restart and stop through the REST routes; another team's part under its own or a foreign service; `confirm` and `service_uuid`; read-only and member tokens;
  - the argument checks;
  - `mcp.control`;
  - McpEndpointTest's "tools/list shows write tools only to tokens with the ability", the last todo.
- `mcp-goldens.test.ts`: the served tools are now exactly the 83 tools Coolify lists to a root token with a GitHub App.

## MC4 — as built

### mc4-console (the console's MCP settings)

**Settings → Advanced** (`apps/deploy-web/src/pages/PlatformSettings.tsx`). The "Access and API" section gains
Coolify's "API and MCP" subsection (`advanced.blade.php`):
- the `is_mcp_server_enabled` listbox, "MCP server", with Coolify's helper and Enabled/Disabled options, saved by
  `instantSave()` with the page's other switches;
- while it is enabled, the info callout "MCP endpoint": the endpoint (`url('/mcp')`, which is the edge's host,
  `edgeBase()` + `/mcp`), its copy button "Copy MCP endpoint", and the link to Keys & Tokens → API Tokens.

deploy-core's `PATCH /v1/platform/settings` (`handlers/platform.ts`) takes `is_mcp_server_enabled` in the `advanced`
section, Advanced's `boolean` rule, and the settings read answers it. It is row 0's column, the same switch DP-107's
`/api/v1/mcp/{enable,disable}` sets and `mcp.enabled` reads (`packages/db/src/deploy/platform-settings.ts`).

**API tokens** (`apps/deploy-web/src/pages/ApiTokens.tsx`). Coolify's `<x-api-disabled-callout>`, "API access is turned
off", with the page's message "REST API requests are rejected. Tokens still authenticate the MCP endpoint when the MCP
server is enabled.", shown when the REST API is off. api-edge answers the token list with `apiEnabled`, its
`API_ENABLED` (`org-facade.ts`), since Freeploy's API switch is the edge's configuration, not a column.

**The team page** already had the switch and Coolify's helper (DP-214, `Team.tsx`).

### Departures

- **"API access" and "Allowed IPs"** are not on the page: they are api-edge's `API_ENABLED` and `API_ALLOWED_IPS`, the
  deployment's configuration (the same as DP12's other edge settings). So is the "API access is open to every source"
  warning, which reads them.
- **The API-disabled callout always says "Ask an instance admin to enable API access."** Coolify shows an instance
  admin an "Enable API access" button to Settings → Advanced instead. In Freeploy no customer is an instance admin, and
  the switch is not on that page.
- **The global search entry.** Coolify's "Advanced Settings" navigation entry names "MCP server" in its description
  and search text. Freeploy's global search has none of Coolify's instance-settings navigation entries (the settings
  pages are searched by their own page search, `SettingsLayout`), so there is no entry to change.

**Tests:**
- `tests/deploy-core-worker/src/platform.test.ts`: the read answers the switch; `instantSave()` saves it.
- `tests/db/src/platform-admin.test.ts`: row 0's default (off) and the operator's write.
- `tests/api-edge/src/api-key-routes.test.ts`: the token list's `apiEnabled` follows `API_ENABLED`.

### mc4-docs-certification (docs and the parity row)

- `apps/api-edge/docs`: the overview names `POST /mcp`; the architecture describes its middleware order and the three
  ways a tool runs (REST action, native, `coolify_help`); the runbook gains the unauthenticated check (401 = on,
  404 = the instance switch is off) and the MCP failures (404, the team's 403, −32003, a tool's missing-executor error).
- `ai/context/operations.md`: "Using the MCP endpoint": the endpoints, the two switches, token abilities, a client
  example, the audit lines, and the tools' limits.
- `tools/parity/report.ts`: HARNESS.md gains "MCP server (/mcp)": the inventory's tools by kind and status, with the
  goldens test that checks the list methods.

**Not done here: certification.** The doneWhen's prod smoke (a token connects, deploys a fixture and finds its
`mcp.tool.called` line under the audit log's MCP source) needs prod access and a fixture server, which this session
does not have. Until it runs, the inventory stays `ported`: a row moves to `verified` only on that evidence.

