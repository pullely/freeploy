# WAITING — things only a person can unblock

Each entry: what is needed, the exact steps, and the signal that it is done.
The agent re-checks every entry at the start of each loop iteration.

## W1 — ✅ Throwaway test servers for end-to-end parity (resolved 2026-11-30)

- **Resolved by:** the owner saved a Hetzner Cloud API token for a throwaway project as a network secret on the agent's environment (`api.hetzner.cloud`; the proxy injects it, the agent never sees it). The agent creates the test VM itself when a check needs one — Ubuntu 24.04, the smallest type, labelled `e2e=true`, with an SSH key generated for the run and added to Freeploy as a private key through its own API — and deletes the VM and key after the run. No `TEST_SERVER_*` secrets are needed.

## W2 — Hetzner token (optional; blocks the DP11 cloud-provider feature)

- **Need:** a Read & Write API token for a dedicated throwaway Hetzner project.
- **Steps:** add it as workspace secret `TEST_HETZNER_TOKEN`.
- **Unblocked when:** `secrets_list` shows `TEST_HETZNER_TOKEN`.

## W3 — ✅ Cloudflare Containers for DP4's executor (resolved 2026-11-30)

- **Was:** every deploy of `deploy-core-worker` with the `SshSession` container was refused at the Cloudflare API's `/accounts/{id}/containers/me` (DP-31 #39/#41, again in #137/#138), though the account is on Workers Paid and the `nexo` token has Containers.
- **Cause:** CI deploys with the brokered `CLOUDFLARE_API_TOKEN`, minted per run from the connection's `workers-deploy` template (Workers Scripts, KV, Account Settings): no Containers permission.
- **Resolved by:** orun-cloud CMS-3 (sourceplane/orun-cloud#2431) added the template `workers-containers-deploy` (adds Containers Write); the owner re-added the Nexo connection, repointed `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_HYPERDRIVE_TOKEN`, and `CLOUDFLARE_API_TOKEN` was re-created brokered from the new template. #139 restored the stage `containers` entry and `SSH_SESSION` binding; its deploy created the Container application `freeploy-deploy-core-worker-sshsession-stage`.

## W4 — ✅ Supabase project slots for `nexara-orun` (resolved 2026-11-23; a risk remains)

- **Was:** bootstrap phase `03-infrastructure` could not create `freeploy-stage`: the org was at its free-plan limit of 2 active projects.
- **Resolved by:** the owner paused stale projects in the org, which freed two slots. The failed `supabase · stage` job of run 45062761473 was re-run and created the project; the bootstrap then finished (PRs #8–#12).
- **Still open:** the org remains on the **free plan**. Free projects pause after inactivity and can become unreachable (risks DP-H). Upgrading the org to Pro removes that risk; until then a paused stage or prod database blocks deploy verification only, never code.

## W5 — Domain (`freeploy.io`) and email

- **Domain — resolved (DP-120):** the owner added `freeploy.io` to the Cloudflare account (delegated to `curt`/`jule.ns.cloudflare.com`). `infra/terraform/cloudflare-domain` adopts the zone and attaches the Freeploy console (deploy-web) and the API (api-edge): prod `app.freeploy.io` and `api.freeploy.io`, stage `stage.freeploy.io` and `api-stage.freeploy.io`. The `*.nexo-7be.workers.dev` hostnames keep serving alongside.
- **Email — resolved (DP-125):** the owner verified `mail.freeploy.io` as a Cloudflare Email Service sending domain (SPF and MX on `cf-bounce.mail.freeploy.io`, DMARC `p=reject` on `_dmarc.mail.freeploy.io`) and routes `*@freeploy.io` to their inbox. A password reset sent from stage to a throwaway `@freeploy.io` account arrived from `Freeploy <no-reply@mail.freeploy.io>` (2026-11-30). identity-worker now enforces account verification on stage and prod (`REQUIRE_EMAIL_VERIFICATION=true`), as Coolify Cloud does.
- **Needs from a person:** nothing.

## W6 — Reference host

- **Need:** none from a person for now: the reference Coolify runs on GitHub-hosted Ubuntu runners in the parity workflow, because this build machine has no Docker. If runner limits make it impractical, a small VM with Docker is needed (`REFERENCE_HOST`).
