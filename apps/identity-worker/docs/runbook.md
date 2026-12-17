# identity-worker — runbook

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

## Sign-in alert

Every successful sign-in (password, 2FA, passkey, magic link, OAuth, and the
session a new registration starts) can email the operator: who signed in, the
method, the time, the IP address and the browser. It is off until the
`LOGIN_ALERT_EMAIL` orun secret holds one or more comma-separated addresses:

    orun secrets set LOGIN_ALERT_EMAIL --workspace ws_65T3WPCP --env prod

The next deploy pushes it to the Worker. It is a secret only so no address sits
in this public repository. The send runs after the response (`waitUntil`) and
never fails or slows a sign-in; a failed send is dropped. Unset the secret to
stop the alerts.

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
