# api-edge — runbook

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

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://freeploy-api-edge-stage.nexo-7be.workers.dev/health
curl -s -o /dev/null -w '%{http_code}\n' https://freeploy-api-edge-prod.nexo-7be.workers.dev/health
```

200 = deployed and healthy. A **404 means nothing is deployed at that
name** — workers.dev answers 404 for a hostname with no live script, so
this reads like a routing fault when it is a missing deploy; check the
component's deploy lane in the last main convergence. 5xx/timeout =
deployed but unhealthy. The deploy lane's smoke already retries ~75s, so
a persistent failure is real.

The MCP endpoint, without a token:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"ping"}' https://freeploy-api-edge-prod.nexo-7be.workers.dev/mcp
```

401 means MCP is on and wants a token. 404 means the instance's MCP switch is off: that is the setting, not a missing
deploy, so check `/health` first.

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
- **`/mcp` answers 404 with `{"message":""}`**: the instance's MCP server is off. Turn it on in Settings → Advanced,
  or with `POST /api/v1/mcp/enable` and a root token.
- **`/mcp` answers 403 "MCP server is disabled for this team."**: that team's switch is off (Team page).
- **A JSON-RPC error −32003, "This API token has more access than you have in this team"**: the token's owner lost a
  role. Revoke the token and create a new one.
- **An MCP tool answers an error naming a missing executor or workflow**: the tool reaches something Freeploy has not ported (the SSH executor,
  a deployment workflow). It gives the same answer as the REST route's 501, and is expected.
