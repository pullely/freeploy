# Freeploy

![Freeploy: Coolify, rewritten for the edge. No server just for the panel.](docs/images/freeploy-banner.png)

**Freeploy** is an edge-native rewrite of Coolify in TypeScript. The control
panel runs on Cloudflare Workers, and your apps deploy to your own servers.

[Try it at app.freeploy.io](https://app.freeploy.io/register) ·
[freeploy.io](https://freeploy.io) ·
[Follow on OpenProduct](https://openproduct.live/freeploy) ·
Converted with [Orunbase Software Factory](https://orunbase.com/)

There are two ways to run it:

- **Managed by us, for hobby use:** [app.freeploy.io](https://app.freeploy.io/register),
  at no charge for up to 2 teams, with up to 20 servers in each team. You bring
  and pay for the servers.
- **On your own Cloudflare:** [deploy it to your own Cloudflare and Supabase
  accounts](#host-it-on-your-own-cloudflare-and-supabase), set your own limits
  and pay those providers directly.

Add a server by IP and SSH key, then deploy applications (Nixpacks, static,
Dockerfile, Docker image, Docker Compose), databases (PostgreSQL, MySQL,
MariaDB, MongoDB, Redis, KeyDB, Dragonfly, ClickHouse) and hundreds of
one-click services to it, with preview deployments, backups to S3, scheduled
tasks, notifications, a web terminal and a REST API. Many independent teams
share one hosted control plane; each team's servers, keys and resources
belong to that team alone.

Freeploy is a multi-tenant port of [Coolify](https://github.com/coollabsio/coolify)
(Apache-2.0), not affiliated with coollabs.io. It reproduces its
features and screens at a pinned commit on a different architecture:
Cloudflare Workers, Workflows, Queues and Durable Objects for the control
plane, Supabase Postgres through Hyperdrive for data, and a small SSH executor
that reaches your servers exactly the way the original does. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for attribution and
[the epic](specs/epics/freeploy-coolify-parity/README.md) for the design and
the parity plan.

Status: **live and early.** The hosted console is at
[app.freeploy.io](https://app.freeploy.io/register). Progress, milestone by
milestone, is in
[IMPLEMENTATION-STATUS.md](specs/epics/freeploy-coolify-parity/IMPLEMENTATION-STATUS.md)
and the [parity report](specs/epics/freeploy-coolify-parity/parity/README.md).

## Why it exists

Coolify is a great self-hosted deploy panel, but you run a whole server just to
host the panel itself. We found that this doesn't make sense any more: newer,
edge-native platforms can run a control panel at very low cost, because they
bill for the requests it handles and not for the hours it waits. So we rewrote
it for them. Freeploy keeps Coolify's screens and API and moves the panel to
Cloudflare Workers and Supabase. Your apps, databases and one-click services
still deploy to your own servers over SSH.

- **Managed for hobby use, within clear limits.** The hosted panel at
  [app.freeploy.io](https://app.freeploy.io/register) has no charge for up to 2
  teams and up to 20 servers in each team; you pay for your own servers. See
  [Managed version limits](#managed-version-limits).
- **Open source.** Apache-2.0. Fork it and [deploy it to your own Cloudflare
  and Supabase accounts](#host-it-on-your-own-cloudflare-and-supabase).
- **Multi-tenant.** Each team gets its own workspace: its servers, keys and
  resources belong to that team alone. Sign up with email, GitHub or Google.
- **Familiar.** The same screens and API as Coolify, checked screen by screen
  against a running Coolify by a parity harness.

| | Coolify, self-hosted | Freeploy |
|---|---|---|
| Language | PHP (Laravel) | TypeScript |
| Panel runs on | A server you keep running | Cloudflare Workers, Supabase Postgres |
| Minimum for the panel | 2 CPU cores, 2 GB RAM, 10 GB disk, always on | No server; Workers bill CPU time only and scale to zero |
| Teams per install | One | Many, each with its own workspace |
| Cold starts / reach | One region | No cold starts on Workers, 330+ cities |

## What it costs to run

![Control panel cost for 100 teams, per month](docs/images/cost-100-teams.png)

The panel alone, per month, before your app servers (which cost the same either
way). These are estimates from public pricing pages read on Dec 15, 2026.

| Teams | Freeploy, one shared deployment | Coolify Cloud, $5 a team | Coolify on Hetzner, one server per team |
|---:|---:|---:|---:|
| 100 | about $35 ($0.35 a team) | $500 | €599 |
| 1,000 | about $120 | $5,000 | €5,990 |
| 5,000 | about $440 | $25,000 | €29,950 |
| 10,000 | about $880 ($0.09 a team) | $50,000 | €59,900 |

Assumptions: Cloudflare Workers Paid ($5 base plus usage) and Supabase Pro
($25 base plus compute and usage), with compute sized up as teams grow. Egress
is the biggest unknown. For one team forking it alone, the saving is small:
the Workers and Supabase paid plans cost about $30 a month, against about €6
for the smallest Hetzner server that runs Coolify. Use the hosted panel, or
share one deployment across teams, to get the saving.

Sources:
[Coolify installation requirements](https://coolify.io/docs/get-started/installation),
[Coolify Cloud pricing](https://coolify.io/pricing),
[Cloudflare Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Supabase pricing](https://supabase.com/pricing),
[Hetzner Cloud](https://www.hetzner.com/cloud/cost-optimized),
[DigitalOcean droplets](https://www.digitalocean.com/pricing/droplets).

## How it was converted from Coolify

![How Freeploy is built](docs/images/how-it-works.png)

Freeploy was converted from [Coolify](https://github.com/coollabsio/coolify),
the open-source deploy panel by Andras Bacsai and coollabs, with
[Orunbase Software Factory](https://orunbase.com/). The full story is in
[How we rebuilt Coolify in TypeScript in 5 days](https://freeploy.io/blog/how-we-rebuilt-coolify-in-5-days/).
In short:

1. **Pin the original.** Coolify was pinned at commit `91b7e3e`, and an
   inventory was generated from its source: 295 web routes, 349 API routes,
   291 Livewire components, 84 jobs, 531 migration files, 390 service
   templates and about 9,300 UI strings.
2. **Build the checks before the code.** A reference Coolify runs in CI, and
   each Freeploy screen is screenshotted and diffed against it. API contract
   tests come from Coolify's `openapi.json`, and the shell commands Coolify
   runs on your servers are compared byte for byte with the TypeScript port.
3. **Start from a working baseline.** The repo began as a multi-tenant SaaS on
   Cloudflare Workers and Supabase, with sign-in, organizations, roles, audit,
   billing and a deploy pipeline already in place.
4. **One task, one pull request.** An epic of 14 milestones was split into
   tasks small enough for one pull request each. Agents ported the code,
   opened every pull request and fixed CI; people handled account limits,
   tokens, the domain and product calls, tracked in [WAITING.md](WAITING.md).
5. **Ship and verify.** Every merge deploys to stage, then prod. Every screen
   and API operation existed after 5 days and 129 merged pull requests; real
   deploys to servers followed once the SSH executor ran as a Cloudflare
   Container.

Progress on the port is in
[IMPLEMENTATION-STATUS.md](specs/epics/freeploy-coolify-parity/IMPLEMENTATION-STATUS.md),
and updates and launches are posted on
[openproduct.live/freeploy](https://openproduct.live/freeploy). Orunbase, the
platform it was built and deployed with, is at [orunbase.com](https://orunbase.com/).

## Managed version limits

The managed version at [app.freeploy.io](https://app.freeploy.io/register) is
for hobby use. It has no charge today for:

- **Up to 2 teams** per account. Each team is its own workspace.
- **Up to 20 servers in each team.** The 21st server is refused, whichever way
  it is added.

If these limits change in a way that affects you, we tell account holders
first, as the [terms](https://freeploy.io/terms/) say.

Both limits are set in this repository, so a self-hosted install can change
them:

| Limit | Where it is set | How to change it |
|---|---|---|
| Servers per team | `SERVER_LIMIT` in [`apps/deploy-core-worker/wrangler.template.jsonc`](apps/deploy-core-worker/wrangler.template.jsonc), one value per environment | Any whole number; `"0"` or `"unlimited"` turns the limit off. Unset means 20 |
| Teams per account | `limit.organizations` on the free plan in [`apps/billing-worker/src/plan-catalog.ts`](apps/billing-worker/src/plan-catalog.ts) | Any whole number |

## Host it on your own Cloudflare and Supabase

For anyone who wants the panel in their own accounts, with their own limits,
domain and data. Everything is Apache-2.0, so you can run it
for your company without asking.

What you need:

- A **Cloudflare** account on Workers Paid (about $5 a month, plus usage). The
  SSH executor runs as a Cloudflare Container, which needs the paid plan.
- A **Supabase** organization. The cost estimates above assume the Pro plan
  (from $25 a month); each environment gets its own project.
- A **GitHub** organization to hold your fork.
- An **Orunbase workspace** at [orunbase.com](https://orunbase.com/), with your
  Cloudflare and Supabase accounts connected. Orun runs the deploys and hands
  each run short-lived Cloudflare and Supabase credentials, so no provider key
  is stored in your repository or in GitHub.

Steps:

1. **Fork** `pullely/freeploy` into your GitHub organization.
2. **Point it at your workspace.** Set `execution.state.workspace` in
   [`intent.yaml`](intent.yaml) to your Orunbase workspace, and update
   `.rebrand/values.json` with your repository, product name, GitHub
   organization and workspace.
3. **Choose a region.** `placement.region` in
   [`apps/deploy-core-worker/wrangler.template.jsonc`](apps/deploy-core-worker/wrangler.template.jsonc)
   should match the region of your Supabase projects.
4. **Set your limits.** Change `SERVER_LIMIT` and `limit.organizations` as in
   [Managed version limits](#managed-version-limits), or turn the server limit off.
5. **Merge to `main`.** CI plans every component, then deploys `stage`, and
   `prod` once `stage` has converged. Check each environment's `/health`, as
   [the operating contract](ai/context/operations.md#verifying-the-system-do-this-not-vibes)
   shows.
6. **Add your domain and sign-in.** Follow
   [Setting the domain later](ai/context/operations.md#setting-the-domain-later)
   for your own domain and mail, and seed OAuth keys and other runtime secrets
   with `orun secrets set`.

The [operating contract](ai/context/operations.md) has the full detail on
deploys, secrets and verification. For help with a self-hosted install, open
an issue or reach the team through
[openproduct.live/freeploy](https://openproduct.live/freeploy).

## Platform

`pullely/freeploy` runs on the Freeploy baseline: a multi-tenant SaaS on
Cloudflare Workers and Supabase Postgres, run as an [Orun](https://github.com/sourceplane/orun)
component-native desired-state repo. Identity, organizations, projects, RBAC,
audit, metering, billing, webhooks and notifications are separate
bounded-context Workers behind one public edge API.

## Licence and security

Apache License 2.0 — see [LICENSE](LICENSE). Report vulnerabilities privately
as described in [SECURITY.md](SECURITY.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).

## Live deployment

<!-- 08-docs:begin -->
This product is **live**. Verified URLs, identity, and the secrets
inventory are recorded in
[ai/context/deployment.md](ai/context/deployment.md) (regenerated by the
docs flow — command in the operating contract); how it deploys and how to
operate it: [ai/context/operations.md](ai/context/operations.md).
<!-- 08-docs:end -->

## Working on it

Start at [AGENTS.md](AGENTS.md). It is written for a coding agent and is the
shortest way in for a person too: what to read first, how a change lands, and
what not to touch.

## What is here

| Path | What it is |
|---|---|
| `apps/api-edge` | The one public HTTP entry point; reaches the workers over service bindings |
| `apps/*-worker` | Twelve bounded-context Workers — identity, membership, projects, policy, events, config, metering, billing, notifications, webhooks, integrations, admin. Never public |
| `apps/web-console-next` | The console: Next.js on Workers + Static Assets, configured against the edge |
| `packages/*` | Shared libraries: contracts, SDK, CLI, the database harness, the policy engine, the notifications client, the webhook verifier |
| `infra/terraform/*` | The data plane: Supabase projects, Hyperdrive, the edge's idempotency KV, and the custom-domain component (parked until a domain is set) |
| `infra/db-migrate` | Database migrations — planned on pull requests, applied on merge |
| `tests/*` | Per-component contract and verifier suites |
| `intent.yaml` | The environments, the pinned composition catalog, and the Orun workspace this repository deploys into |

`stage` and `prod` are provisioned and deployed; `dev` is verify-only.

## Getting started

Node.js 20 or later and pnpm 10.

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

## How it deploys

Merges to `main` converge through Orun: `.github/workflows/ci.yml` runs
`orun plan --changed`, then one `orun run` lane per planned component. A pull
request plans and verifies; a push to `main` deploys `stage`, then `prod` once
`stage` has converged on the same commit. No pnpm, Wrangler or Terraform
command runs directly in CI.

The pipeline holds one credential, GitHub's own `GITHUB_TOKEN`. Cloudflare and
Supabase credentials are brokered per run from the workspace's connections;
nothing provider-shaped is stored in the repository or in GitHub.

## Custom domain

The product answers on workers.dev from its first deploy. Setting a domain is
one pull request, later:
[Setting the domain later](ai/context/operations.md#setting-the-domain-later).
