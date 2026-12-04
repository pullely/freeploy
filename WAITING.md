# WAITING — things only a person can unblock

Each entry: what is needed, the exact steps, and the signal that it is done.
The agent re-checks every entry at the start of each loop iteration.

## W1 — ✅ Throwaway test servers for end-to-end parity (resolved 2026-11-30)

- **Resolved by:** the owner saved a Hetzner Cloud API token for a throwaway project as a network secret on the agent's environment (`api.hetzner.cloud`; the proxy injects it, the agent never sees it). The agent creates the test VM itself when a check needs one — Ubuntu 24.04, the smallest type, labelled `e2e=true`, with an SSH key generated for the run and added to Freeploy as a private key through its own API — and deletes the VM and key after the run. No `TEST_SERVER_*` secrets are needed.

## W2 — Hetzner token in Freeploy (optional; only for an end-to-end check of the DP11 cloud-provider feature)

- **No longer blocks the feature.** Creating a cloud server works inside Freeploy with the provider token a user saves there, as in Coolify: the org's Cloud Tokens (DP-45, encrypted per org), the console's Provision a server for Hetzner, Vultr, DigitalOcean and Hostinger (DP-118) and `POST /api/v1/servers/{provider}` (DP-110), then the validation once the server runs (DP-160: the provider's status, the real address, then Validate and install). Freeploy's own workers call the provider; no workspace secret is involved, so `TEST_HETZNER_TOKEN` is not needed. Tested with a fake provider only; not checked on stage.
- **Why W1's token does not cover it:** the owner's Hetzner token is a network secret on the e2e agent's environment (W1): the proxy adds it to the agent's own requests, and the agent never sees the value, so it cannot save it in Freeploy as a cloud token, and Freeploy's workers on Cloudflare do not go through that proxy.
- **Need (optional):** for the stage check, a Read & Write API token for a dedicated throwaway Hetzner project, saved by the owner in the stage console under Keys & Tokens → Cloud Tokens of a test org (not in chat, not in the repository).
- **Unblocked when:** the stage test org lists a Hetzner cloud token; the agent then provisions the smallest server from the console, sees it reach "Server validated" without a click, and deletes it at Hetzner afterwards (Freeploy's `delete_from_provider` is not ported yet).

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

## W7 — ✅ Decision: revealing a private key (resolved 2026-12-03: option A)

- **Resolved by:** the owner chose option A. DP-243 ported it over the `IDENTITY_WORKER` binding deploy-core-worker already had since DP-235, so no new edge was needed: identity-worker answers `GET /v1/internal/sessions/{ses_…}/password-confirmation` (`{ active, required, confirmed }`: whether the session is live, whether the user has a password and no OAuth identity, and whether the session confirmed its password through `/v1/auth/password/confirm` in the last 3 hours — never a hash or a password); `POST …/deploy/private-keys/{uuid}/reveal` decrypts and answers the key only then, else 423 `password_confirmation_required`; the console's Private Key page asks for the password, confirms it with identity and reveals. DP-244 put the same step on Remove server (an application's additional server) and Delete server, where Coolify asks for the password too.
- **Was — need:** an owner decision. Coolify's Private Key page shows the stored key only after the user confirms their password (`Show::revealPrivateKey`, Fortify's password confirmation). In Freeploy, `POST …/deploy/private-keys/{uuid}/reveal` answers 501 "Revealing the private key needs a password confirmation, which is not available yet." (DP-36): password hashes live in identity-worker's schema, and deploy-core-worker can neither read them nor call identity-worker. Everything else about keys (create, generate, rotate since DP-170) works.
- **Option A — a service binding from deploy-core-worker to identity-worker** (identity-worker checks the password, or a fresh `/v1/auth/password/confirm` stamp from DP-20, and answers yes or no). The password never leaves identity-worker and the decision stays with the service that owns credentials; costs a new binding (a new edge in the deploy graph, checked by the config tests) and an internal endpoint on identity-worker.
- **Option B — a cross-schema read** of the password hash (or the confirmation stamp) by deploy-core-worker's database role. No new binding or deploy order; but a second service holds read access to credential data, the row-level security and grants of identity's tables must be widened, and the identity schema becomes a contract deploy-core-worker depends on.
- **Steps:** the owner picks A or B (A is the narrower grant) and says so in a task or PR comment; the agent then ports the reveal on that path.
- **Was — unblocked when:** the decision is recorded here and in `risks-and-open-questions.md` (DP-N); done when a key is shown only after the password is confirmed, and the reveal's 501 is gone (both done by DP-243).

