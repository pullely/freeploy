# freeploy-mcp-server — risks and open questions

Each entry is a letter, a title, and a state: **RISK** (open, with a
mitigation), **RESOLVED** (decided; say what and why), **ACCEPTED** (a cost we
carry knowingly), **OPEN** (needs a decision; say whose).

## MC-A — An agent with a token is a new kind of caller (RISK, mitigated)

An MCP client acts on a model's decisions, not a person's clicks: it can loop,
misread a tool, or be steered by text it read (a repository README, a log
line). Mitigation, all Coolify's: tools hide what the token cannot do; every
write runs the REST route with its validation and policies; destructive
actions need `confirm=true`; secrets never cross the boundary (design §2.4);
every call is audited with source `mcp`; the instance switch is **off** by
default and each team can turn its own off. Freeploy adds nothing to loosen
these and ports their tests first.

## MC-B — The name "Coolify" inside the protocol (OPEN, owner's decision)

The server name (`Coolify`), its instructions ("Coolify MCP for the
authenticated team token"), tool descriptions, the `coolify_help` tool and the
`coolify://` resource URIs all say Coolify. DP-F replaced brand marks in the
UI. Options: **A** keep every string (exact parity; agent prompts and client
configs written for Coolify work unchanged; the strings are read by a model,
not shown as a brand); **B** rename the server and prose to Freeploy and keep
tool names and URIs; **C** rename everything. Recommendation **A** for MC1–MC3
with a single constant for the server name and instructions, so B is a
one-line change later. Recorded in `WAITING.md` until decided.

## MC-C — In-process sub-requests through api-edge (RISK)

The REST bridge calls `handleApiV1()` inside the same isolate. A tool that
fans out (for example `cloud_provider catalog` then `provision_server`) holds
the `/mcp` request open for the sum of its sub-requests. Cloudflare's
subrequest limit (1,000 on paid plans) and CPU limits apply to the whole MCP
request. Mitigation: no Coolify tool makes more than a handful of REST calls;
the bridge counts sub-requests and fails the tool past 50 with Coolify's
generic error; measured on stage in MC3.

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
