# freeploy-coolify-parity — risks and open questions

Each entry is a letter, a title, and a state: **RISK** (open, with a
mitigation), **RESOLVED** (decided; say what and why), **ACCEPTED** (a cost we
carry knowingly), **SETTLED** (decided for now; revisit on a stated cadence).

## DP-A — Scale of the port (RISK, mitigated)

Coolify at `91b7e3e` has 291 Livewire classes, 84 jobs, 110 actions, 531
migration files (88 final tables), 290 web routes, 349 API routes, 390
service templates and ~9,300 UI strings (`parity/README.md`). A port this size
can drift into unverified breadth. Mitigation: milestones split into many
small tasks, one PR each; the inventory is generated and every row has a
parity test; the report is regenerated on every merge and counts only
`verified` rows; we prefer verified depth over unverified breadth.

## DP-B — SSH from Cloudflare (RESOLVED for deployments, 2026-11-30; decided for the terminal, 2026-12-02, to be measured on stage)

Cloudflare Containers may impose cold starts, outbound TCP limits and session
lifetimes that hurt long deployments and terminals. Measured early in DP4
(connect latency, a 30-minute build stream, an idle terminal). If Containers
cannot sustain it, `ssh-executor` runs on a small always-on VM pool behind the
same `SshSession` interface; the decision is recorded here and in
`IMPLEMENTATION-STATUS.md`. The `nexo` token needs the Containers scope
(`WAITING.md` if it lacks it).

- **Resolved:** Containers stay. The Containers scope came with the brokered
  `workers-containers-deploy` template (WAITING W3, resolved 2026-11-30), and
  the executor runs on stage and prod (DP-133). Long work does not depend on
  one long session: a deployment, backup or cleanup is a Workflow of bounded
  steps whose commands go to the executor in batches (DP-131, DP-137), and the
  executor keeps one SSH connection per server open between batches, dialling
  again after a failed keepalive or ten idle minutes (DP-137).
- **Terminal (DP-192, decided; to be measured on stage):** an open terminal is
  one WebSocket from the browser through api-edge and deploy-core-worker to
  the server's `SshSession`, which relays it to the container
  (`@cloudflare/containers` 0.3.7 `containerFetch()`: both ends accepted, the
  frames forwarded). Read from that library, not yet measured live: the relay
  counts the socket as an inflight request, so the container does not sleep
  (`sleepAfter = "10m"`) while a terminal is open, and every frame renews the
  activity timeout; the Durable Object does not hibernate while it relays, so
  an open terminal costs Durable Object and container time until it closes.
  Decided: Coolify's limits bound it — the 8-hour maximum, the idle limit
  as Coolify sets it (`TERMINAL_IDLE_TIMEOUT_SECONDS = 0`, off: a long silent
  restore keeps running), the executor's 30-second WebSocket ping (a socket
  that misses a pong is ended) and the browser's 30-second `{ping}`; a closed
  browser tab ends the shell (Ctrl-C, `kill -TERM -$$`, then the SSH session).
  A container restart or a deploy of the executor ends every open terminal;
  the console reconnects with a new token and a new shell (Coolify's
  reconnect also starts a new shell). If stage shows idle sockets dropped
  before eight hours, or the cost of idle terminals matters, the idle limit is
  the knob (`terminalIdleTimeout` in `apps/ssh-executor/terminal.go`). Still
  to measure after the merge: the time to `pty-ready` from a sleeping
  container, and an idle terminal kept for an hour.

## DP-C — Concentrated SSH-key risk (RISK, mitigated)

Holding many orgs' private keys concentrates risk. Mitigations: per-org
envelope encryption; decryption only inside the executor, per request; keys
never logged; per-server rate limits; every command audited; rotation tooling
ported from `RotatePrivateKeyJob`; a written incident plan in `SECURITY.md`.
Rotation is in place since DP-170 (`POST /private-keys/{uuid}/rotate`: the new
key added, tested and moved to, the old key removed after a delay). Revealing
a stored key needs the session's fresh password confirmation, which
identity-worker answers (DP-N, decided; DP-243).