## W8 — Decisions: member access scopes (resolved, DP-264), two-factor enforcement in the API (resolved, DP-265), GitHub runner goldens (open)

- **Member access scopes — ✅ resolved (2026-12-04, DP-264).** The owner chose to port it. A member's grants (`Team/Member/Access`, `team_user.access` as `membership.organization_members.access`, migration 980) reach policy-worker and deploy-core-worker as an `access_grants` fact of membership-worker's authorization context; `VisibleThroughAccessGrants` is restrictive row-level security that `withOrg()` switches on for the request's actor (console and /api/v1 alike); TeamPolicy::view and EnsureTeamWideAccess refuse a member whose grants do not cover the team. A grant never raises a member above its role (IMPLEMENTATION-STATUS, DP-264; risk DP-O).
- **Two-factor requirement in the API — ✅ resolved (2026-12-04, DP-265).** The owner chose to refuse at the request. api-edge asks membership-worker before any facade for every org-scoped request of a sign-in session and answers Coolify's 403 "Your team requires two-factor authentication. Configure it to continue." to a member without confirmed two-factor of a team that requires it; `/v1/auth/*` (setup, sign-out, profile) and the org list stay reachable, and tokens (`/api/v1`, API keys) are not gated, as Coolify's `api` group is not (IMPLEMENTATION-STATUS, DP-265).
- **GitHub runner goldens (DP-222..DP-224).** The worktree guard refused the command that runs the PHP emitter (a path naming "github" next to one outside the worktree), so those tests check values read by hand from Coolify's code. The emitter and its cases are ready outside the repository. **Need:** the owner runs the emitter, or allows it, so the goldens can be committed.
- **Unblocked when:** each answer is recorded here.

## W9 — Register the Freeploy GitHub App

