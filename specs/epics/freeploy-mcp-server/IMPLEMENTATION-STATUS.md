# freeploy-mcp-server (MC) — Implementation status

As-built ≠ intent. This file records what actually shipped, and every place
the code departed from `design.md`.

| Milestone | State | PR |
|---|---|---|
| MC0 — the spec | In progress: the doc set and the tool inventory; the Orunbase records are created from `tasks/` | |
| MC1 — endpoint and protocol | Planned | |
| MC2 — read tools, prompts and resources | Planned | |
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
