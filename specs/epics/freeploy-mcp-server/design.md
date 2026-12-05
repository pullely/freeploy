# freeploy-mcp-server — design

Coolify at `91b7e3e` serves an MCP server from `routes/ai.php`:

```php
Mcp::web('/mcp', CoolifyServer::class)
    ->middleware(['mcp.enabled', 'api.ip.allowed', 'auth:sanctum', 'api.token.team', 'mcp.team.enabled']);
```

`CoolifyServer` (laravel/mcp `v1.2.0`) registers 83 tools, 2 prompts and 2
resources (`app/Mcp/**`, about 8,500 lines of PHP, tested by 14 Pest files
with 285 cases). This document says where each piece goes in Freeploy. The
generated inventory, [`inventory/mcp-tools.json`](inventory/mcp-tools.json),
lists every tool with its kind, abilities, actions, REST paths and milestone.

Sources cited below are Coolify's, at `91b7e3e`, unless they name a Freeploy path.

## 1. The endpoint

### 1.1 Where it lives

`POST https://<edge>/mcp` on **api-edge**, beside `/api/*`. Coolify serves
`/mcp` from the same host and the same token store as `/api/v1`. In Freeploy
that host is api-edge: it already resolves Coolify tokens through
identity-worker, holds Coolify's rate limiters, the IP allow-list and the
route table of all 330 `/api/v1` operations, and binds every worker a tool
needs. A separate `mcp-worker` (the orun-cloud design) was considered and
rejected: it would need a binding back to api-edge for the REST bridge, and
it would add a public host that Coolify does not have.

`apps/api-edge/src/index.ts` sends `/mcp` (exactly; no trailing segments) to
a new module `apps/api-edge/src/mcp/`:

| File | Port of |
|---|---|
| `mcp/index.ts` | `routes/ai.php`, laravel/mcp's `Registrar::web()` (GET and DELETE answer 405 with `Allow: POST`) |
| `mcp/middleware.ts` | `EnsureMcpEnabled`, `ApiIpAllowed`, Sanctum, `EnsureTokenBelongsToCurrentTeamMember`, `EnsureTeamMcpEnabled`, laravel/mcp's `ValidateOrigin`, `ReorderJsonAccept`, `ValidateMcpHeaders`, `AddWwwAuthenticateHeader` |
| `mcp/protocol.ts` | laravel/mcp's `Server`, `Methods/*`, `JsonRpcRequest`, `ProtocolVersion`, `ErrorCode`, `Transport/HttpTransport` |
| `mcp/server.ts` | `App\Mcp\Servers\CoolifyServer` (name `Coolify`, version `0.3.0`, the instructions, `TOOLS`, `TEAM_LEVEL_TOOLS`, pagination 100) |
| `mcp/rest-bridge.ts` | `App\Mcp\Concerns\CallsRestApi` |
| `mcp/tools/*.ts` | `App\Mcp\Tools\*` whose kind is `rest_action` or `rest_bridge` |

Tool definitions shared by api-edge and deploy-core-worker (names,
descriptions, input schemas, annotations, `_actions` builders, redaction
lists) live in `packages/contracts/src/coolify-mcp/`, so both workers describe
a tool identically and one golden test pins them.

### 1.2 Middleware, in Coolify's order