## DP-D — "Exact UI" in React (RISK)

Livewire morphing, `wire:poll`, `wire:confirm` and Alpine behaviours must be
reproduced deliberately. Where an interaction cannot be pixel-identical (for
example browser-native widgets), it is documented as a deviation with a
screenshot in `IMPLEMENTATION-STATUS.md`, never hidden with a mask.

## DP-E — Licence and provenance of runtime images (RISK)

`coolify-helper`, Sentinel and the realtime image must be confirmed for
licence and provenance before reuse. If any cannot be reused, it is built from
the same Dockerfiles and source with attribution.

## DP-F — Brand (RESOLVED)

No "Coolify" in the product name, logo, domain, page titles, repository name
or description. "Coolify" appears only in descriptive sentences ("a
multi-tenant port of Coolify (Apache-2.0), not affiliated with coollabs.io"),
the attribution and the notices. Brand strings in `parity/strings.json` are
flagged (`brand: true`) and replaced with Freeploy; the DOM/copy check
normalises them. The `/data/coolify` server paths and the `coolify-helper`
image name are not user-visible brand and stay, because renaming them would
change every generated command.

## DP-G — Hosted competition with Coolify Cloud (ACCEPTED)

Freeploy competes with Coolify Cloud. We carry that knowingly under the
Apache-2.0 licence and keep attribution exemplary; fixes found during the port
are offered upstream.

## DP-H — Free-plan databases (RISK)

A free Supabase plan can pause or become unreachable (it broke
openproduct-crm's M1). The org behind `nexara-orun` is still on the free plan
(2026-11-23): the owner freed two project slots so stage and prod could be
created, but free projects pause after inactivity. Until the org is on a paid
plan, a paused database blocks deploy verification only; code is tested
against local Postgres.

## DP-I — Every table gets `org_id` (RESOLVED)

Coolify scopes only 28 of 88 tables by `team_id`; the rest inherit scope
through a parent. Decision: every `deploy` table gets a non-null `org_id`,
denormalised and maintained by the ported write paths, so isolation can be
enforced and tested per table without trusting a join. Cost: a column and an
index per table; worth it because tenancy is the security boundary.

## DP-J — Tables Freeploy already owns (RESOLVED)

`teams`, `users`, `team_user`, `team_invitations`, `sessions`,
`password_reset_tokens`, `personal_access_tokens`, `subscriptions`,
`audit_events`, `passkeys` and `oauth_identities` map onto Freeploy's identity,
membership, billing and events instead of being duplicated. A `deploy.teams`
view keeps Coolify's team shape for ported queries.

## DP-K — Reference host without Docker locally (SETTLED)

The build machine has no Docker. The reference Coolify runs on GitHub-hosted
Ubuntu runners (Docker preinstalled) in the parity workflow. Revisit if
runner minutes or flakiness make it impractical.

## DP-L — Upstream drift (SETTLED)

`COOLIFY_REF` is pinned at `91b7e3e` and moves only in its own task and PR,
which regenerates the inventory, lists new or changed rows and mints a new
milestone for them. Revisit after DP13.

## DP-M — Component gallery (DEFERRED, owner's decision 2026-11-24)

- **Was:** DP3's done-when included a visual gate on a component-gallery route showing all 145 Blade components.
- **Why deferred:** Coolify has no gallery page, so there is no reference to compare one against. Building one means rendering every component with synthesised props on both the reference (through Blade) and Freeploy, a harness project of its own. The same components are already compared, with real props, on every page that renders them, and every later milestone's pages add more of them.
- **Instead:** component parity is measured through the page routes (the visual and DOM gate per route). `x-modal-confirmation`, used for account and passkey deletion, is ported with the first page that needs its full three steps; until then those flows use a simpler confirmation, noted in IMPLEMENTATION-STATUS.
- **Revisit:** at DP13 certification, if a component never appears on a gated route.

## DP-N — Revealing a private key (DECIDED: A; done by DP-243; WAITING W7 resolved)

Coolify shows a stored private key only after the user confirms their
password. Freeploy's password hashes and confirmation stamps live in
identity-worker's schema; deploy-core-worker can neither read them nor call
identity-worker, so the reveal answers 501 (DP-36). Two ways:

- **A — a service binding** from deploy-core-worker to identity-worker, which
  checks the password (or a fresh DP-20 confirmation) and answers yes or no.
  Credentials stay with the service that owns them; costs a new edge in the
  deploy graph and an internal identity endpoint.
- **B — a cross-schema read** of the hash or stamp by deploy-core-worker's
  role. No new binding; but a second service gains read access to credential
  data and depends on identity's schema.

Recommendation: A, the narrower grant.

**Decision (2026-12-03): A.** DP-243 used the `IDENTITY_WORKER` binding
deploy-core-worker already had (DP-235), so the deploy graph did not change.
identity-worker answers `GET /v1/internal/sessions/{ses_…}/password-confirmation`
with three booleans (the session is live; the user has a password and no OAuth
identity; the session confirmed its password within Fortify's 3-hour
`password_timeout`). The password goes only to identity's
`/v1/auth/password/confirm` (rate limited by api-edge); deploy-core-worker
never sees a password or a hash, and reveals the decrypted key (423
otherwise). DP-244 applies the same check to removing an application's
additional server and deleting a server. A request without a sign-in session
(an API token) cannot confirm, so it is never shown a key.

## DP-O — A member's access grants in the database (RISK, mitigated; WAITING W8 resolved by DP-264)

Coolify hides what a member is not granted with an Eloquent global scope on
every project, environment and resource query. DP-264 does it once, as
restrictive row-level security (migration 980) that `withOrg()` switches on
for the request's actor, so a query that forgets the grants still sees only
the granted rows. What remains a risk: a deploy-core query that does not go
through `withOrg()` (none today; `asPlatformAdmin()` is the platform
operator's), a child table read by its own uuid without its parent (the
policies cover the projects, environments, resource tables, queued
deployments and shared variables; a resource's other rows are reached through
it), and a request scope whose grants were never read — refused (fail
closed), which an unforeseen route would show as a 500 rather than a leak.
A grant never raises a member above its role, so the levels above Read add
nothing in Freeploy (DP-264's departure); giving them effect needs a level
check per resource in the handlers. Mitigation: tests/db holds the policies
on PGlite, the same checks ran on the local Postgres, and
tests/deploy-core-worker drives a limited member through the console and
/api/v1.

*Bound (DP-261, see DP-Q):* the grants travel in the membership facts, which a
console read may take from deploy-core-worker's isolate copy, so a narrowed or
removed grant reaches a member's **reads within 30 s and its writes at once**;
membership-worker reads the grants in the same transaction as the roles, out
of Hyperdrive's query cache. Each request still resolves its own grants in its
own access scope (`deploy.access`, set in the same round trip as the org since
DP-259); no scope is shared between requests.

## DP-P — Two-factor gate at the edge (RISK, accepted; WAITING W8 resolved by DP-265)

Every org-scoped request of a sign-in session now costs api-edge one
service-binding call to membership-worker and one indexed query (the team's
flag, the membership and identity's confirmed two-factor), as Coolify's
middleware reads the flag on every request. The gate fails closed: when
membership-worker cannot answer, the request is refused with 503 rather
than let through, so a membership outage now also stops requests that do
not otherwise need membership. Tokens (`/api/v1`, API keys) are not gated,
following Coolify's `api` middleware group; a team that wants its tokens
stopped too has to revoke them.

*Cost and bound (DP-263, see DP-Q):* api-edge keeps a "not blocked" answer per
isolate for 30 s, for GET and HEAD only, so a warm console read skips the
call. A team that starts requiring two-factor authentication refuses a
member's **reads within 30 s and its writes at once**; a refusal, an error or a
malformed answer is never kept, so the gate still fails closed, and
membership-worker reads the facts in a transaction, out of Hyperdrive's query
cache.

## DP-Q — Caches on the authorization path: how long a revocation takes (DECIDED, DP-259..DP-263; to be checked on stage)

The hot path now keeps four answers per isolate so that a warm console read
crosses one service binding (api-edge → deploy-core-worker) instead of six
(identity, DP-265's two-factor gate, deploy-core, membership, policy twice).
Each is bounded, and none is ever used for a write:

| What | Where | TTL | Writes | Invalidation |
|---|---|---|---|---|
| Bearer → actor (session or service key) | api-edge: the isolate's copy in front of the colo's Cache API, keyed by the token's SHA-256 | 30 s from identity's answer, across both layers (a copy keeps the stamp it was given) | never read from the cache: every POST/PATCH/PUT/DELETE is resolved by identity | logout and a password change evict the caller's own entry (this isolate and colo); every other copy ages out |
| Membership facts (subject, org → role assignments and DP-264's access_grants fact) | deploy-core-worker: the isolate's copy in front of the data centre's Cache API (DP-276), keyed by a SHA-256 of subject and org; within a request, its access scope (DP-264, never shared between requests) | 30 s from membership's answer, across both layers (a copy keeps the stamp it was given) | never read from the cache; a write's fresh answer replaces the copy in both layers and the scope's grants | a failure drops both layers' copies (this isolate and data centre); a role change made through membership-worker ages out: the TTL is the bound |
| Two-factor gate pass (org, user → not blocked) | api-edge: the isolate's copy in front of the data centre's Cache API (DP-276), keyed by a SHA-256 of org and user, the value the stamp alone | 30 s from membership's answer, across both layers | never read: every other method asks membership-worker | a refusal, a failure or a malformed answer is never kept and drops the pass in both layers (this isolate and data centre); elsewhere it ages out |
| Policy decisions | deploy-core-worker, the isolate | 60 s | — | none needed: the key is the whole question, membership facts included, so a change of role is another question; platform actions (PLATFORM_OPERATORS) are never kept |

So: **a revoked session, a revoked key, a removed member, a lost role, a
narrowed access grant or a newly required two-factor authentication can keep
reading for at most 30 s, and cannot write at all** once identity or
membership says so. The DP-235 terminal check asks identity, membership and
policy without caches (its facts are fetched fresh every 60 s, as before).
Denials and failures are never cached anywhere.

**Hyperdrive's own query cache** (on for our config: `caching.disabled = false`,
60 s `max_age` and 15 s `stale_while_revalidate` by default) caches a read by its
text and parameters, outside a transaction — not by the session's role or
`set_config`. Two consequences, both handled:

- The reads that decide authentication and authorization (identity's session
  and key lookup, the terminal's session check, membership's role
  assignments and access grants, the two-factor gate's facts) were plain SELECTs and so could be answered from Hyperdrive's
  cache for up to 75 s after a revocation, for writes too. They now run inside a
  transaction (two round trips more, only when the caches above miss).
- Reads that row-level security confines to an org (everything in `withOrg`)
  must never be served from that cache: the same text would return another
  org's rows. They were and stay inside a transaction, and since DP-259 each
  query of an org transaction carries a comment naming the org, so its text
  differs per org even if a transaction's reads were ever cached. **This is
  why `withOrg` reads are not made "cacheable" by moving them out of the
  transaction.**

**To check on stage** (no Cloudflare documentation was reachable from the
build machine; the above is Hyperdrive's documented behaviour as we know it):
sign out, then reuse the old bearer for a GET at once (401 within 30 s) and for a
POST (401 at once); remove a member from a second org's team and read its
projects (404 within 30 s). If Hyperdrive turns out to cache inside a
transaction, the bound for those reads would be 30 s plus Hyperdrive's
`max_age`; the fix would then be a second Hyperdrive config with caching
disabled for the authorization reads.

*Shared tier (DP-276).* The bearer already had the data centre's Cache API
behind the isolate (DP-260); the membership facts and the gate's pass now have
it too, so a cold isolate's first read is answered by what another isolate of
the same data centre was told, within the same 30 s from the authoritative
answer. No KV: KV's shortest expiry is 60 s and its deletes take up to a minute
to reach other locations, longer than these bounds, and a write per cache miss
would spend its write quota; the one namespace the infra provisions
(`IDEMPOTENCY_KV`, `infra/terraform/cloudflare-kv`) is api-edge's idempotency
store. The Cache API is per data centre, so a revocation still reaches the
other data centres only by the TTL — as before. **To check on stage:** whether
the Cache API answers deploy-core-worker, which no route or domain reaches (only
api-edge's service binding): `dc_mbr_colo_hit` in Server-Timing (DP-274) after
a cold isolate shows it does; if it never appears, the tier is inert (each
lookup a miss, `dc_mbr_colo` its cost) and the isolate's copy is the bound, as
before.

## DP-R — The workers placed next to the database (RISK, accepted; DP-275; to be checked on stage)

The twelve workers that bind Hyperdrive (all but api-edge) carry a Placement
Hint, `"placement": { "region": "aws:ap-southeast-1" }`, the AWS region
Supabase is provisioned in (`infra/terraform/supabase/component.yaml`):
Cloudflare runs their fetch handlers in the data centre nearest that region,
so a request's 3–10 database round trips are a few milliseconds each instead
of a trip across the world each, and only api-edge's one service-binding hop
crosses the distance. A hint was chosen over `"mode": "smart"`: the region is
known and single-homed, and Smart Placement needs steady traffic from several
locations before it moves anything (stage has little), and only places a
Worker where it already ran. (Cloudflare's placement documentation, read for
this: the hint is `{provider}:{region}`, it applies to fetch handlers, not RPC
methods, crons, queues or Durable Objects.)

What it costs or risks:

- **The far hop moves, it does not vanish.** A caller far from Singapore
  still pays one round trip to the placed worker per binding call that misses
  api-edge's caches (identity's bearer resolution, the two-factor gate,
  deploy-core). Warm reads cross once (api-edge → deploy-core).
- **Stage and prod share the region**, and the hint is top-level, so every
  environment inherits it; `tests/platform-limits/src/placement.test.ts` fails
  if the Supabase region changes without the hints, if an environment
  overrides one, or if api-edge is placed.
- **Isolates near the database are shared by every caller**, which helps the
  per-isolate caches (DP-Q, DP-276): all of a member's reads land in the same
  few data centres.
- **policy-worker is not placed** (no database); called from a placed worker it
  runs where its caller runs.
- **To check on stage**: the `cf-placement` response header of a placed
  worker is not visible through api-edge; compare `dc_db_connect` and
  `dc_db_tx_q` (DP-274) before and after the deploy — they should drop to a few
  milliseconds — and `edge_downstream` should grow by about one round trip
  from the caller's colo to Singapore, less than it saves.

## DP-S — The Workflow classes behind thin entrypoints (RISK, accepted; DP-277; to be checked on stage)

To keep deploy-core-worker's start-up small, the classes bound as
SERVER_INSTALL_WORKFLOW and DEPLOYMENT_WORKFLOW are now entrypoints
(`workflow-entrypoints.ts`) that import the real class on a run and call its
`run` on an object of the real class's prototype carrying the instance's `env`
and `ctx`. The real classes use nothing of their instance but `env`, `ctx` and
their own methods today; a future change that relies on another instance
field the runtime sets would not see it. Only the installation Workflow's
delegation is covered by a test (the deployment Workflow's modules reach
`@cloudflare/containers`, which jest cannot load). **To check on stage:**
validate a server (an installation instance) and deploy an application (a
deployment instance) after the deploy.
