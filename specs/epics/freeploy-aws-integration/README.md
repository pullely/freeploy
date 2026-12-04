# Epic: freeploy-aws-integration (AW)

**Freeploy creates servers on Hetzner, DigitalOcean, Vultr and Hostinger
from a provider token, as Coolify does, but a team that runs on AWS has to
launch an EC2 instance by hand, open its ports, attach an address and paste
it into "Add server". This epic connects a team's AWS account to Freeploy
without handing Freeploy a long-lived key: the team creates an IAM role that
trusts Freeploy's own OpenID Connect issuer for that team alone, and Freeploy
assumes it for minutes at a time. With the connection, a team creates EC2
servers from the console (region, instance type, disk, an Elastic IP, a
security group made for it), starts, stops, resizes and terminates them from
the server page, and pulls private images from ECR without pasting a
12-hour token.**

This is a Freeploy feature, not a Coolify port: Coolify at `91b7e3e` has no
AWS provider. It follows the parity epic's rule that Coolify's `/api/v1`
answers stay byte-equal, so AWS lives in its own tables and on Freeploy's own
facade, never in `cloud_provider_tokens` or the `servers` columns Coolify
serialises.

## Status

| Field | Value |
|-------|-------|
| Status | Planned. Spec only; no code yet |
| Cluster | **AW** (AW0–AW4) |
| Owner(s) | `apps/deploy-core-worker` (the AWS client, provisioning, lifecycle) · `apps/identity-worker` (the OIDC issuer's signing key and JWKS) · `apps/api-edge` (the issuer's public documents, the console facade routes) · `apps/deploy-web` (the AWS connection page, the AWS server form, the server page's AWS panel) · `packages/db` (`deploy.aws_connections`, `deploy.aws_servers`) |
| Builds on | DP-110 and DP-160 (a cloud server stored, then validated and installed by the server Workflow), DP-118 (the server's cloud token page), the registry logins (`apps/deploy-core-worker/src/registries/logins.ts`), the private keys (DP4) |
| Changes | Two tables, one OIDC issuer, a SigV4 client in deploy-core-worker, console pages. No new worker and no new service binding |
| Decisions locked | (1) Access is `sts:AssumeRoleWithWebIdentity` against an IAM role that trusts Freeploy's OIDC issuer with `sub = org:<org uuid>`: no AWS secret is stored by Freeploy or by the team. (2) AWS state is in `deploy.aws_connections` and `deploy.aws_servers`, not in Coolify's tables. (3) An AWS server is an ordinary Freeploy server once created: the same validation, installation, SSH executor, proxy and deployments. (4) Everything Freeploy creates in the account is tagged `freeploy:org`, `freeploy:server` and `freeploy:managed=true`, and only tagged resources are ever stopped, changed or deleted |
| Gate | AW1 (the connection) lands before any EC2 call; AW2's first PR provisions one instance on a test account end to end |

## Read order

1. `design.md`: the connection, the IAM role, the AWS client, provisioning, lifecycle, ECR, SSH reachability
2. `implementation-plan.md`: AW0–AW4 and what "done" means for each
3. `risks-and-open-questions.md`
4. `IMPLEMENTATION-STATUS.md`
5. `tasks/`: the task contract templates, attached to the Orunbase tasks when they are minted

## Milestones at a glance

| Milestone | What it lands | Done when |
|---|---|---|
| AW0 — the spec | this doc set; the Orunbase epic, milestones and tasks | the epic and its tasks read in Orunbase |
| AW1 — the connection | the OIDC issuer (discovery, JWKS, signed tokens), `deploy.aws_connections`, the CloudFormation template for the role, the console's Integrations → AWS page (connect, verify, disconnect), audit | a team connects a test AWS account on stage with the quick-create link and Freeploy reads its regions; disconnecting stops every call |
| AW2 — EC2 servers | the catalog (regions, instance types, Ubuntu AMIs, VPCs and subnets), key pair import, the security group, `RunInstances`, the Elastic IP, `deploy.aws_servers`, then the existing validate-and-install Workflow; the console's New server → AWS form | on stage, a server is created on AWS, validated, gets Docker and the proxy, and deploys a fixture application |
| AW3 — lifecycle | the server page's AWS panel: state, type, address; start, stop, reboot, resize, terminate with the server; reconcile against instances changed outside Freeploy | on stage, a resize and a stop/start keep the server working; deleting the server terminates the instance and releases its address and security group |
| AW4 — ECR, docs, prod | "AWS ECR (through the AWS connection)" registry logins minted at pull time; docs and the operations runbook; prod smoke | a private ECR image deploys on prod with no pasted token; the docs say how to connect, what is created and what it costs |
