# integrations-worker — runbook

## How it deploys

Merges to `main` converge automatically: CI plans changed components
(`orun plan --changed`) and runs this component's lane via
`orun run --remote-state` with credential-free OIDC auth. The convergence
run is the deployment; the DAG orders this component after everything it
depends on. Failed lanes resume with `gh run rerun --failed`.

## Rollback

Revert the offending commit on `main`; the next convergence applies the
previous desired state. There is no out-of-band mutation to undo — the
repo is the source of truth.

## Verify

The deploy lane's own verify/smoke is the gate. End-to-end behavior is
exercised through `api-edge` (this Worker has no public URL).

## The Freeploy GitHub App

One GitHub App per environment, installable on any account or
organization; each Freeploy org connects to it here, and deploy-core-worker
mirrors the org's connection as a Git source (DP-245..DP-248). Registering
the App and seeding its eight values (`GITHUB_APP_ID`, `GITHUB_APP_CLIENT_ID`,
`GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_SLUG`, `GITHUB_APP_PRIVATE_KEY` in
PKCS#8, `GITHUB_APP_WEBHOOK_SECRET`, `SECRET_ENCRYPTION_KEY`,
`INTEGRATIONS_STATE_SECRET`) is WAITING.md **W9**: they are Orun secrets
(`orun secrets set <NAME> --org ws_65T3WPCP --env <env>`), pushed to this
Worker by the deploy lane's secrets-live step (`component.yaml`
`optionalSecretEnv` + `runtimeSecrets`) — never `wrangler secret put`.
Until they are set, connect and the token mint answer 412 `not_configured`.

- `GET /ingress/github/setup` — the install callback and the installer's
  OAuth consent (both come back here; the Callback URL and the Setup URL are
  the same). A connection binds only when the installer's GitHub account
  lists the installation.
- `POST /ingress/github/webhook` — every tenant's deliveries; the signature
  is checked here, once. A new `push` / `pull_request` / `workflow_job` of an
  active connection carries `x-freeploy-relay-*`, and api-edge relays it to
  deploy-core-worker. An `installation` (deleted / suspend / unsuspend /
  new_permissions_accepted) or `installation_repositories` delivery is
  processed here, inline (DP-270): the connection is revoked, suspended or
  reactivated and the installation's facts updated before GitHub gets its
  answer, on every environment — stage has no drain cron. The row is leased
  for two minutes so prod's drain does not take it twice; an inline pass that
  fails is left to prod's drain, and on stage to GitHub's **Redeliver**,
  which processes a still-pending row.
- The relay is durable (DP-271): a routed first receipt is a pending relay on
  its inbox row (`relay_*` columns, migration 990), leased two minutes to
  api-edge's attempt, which reports its outcome to
  `POST /v1/internal/github/relays/{id}/outcome`. An answer of 500 or more,
  a binding error, or no report at all is retried from deploy-core-worker's
  existing two-minute cron, which claims the due relays over its
  `INTEGRATIONS_WORKER` binding (`POST /v1/internal/github/relays/claim`) —
  this Worker binds nothing of deploy-core-worker. Backoff 1, 2, 4, 8, 16
  minutes; after six attempts the relay is `failed`: a `[relays] failed …`
  warning names it (ids only), the platform operator lists them at
  `GET /v1/platform/admin/github-relays` and re-queues one with
  `POST …/{id}/retry`, and the org's delivery log shows each delivery's
  `relay` (its replay re-queues a failed one). deploy-core-worker claims each
  delivery id in the transaction that acts on it (migration 991), so a retry
  never deploys twice.
- `GET /v1/internal/organizations/{org}/github/connections`,
  `POST /v1/internal/organizations/{org}/github/installation-token` —
  deploy-core-worker's, over its service binding only.

## Common failures

- **Missing `WIRING_*` / `SUPABASE_*` secret at deploy**: the
  infrastructure terraform upstream has not applied — check that lane
  first; within one convergence run the DAG guarantees order.
- **Service-binding target missing (Cloudflare 10143)**: the target
  Worker does not exist yet on this account. Every binding holder waits on
  `policy-worker`, whose pre-deploy uploads a placeholder for each missing
  target (`tooling/deploy/fleet-stubs.mjs`), so this should not happen — if
  it does, this component does not declare `dependsOn: policy-worker` with
  `mode: enforced`.
- **Smoke fails right after a first deploy**: a brand-new workers.dev
  route can 4xx for a few seconds; the lane already retries — persistent
  failure means a real regression.
