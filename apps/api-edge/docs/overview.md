# api-edge

Cloudflare Worker for the API edge Runtime

Part of the freeploy runtime: a Cloudflare Worker deployed per
environment (`stage`, `prod`; `dev` is verify-only). Public entry point: `https://freeploy-api-edge-{stage,prod}.nexo-7be.workers.dev`

It also serves Coolify's MCP server at `POST /mcp` (freeploy-mcp-server): 83 tools, 2 prompts and 2 resources, for
API tokens, when the instance's and the token's team's MCP switches are on (`ai/context/operations.md`, "Using the MCP
endpoint").

## Depends on

- **billing-worker** — Cloudflare Worker for the Billing API surface (private, service-binding only)
- **cloudflare-hyperdrive** — Provisions Cloudflare Hyperdrive resources for stage and prod Supabase Postgres databases
- **cloudflare-kv** — Provisions Cloudflare KV namespaces backing the api-edge idempotency replay store (stage and prod)
- **config-worker** — Cloudflare Worker for the Config read-only API surface
- **events-worker** — Cloudflare Worker for the Events and Audit runtime
- **identity-worker** — Cloudflare Worker for the Identity auth runtime
- **integrations-worker** — Cloudflare Worker for the integrations bounded context — provider connections (GitHub App first), inbound delivery inbox, repo links, and the installation-token broker
- **membership-worker** — Cloudflare Worker for the Membership org runtime
- **metering-worker** — Cloudflare Worker for the Metering API surface (usage recording, quota checks)
- **notifications-worker** — Cloudflare Worker for the Notifications bounded context
- **projects-worker** — Cloudflare Worker for the Projects runtime
- **webhooks-worker** — Cloudflare Worker for webhook endpoint, subscription, and delivery-attempt management

## Depended on by

- **web-console-next** — Next.js 15 + opennextjs/cloudflare delivery of the Freeploy web console (per-environment, Workers + Static Assets)
