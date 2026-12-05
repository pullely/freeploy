# freeploy-mcp-server — risks and open questions

Each entry is a letter, a title, and a state: **RISK** (open, with a
mitigation), **RESOLVED** (decided; say what and why), **ACCEPTED** (a cost we
carry knowingly), **OPEN** (needs a decision; say whose).

## MC-A — An agent with a token is a new kind of caller (RISK, mitigated as Coolify mitigates it)

An MCP client acts on a model's decisions, not a person's clicks: it can loop,
misread a tool, or be steered by text it read (a repository README, a log
line). Coolify's answer, documented at <https://coolify.io/docs/mcp/security>
and ported unchanged: tools hide what the token cannot do; "A token can never
do more than its owner can do in the token's team"; every write runs the REST
route with its validation and policies; `write` does not include `delete`;
destructive actions need `confirm=true` and "A confirmation flag does not grant
missing token permissions"; "MCP responses never return private keys, S3
secrets, tokens, passwords, or webhook URLs"; env values only through
`get_env_values` (`read:sensitive`, team admin or owner, never shown-once
values); log redaction is best effort; every call is audited with source
`mcp`. The docs tell the person to treat the token as a password, never to use
a `root` token for normal MCP access, and to use a read-only token to inspect.
Freeploy ports these rules and their tests first and the security page into
its docs (MC4).

## MC-B — The name "Coolify" inside the protocol (RESOLVED: A, owner 2026-12-05)

The server name (`Coolify`), its instructions, the tool descriptions, the
`coolify_help` tool and the `coolify://` resource URIs keep Coolify's strings
byte for byte. Freeploy is an exact port; agent prompts and client
configurations written for Coolify work unchanged.

## MC-C — In-process sub-requests through api-edge (RISK)

The REST bridge calls `handleApiV1()` inside the same isolate. A tool that
fans out (for example `cloud_provider catalog` then `provision_server`) holds
the `/mcp` request open for the sum of its sub-requests. Cloudflare's
subrequest limit (1,000 on paid plans) and CPU limits apply to the whole MCP
request. Mitigation: no Coolify tool makes more than a handful of REST calls;
measured on stage in MC3. Nothing is added to the bridge that Coolify does not
have.

## MC-D — Native tools split across two workers (ACCEPTED)

Read tools run in deploy-core-worker, bridge tools in api-edge. One tool's
definition must not drift between them. Mitigation: definitions (name,
description, schema, annotations) live once in `packages/contracts`;
api-edge's registry is the only `tools/list`; deploy-core-worker only executes
the 46 native handlers by name; the `tools/list` goldens catch drift.

## MC-E — Coolify's DB-first reads against Freeploy's schema (RISK)

Native tools query Eloquent models (eager loads, accessors, `status` strings,
`McpStatusFilters`). Freeploy's `deploy` schema has Coolify's table and column
names (DP-I), and `/api/v1`'s handlers already reproduce most model shapes, so
most native tools are a projection of an existing query. Where an accessor has
no port yet, the task ports it and says so. Measured by the read-tool goldens
against the reference.

## MC-F — Claude.ai remote connectors need OAuth (ACCEPTED for this epic)

Claude.ai's custom connectors (and some other hosted clients) require OAuth
2.1 with dynamic client registration; Coolify at `91b7e3e` offers bearer tokens
only. This epic keeps parity: Claude Code, Cursor, VS Code, Windsurf, Claude
Desktop with a header-capable bridge and CI all work with a bearer header.
OAuth is a follow-up epic on identity-worker (orun-cloud's
`identity-worker/src/oauth2` is a starting point), outside parity.

## MC-G — Protocol churn (SETTLED)

laravel/mcp `v1.2.0` already speaks `2026-07-28`. Freeploy pins the same
version list; a Coolify upgrade that moves laravel/mcp is ported with the next
upstream bump (DP-L's cadence), not tracked live.

## MC-H — Coolify's MCP design decisions are inherited (ACCEPTED)

Coolify's `SECURITY.md` lists these as intended behaviour, and its docs state
them; Freeploy keeps them as they are:

- **MCP and REST API access are separate switches.** `API_ENABLED` (REST
  **API access**) does not control `/mcp`; MCP can read and change resources
  while the REST API is disabled. To remove MCP access, disable **MCP server**
  (instance or team) or revoke the token. **Allowed IPs**, token abilities and
  the token's team still apply.
- **A team that requires two-factor authentication does not block MCP tokens.**
- **The team switch defaults to on** (`Team::create` sets
  `is_mcp_server_enabled => true`); the instance switch defaults to off
  ("Coolify Cloud has it enabled").
- **`/mcp` itself has no `throttle:api`**; REST sub-requests are throttled as
  REST calls are.

## MC-I — Additions beyond Coolify (RESOLVED: none, owner 2026-12-05)

A per-token rate limit on `/mcp`, a default-off team switch, an operator
switch for actions that run commands, first-use notifications and
prompt-injection guidance were considered. Freeploy is an exact port of
Coolify, so none is added: behaviour, defaults and copy are Coolify's. Tests
are not behaviour: every native tool still gets a cross-org isolation case in
`tests/deploy-core-worker`, as every `deploy` table already has (DP2), because
Freeploy's tools read a multi-tenant database that Coolify's do not.