1. **`mcp.enabled`**: the instance switch (row 0's `is_mcp_server_enabled`, DP-107).
   Off → 404 with Coolify's 404 body. api-edge reads it from deploy-core-worker's
   platform settings with the cache DP-259..DP-263 use for other switches.
   Coolify's default for the instance row is **off**; the team default is on.
2. **`api.ip.allowed`**: `API_ALLOWED_IPS` against `CF-Connecting-IP`
   (`apps/api-edge/src/api-v1/ip-allowlist.ts`, reused).
3. **`auth:sanctum`**: the bearer resolved by identity-worker's
   `/v1/internal/api-tokens/resolve` (reused). None or invalid → 401
   `{"message":"Unauthenticated."}` with laravel/mcp's `WWW-Authenticate` header.
4. **`api.token.team`**: `invalid_token` and `exceeds_access` → Coolify's
   bodies (`COOLIFY_API.invalidTokenTeam()`, `exceedsAccess()`).
5. **`mcp.team.enabled`**: the token's team's `is_mcp_server_enabled`
   (`packages/db/src/membership/team.ts`). Off → 403
   `{"message":"MCP server is disabled for this team."}`. identity-worker's
   `resolveApiToken()` already asks membership-worker for the user's role in
   the token's team (`roleResolver`); MC1 adds the team's
   `is_mcp_server_enabled` to that answer, and the resolve answer gains
   `mcpEnabled`, so the check costs no extra round trip.

`ApiAllowed` (`API_ENABLED`) is deliberately **not** in the chain: Coolify's
McpEndpointTest "works when the REST API is disabled". The REST bridge's
sub-requests skip it for the same reason (the `mcp_rest_bridge` attribute,
section 3).

`/mcp` itself has no `throttle:api`. Every REST sub-request does, through
`/api/v1`'s own limiter, as in Coolify. ThrottleFailedApiRequests (global)
covers `/mcp` as it covers every route.

### 1.3 Protocol (laravel/mcp v1.2.0)

- **Stateless Streamable HTTP**: no `Mcp-Session-Id`, no SSE stream from the
  server (`GET` → 405). A JSON-RPC notification (no `id`) → 202 with an empty body.
- **Versions**: `2026-07-28`, `2025-11-25`, `2025-06-18`, `2025-03-26`,
  `2024-11-05`. `initialize` answers the requested version if supported,
  else the latest. After the handshake, `MCP-Protocol-Version` is checked
  against the supported list (−32022 `Unsupported protocol version`, 400).
  On `2026-07-28` requests, `ValidateMcpHeaders` requires `Mcp-Method` and
  `Mcp-Name` headers that match the body (−32020 header mismatch, 400).
- **Methods**: `initialize`, `ping`, `tools/list`, `tools/call`,
  `resources/list`, `resources/templates/list`, `resources/read`,
  `prompts/list`, `prompts/get`, `notifications/*`.
- **Status codes**: an error reply maps −32601 → 404, −32603 → 500, other
  errors → 400; a result → 200 (`HttpTransport::statusCode()`).
- **Pagination**: `maxPaginationLength = defaultPaginationLength = 100`, so
  `tools/list` returns every visible tool in one page.
- **`ValidateOrigin`**: a browser `Origin` that is not the edge's own is refused.

The port is checked by replaying McpEndpointTest's JSON-RPC exchanges
(headers and bodies) against api-edge in Jest, and by laravel/mcp's own
client against stage in the parity job (section 6).

## 2. Tools

### 2.1 Which tools a token sees

`CoolifyServer::toolsForCurrentActor()`: every tool, minus `TEAM_LEVEL_TOOLS`
(28: servers, destinations, tags, GitHub apps, team members, audit, keys,
registries, cloud providers, notifications …) when the token or its user is
limited to some projects, environments or resources
(`AccessResolver::coversWholeTeam`, ported by DP-264 for REST). Then each
tool's `shouldRegister()`: a plain tool needs its ability (`root` passes);
a `RestActionTool` registers when **any** of its actions' abilities is held,
and its `action` enum lists only those actions. A hidden tool called by name
is not registered for the call, so it answers JSON-RPC −32602
"Tool [<name>] not found." (McpEndpointTest "hidden tools cannot be called").

### 2.2 Three kinds of tool, three homes

| Kind (inventory `kind`) | Count | Where it runs | Why |
|---|---|---|---|
| `rest_action`: a `RestActionTool`, an `action` enum over fixed `/api/v1` routes | 36 tools, 147 actions | api-edge, through the REST bridge | Coolify runs the REST route in-process; so does Freeploy, with api-edge's own `handleRoute` |
| `rest_bridge`: a plain tool that calls `callRestApi()` | 1 (`deploy`) | api-edge (validation), then the REST bridge | as above |
| `native`: Coolify reads (or, for `control` and `cancel_deployment`, changes) models directly | 46 | deploy-core-worker, `POST /v1/internal/mcp/{orgId}/tools/{tool}` | the data is the `deploy` schema; deploy-core-worker owns it and already holds the org-scoped queries `/api/v1` uses |

A native tool call leaves api-edge as one service-binding request carrying
the actor headers `/api/v1` already sends (`API_V1_HEADERS`: org, user,
abilities, can-read-sensitive, token number) plus `x-mcp-tool`. deploy-core
-worker answers the tool's `Response` as JSON (`{content, isError}`), which
api-edge returns unchanged. Native tools that need another worker's data use
deploy-core-worker's existing bindings: `get_current_team` and
`list_team_members` (membership-worker), `list_github_*` (integrations
-worker). `list_audit_events` is a `rest_action` and reaches events-worker
through the REST bridge.

### 2.3 Responses

`BuildsResponse::respond()`: `{ data, _actions?, _pagination? }` as one text
content item. `_actions` are next-step suggestions filtered to tools the
token can see (`onlyVisibleTools`); `_pagination` has `page`, `per_page`
(default 50, max 100), `total`, `total_pages` and `next`. Errors are
`Response::error($message)` (`isError: true`). These builders live in
`packages/contracts/src/coolify-mcp/respond.ts` and are pinned by
BuildsResponseActionsTest's 9 cases.

### 2.4 Redaction

Two lists, ported verbatim:

- **`BuildsResponse::$sensitiveKeys`** (about 110 keys: raw ids and `*_id`
  columns, morph types, database passwords, env `value`s, build and start
  commands, webhook secrets, private and public keys, Compose and Dockerfile
  bodies, logs) are removed at any depth from every `get_*`/`list_*`
  answer. The `uuid` stays the public identifier.
- **`CallsRestApi::$neverReturnKeyPattern`**
  (`/(private_key|secret|api_key|license_key|user_key|webhook_url|password|^(internal|external)_db_url$|(^|_)token$)/i`)
  is removed from every REST bridge answer whatever the abilities; then
  `scrubSensitive($body, ['id'])` when the sub-request had no
  `can_read_sensitive`.

Log text (`get_logs`, `get_deployment(include_log_summary)`,
`get_application_preview logs`) goes through the port of
`SensitiveDataRedactor::redactText()` with the resource's known and locked
env values (`EnvironmentVariable::logRedactionSecretsFor()`). The redactor
itself is already ported (`redactText()` in
`apps/deploy-core-worker/src/helpers/remote-process.ts`, used by deployment and
runtime logs); MC2 exports it for the native tools. McpLogRedactionTest's 5
cases pin it.

### 2.5 Confirmations

Destructive actions take `confirm: true` (`ensureConfirmed`): `control stop`,
deploying by tag, every `confirm` action in the inventory. Without it the
tool answers "<tool> <action> requires confirm=true." and does nothing.

## 3. The REST bridge

`CallsRestApi::callRestApi($method, $path, $pathParams, $body)` becomes
`restBridge(env, request, method, path, params, body)` in api-edge:

1. Each `{placeholder}` gets its argument, refused unless it matches
   `^[A-Za-z0-9][A-Za-z0-9_.:\-]{0,254}$` without `..`, then `rawurlencode`d.
2. Refused prefixes: `api/v1/enable`, `api/v1/disable`, `api/v1/mcp/`,
   `api/v1/feedback`, `api/v1/sentinel/`, `api/v1/settings/`, `api/v1/teams`
   ("This API route is not available through MCP.").
3. The body as JSON, at most 1 MiB ("Request data is too large."); GET and
   DELETE put it in the query string (`http_build_query`), as Laravel reads them.
4. A new `Request` to `https://<edge>/api/v1/<path>` carrying the caller's
   `Authorization`, `CF-Connecting-IP` and `x-request-id`, with
   `Accept: application/json` and an internal marker header
   `x-mcp-rest-bridge: 1`, handed **in-process** to `handleApiV1()`. api-edge strips that
   header from every request that arrives from outside, so a client cannot
   set it (Coolify's request attribute). The marker skips `ApiAllowed`
   (the REST switch) and nothing else: token, team, abilities, sensitive data,
   the per-route checks and `throttle:api` all run as for a REST call.
5. A 4xx/5xx answer becomes the tool error: `message`, then ` ` + the JSON of
   `errors` and of `conflict` when present (`RestActionTool::handle`).
6. The answer's JSON, minus the never-return keys, then scrubbed of
   `$sensitiveKeys` except `id` unless the token can read sensitive data.

The deployment that `deploy` queues is marked `is_mcp = true` (the column
exists: `packages/db/src/deploy/deployments.ts`). `/api/v1/deploy` reads the
marker header to set it, only when the marker came from the bridge.

## 4. Prompts and resources

| Name | Kind | Port of |
|---|---|---|
| `troubleshoot_application` (arg `uuid`) | prompt | `Prompts/TroubleshootApplication.php`: the three-phase text, verbatim |
| `explain_failed_deploy` (args `deployment_uuid` or `application_uuid`) | prompt | `Prompts/ExplainFailedDeploy.php` |
| `coolify-overview` (`coolify://overview`) | resource | `InfrastructureOverviewResource`: what `get_infrastructure_overview` returns |
| `coolify-application` (`coolify://application/{uuid}`) | resource template | `ApplicationResource`: the application summary |

The `coolify://` scheme and the `Coolify` server name are kept. They are protocol
identifiers, not brand marks shown to a person, and client configurations and
prompts written for Coolify name them. The instructions text says "Coolify"
where Coolify's does; changing it is a brand decision listed in
`risks-and-open-questions.md` (MC-B).

## 5. Audit

Every tool call writes `mcp.tool.called` (`ResolvesTeam::auditMcpTool`) with
`tool`, `outcome` (`success` | `error` | `denied`), `reason`, and the tool's
context (action, resource, status, path params), through events-worker with
source `mcp`. DP-107's audit log filter already offers `mcp`. Native tools
audit from deploy-core-worker, bridge tools from api-edge, both through the
existing `EVENTS_WORKER`-backed audit client. The REST sub-request writes
its own REST audit line as in Coolify.

## 6. Measuring "exact"

- **Goldens**: `tools/list` for six token shapes (read, read+deploy, write,
  read:sensitive, root, a project-limited token) captured from the reference
  Coolify by the DP1 harness, compared byte for byte with Freeploy's (names,
  descriptions, `inputSchema`, annotations, order).
- **Pest → Jest**: each `tests/Feature/Mcp/*` case is ported in the task
  that ports its tool, in `tests/api-edge` (protocol, bridge, rest_action
  tools) or `tests/deploy-core-worker` (native tools), on the fixtures those
  suites already have.
- **Parity job**: `tools/parity` gains `mcp`, which runs the same JSON-RPC
  script against the reference and stage with tokens of each shape and diffs
  the answers after the documented normalisation (uuids, timestamps).
- The inventory's `status` moves `planned → in_progress → ported → verified`
  in the PRs that touch each row.

## 7. Coolify's documentation is the specification of behaviour

Coolify documents the server at <https://coolify.io/docs/mcp/how-mcp-works>,
<https://coolify.io/docs/mcp/security> and
`https://coolify.io/docs/mcp/capabilities/*` (overview, teams, servers,
projects, applications, databases, services, deployments, logs, environment
and storage, integrations, image scanning, automation, prompts and resources,
pagination). Where the docs and the code at `91b7e3e` agree, both are the
contract; where they differ, the code at `91b7e3e` wins and the difference is
noted in `IMPLEMENTATION-STATUS.md`. Facts the port is checked against:

- Connection: enable **Settings > Advanced > API and MCP > MCP server**, keep
  MCP on for the token's team, create a team API token, configure the client
  with the endpoint and `Authorization: Bearer <id>|<token>`.
- A disabled instance returns `404`, a disabled team `403`. **Allowed IPs**
  applies to `/mcp`. The **MCP server** switch is independent of REST **API
  access**. A team requiring two-factor authentication does not block MCP
  tokens.
- Abilities: `read` (`list_*`, `get_*`, read actions of `manage_*`),
  `read:sensitive` (logs, env values, command bodies, audit actor emails and
  IPs, `get_deployment include_log_summary`), `deploy` (`deploy`, `control`,
  `cancel_deployment`, `rollback_application`, actions that run workloads),
  `write` (`create_*`/`manage_*` that create or change), `delete` (deletes and
  detaches; `write` does not include `delete`). Some actions need two (a
  registry login needs `write` and `deploy`).
- Hidden tools: the deployment and lifecycle tools, `get_logs`, and every
  `create_*`/`manage_*` action the token cannot use are hidden; most read
  tools are listed to a token without `read` and answer `Missing required
  permissions: read`. A token limited to some projects, environments or
  resources gets no team-level tool.
- Pagination: `page` (default 1), `per_page` (default 50, max 100),
  `_pagination.next {tool, args}` repeating the first call's filters;
  `list_unhealthy_resources` defaults to 20; `search_resources` takes `limit`
  (default 25, max 50); ten list tools return everything without pages.
- `get_logs`: a running container on a reachable server, 100 lines by default,
  up to 500, a structured failure reason with suggested next tools.
  `get_deployment` log summaries: `log_lines` default 40, max 100.
- Scheduled tasks: `use_shell` defaults to `true` (`sh -c`).
- `deploy`: `uuid` or `tag` (a tag needs `confirm=true`), `force`,
  `pull_request_id` 0..2147483647, `cancel_previous` `none|queued|building`;
  "A deployment that started to replace containers always finishes. Manual,
  restart, and rollback deployments are never cancelled."

Freeploy's console links to Coolify's own documentation wherever Coolify's
does (as it already does for tunnels, S3 and registries), so the MCP pages are
linked, not rewritten.

## 8. Out of scope

- **OAuth 2.1 / dynamic client registration** (claude.ai's remote
  connectors need it). Coolify at `91b7e3e` has none: laravel/mcp's
  `Registrar::oauthRoutes()` is not called. Tokens are bearer only. A later
  epic can add it on identity-worker.
- **Local stdio transport** (`php artisan mcp:start`): not registered by Coolify.
- **Coolify's own `.mcp.json`/Boost tooling** for developing Coolify itself.
- **New tools** beyond Coolify's 83 (for example AWS, see
  [freeploy-aws-integration](../freeploy-aws-integration/README.md)): they
  follow parity, not precede it.
