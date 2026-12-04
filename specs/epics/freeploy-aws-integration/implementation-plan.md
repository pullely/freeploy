# freeploy-aws-integration — implementation plan

Milestones land in order, one in flight at a time; each task is one pull
request with an `Orun-Task: <KEY>` trailer, merged when CI's `plan` and the
scoped suites are green. Task contract templates are in [`tasks/`](tasks/),
attached to the Orunbase tasks at creation and copied to
`tasks/<KEY>.TaskContract.yaml` once the key is issued.

A test AWS account for stage (an owner-provided account, connected through
the product itself) is needed from AW1 on; until it exists, those tasks verify
against recorded answers and say so (`WAITING.md`).

## AW0 — the spec

This doc set and the Orunbase records: epic `freeploy-aws-integration`,
milestones AW0–AW4, one task per contract template.

**Done when**
- the epic, its five milestones and its tasks read in Orunbase

## AW1 — the connection

1. **aw1-oidc-issuer**: identity-worker's signing key and token endpoint
   (`/v1/internal/aws-oidc/token`), api-edge's discovery document and JWKS,
   key rotation with two keys.
2. **aw1-connections**: `deploy.aws_connections` (migration, RLS,
   `packages/db` queries), deploy-core-worker's `aws/sts.ts`, `aws/sigv4.ts`
   (with AWS's SigV4 test vectors), verify; the facade routes; audit.
3. **aw1-console**: the CloudFormation template and the quick-create link,
   the Terraform snippet, Integrations → AWS (connect, verify, rename,
   disconnect), permission checks as cloud tokens have.

**Done when**
- an STS answer recorded from a real account is accepted by the client tests, and SigV4 passes AWS's vectors
- on stage, the quick-create link makes the role in a test account, and Verify shows its regions
- a token whose `sub` is another org's uuid is refused by AWS (the trust policy works), shown by a test against the real account

## AW2 — EC2 servers

1. **aw2-catalog**: regions, instance type offerings, the Ubuntu AMIs from
   SSM, VPCs and subnets, cached per connection and region.
2. **aw2-provision**: the "aws-create" Workflow (key pair, security group,
   `RunInstances`, wait, Elastic IP, `deploy.aws_servers`, the cleanup on
   failure), then DP-160's cloud validation.
3. **aw2-console**: New server → AWS, the SSH ingress choice (open by
   default; Cloudflare ranges once measured), the progress shown as the
   other cloud providers show it.

**Done when**
- on stage, a server created on AWS is validated, gets Docker and the proxy, and deploys a fixture application
- a forced failure after `RunInstances` leaves no instance, group, key pair or address behind
- `/api/v1/servers` answers for that server are byte-equal in shape to any other server's

## AW3 — lifecycle

1. **aw3-actions**: the server page's AWS panel; start, stop, reboot,
   change type; terminate on server delete with the address, group and key
   pair released.
2. **aw3-reconcile**: the hourly reconcile per connection; drift shown on the
   server page and audited; the Cloudflare-ranges ingress refreshed.

**Done when**
- on stage, a type change and a stop/start keep the server working (with an Elastic IP)
- deleting the server leaves nothing tagged `freeploy:server=<uuid>` in the account
- an instance stopped in the AWS console shows as stopped on the server page within the hour

## AW4 — ECR, docs, prod

1. **aw4-ecr**: registry logins through a connection, a token fetched before each pull, the same `docker login` command.
2. **aw4-docs-prod**: the docs (connecting, what is created, what it costs,
   removing the role), `ai/context/operations.md` (the signing key and its
   rotation), prod smoke.

**Done when**
- a private ECR image deploys on prod with no pasted token
- the docs are live and the epic reads done in Orunbase