- **Why:** Freeploy's primary GitHub path is now ONE GitHub App that Freeploy registers once per environment and that any user installs on any GitHub account or organization; each Freeploy org's connection to it lives in integrations-worker, and the org's Sources page shows it as "Freeploy GitHub App (<account>)" (DP-245..DP-248). Until the App exists and its values are seeded, integrations-worker answers 412 `not_configured` and the console's **Connect GitHub** says "The Freeploy GitHub App is not available in this environment yet." The team's own GitHub App (Coolify's manifest flow) keeps working meanwhile.
- **Where:** the GitHub organization that owns Freeploy's other GitHub apps (the one holding identity-worker's "Login with GitHub" OAuth apps, DP-123) → **Settings → Developer settings → GitHub Apps → New GitHub App**. Register two Apps, one per environment:

  | Field | stage | prod |
  |---|---|---|
  | GitHub App name | `Freeploy Stage` (slug `freeploy-stage`) | `Freeploy` (slug `freeploy`) |
  | Homepage URL | `https://stage.freeploy.io` | `https://app.freeploy.io` |
  | Callback URL (one) | `https://api-stage.freeploy.io/ingress/github/setup` | `https://api.freeploy.io/ingress/github/setup` |
  | Expire user authorization tokens | on (the installer's token is used once, never stored) | on |
  | Request user authorization (OAuth) during installation | **off** (Freeploy sends the installer through the consent itself) | **off** |
  | Enable Device Flow | off | off |
  | Setup URL | `https://api-stage.freeploy.io/ingress/github/setup` | `https://api.freeploy.io/ingress/github/setup` |
  | Redirect on update | on | on |
  | Webhook: Active | on | on |
  | Webhook URL | `https://api-stage.freeploy.io/ingress/github/webhook` | `https://api.freeploy.io/ingress/github/webhook` |
  | Webhook secret | a new random value (`openssl rand -hex 32`) → `GITHUB_APP_WEBHOOK_SECRET` | a different one → `GITHUB_APP_WEBHOOK_SECRET` |
  | SSL verification | enabled | enabled |
  | Where can this GitHub App be installed? | **Any account** | **Any account** |

  The URLs are api-edge's public routes (`apps/api-edge/src/integrations-facade.ts`): `/ingress/github/setup` (GET, install callback and the installer's consent) and `/ingress/github/webhook` (POST, every tenant's deliveries) go to integrations-worker. If a name is taken on GitHub, pick another; only the slug is configuration (`GITHUB_APP_SLUG`).
- **Permissions** (what the code asks GitHub for; nothing else):
  - Repository → **Contents: Read-only** — clone (`x-access-token`), compare and commit lookups of a push or pull request.
  - Repository → **Metadata: Read-only** — mandatory; the installation's repositories and branches.
  - Repository → **Pull requests: Read & write** — preview comments (`ApplicationPullRequestUpdateJob`) and a pull request's files.
  - Repository → **Deployments: Read & write** — GitHub Deployments and their statuses (`SyncGithubDeploymentJob`, DP-201).
  - Repository → **Actions: Read-only** — a workflow run's details for the GitHub Actions runners (DP-223).
  - Organization → **Self-hosted runners: Read & write** — registering and removing Freeploy's runners on an organization (DP-222..DP-224).
  - Account permissions: none.
- **Subscribe to events:** **Push**, **Pull request**, **Workflow job**. (Installation events come without subscribing; integrations-worker records them.)
- **After creating each App:**
  1. Note the **App ID** and the **Client ID** (General page), and the slug from the App's public URL `https://github.com/apps/<slug>`.
  2. **Generate a client secret** (General → Client secrets).
  3. **Generate a private key** (General → Private keys) and convert the download to PKCS#8, which the Worker's Web Crypto needs: `openssl pkcs8 -topk8 -nocrypt -in <downloaded>.private-key.pem -out freeploy-<env>.pkcs8.pem`. Delete the downloads once seeded.
  4. Make two random values for the environment: `openssl rand -hex 32` (→ `SECRET_ENCRYPTION_KEY`, hex, 32 bytes) and `openssl rand -base64 32` (→ `INTEGRATIONS_STATE_SECRET`).
- **Seed the eight values** in the Orun workspace (not `wrangler secret put`, not the repository, not chat). This repo's CI delivers integrations-worker's runtime secrets from Orun secrets: `apps/integrations-worker/component.yaml` references each as `secret://ws_65T3WPCP/freeploy/{{ .environment }}/<NAME>` (`optionalSecretEnv`) and its `runtimeSecrets` list makes the deploy lane's secrets-live step push them to the Worker, as for `DEPLOY_ENCRYPTION_KEY` and identity-worker's OAuth keys. For each environment (`--env stage`, then `--env prod` with the prod App's values), run `orun secrets set <NAME> --org ws_65T3WPCP --env <env>` for:

  | Name | Value |
  |---|---|
  | `GITHUB_APP_ID` | the App ID |
  | `GITHUB_APP_CLIENT_ID` | the Client ID (`Iv…`) |
  | `GITHUB_APP_CLIENT_SECRET` | the client secret |
  | `GITHUB_APP_SLUG` | the slug (`freeploy-stage` / `freeploy`) |
  | `GITHUB_APP_PRIVATE_KEY` | the whole PKCS#8 PEM (`-----BEGIN PRIVATE KEY-----` …) |
  | `GITHUB_APP_WEBHOOK_SECRET` | the webhook secret entered above |
  | `SECRET_ENCRYPTION_KEY` | `openssl rand -hex 32` |
  | `INTEGRATIONS_STATE_SECRET` | `openssl rand -base64 32` |

  Then redeploy integrations-worker so secrets-live pushes them: re-run its stage (then prod) deploy lane of the latest `main` run, or merge any change under `apps/integrations-worker/`. Check by name only: `orun secrets list --org ws_65T3WPCP --env stage`.
- **Unblocked when:** on stage, Sources → **New source → GitHub (Freeploy GitHub App)** opens `github.com/apps/freeploy-stage/installations/new`; after installing on a test account and choosing a repository, GitHub's consent screen returns to "GitHub connected", the source **Freeploy GitHub App (<account>)** is listed as Connected, New resource → the private repository with a GitHub App flow opens on that source and lists the repository and its branches, and a push to it shows a delivery answered 2xx under the App's **Advanced → Recent Deliveries**. Then the same on prod.
