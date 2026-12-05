# api-edge — architecture

A `cloudflare-worker-turbo` component: TypeScript Worker built by the turbo pipeline
from `apps/api-edge`, deployed per environment by its CI lane.

## Bindings and wiring

- **Service bindings** → `billing-worker`, `config-worker`, `events-worker`, `identity-worker`, `integrations-worker`, `membership-worker`, `metering-worker`, `notifications-worker`, `projects-worker`, `webhooks-worker` —
  in-process RPC to sibling Workers; no public hops between contexts.
- **Wired configuration** (resolved at deploy time from job-output
  secrets published by the infrastructure terraform; names only):
  `WIRING_CLOUDFLARE_HYPERDRIVE_PROD`, `WIRING_CLOUDFLARE_HYPERDRIVE_STAGE`, `WIRING_CLOUDFLARE_KV_PROD`, `WIRING_CLOUDFLARE_KV_STAGE`.
- **Idempotency KV** and **Hyperdrive** (pooled Postgres) bindings come
  from the `WIRING_*` documents above — the edge is the only Worker that
  talks to the data plane directly for request idempotency and DB access
  brokering.

## Request path

Every public request enters here, is authenticated, and is routed to the
owning bounded-context Worker over its service binding. Responses never
bypass the edge.

### `/mcp`

`POST /mcp` (`src/mcp/index.ts`) runs Coolify's route middleware in Coolify's order:
1. origin and MCP header checks;
2. the instance switch, read live from deploy-core-worker's `/v1/internal/mcp/enabled`;
3. the IP allowlist;
4. the bearer token, resolved by identity-worker;
5. the token's team membership;
6. the team switch.

Then it answers JSON-RPC from `src/mcp/registry.ts`. A tool runs in one of three ways:
- **REST action tools** run the matching `/api/v1` route in-process (`rest-bridge.ts`), with that route's own checks.
- **Native tools** run in deploy-core-worker at `/v1/internal/mcp/{org}/tools/{tool}`, in one transaction as the
  token's team.
- **`coolify_help`** is answered at the edge.

Every call writes `mcp.tool.called` to events-worker's audit log. There is no session and no server-sent stream:
`GET` and `DELETE` answer 405.
