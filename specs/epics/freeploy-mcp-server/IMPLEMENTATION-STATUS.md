# freeploy-mcp-server (MC) — Implementation status

As-built ≠ intent. This file records what actually shipped, and every place
the code departed from `design.md`.

| Milestone | State | PR |
|---|---|---|
| MC0 — the spec | Merged; the Orunbase records are still to be created from `tasks/` (blocked on a token) | #239 |
| MC1 — endpoint and protocol | Merged | #254 |
| MC2 — read tools, prompts and resources | In progress: mc2-projects (this PR) | |
| MC3 — lifecycle and write tools | Planned | |
| MC4 — console, docs, certification | Planned | |

**Inventory.** `inventory/mcp-tools.json`, generated from Coolify's
`app/Mcp` at `91b7e3e`: 83 tools (46 native, 36 REST action, 1 REST bridge;
28 team-level), 147 actions, 2 prompts, 2 resources. All rows `planned`.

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
