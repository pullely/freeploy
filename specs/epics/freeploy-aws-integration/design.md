# freeploy-aws-integration — design

## 1. The connection

### 1.1 Why web identity, not keys

Three ways a SaaS reaches a customer's AWS account:

| Way | What is stored | Verdict |
|---|---|---|
| The customer's access keys | a long-lived secret per team, in Freeploy's database | rejected: the worst blast radius, and keys outlive the people who made them |
| Cross-account `sts:AssumeRole` with an external ID | Freeploy's own AWS access key, able to assume every customer's role | rejected for now: one Freeploy secret unlocks every connected account, and Freeploy would need an AWS account and a rotation process |
| **`sts:AssumeRoleWithWebIdentity`** against Freeploy's OIDC issuer | a signing key for short JWTs, in Freeploy's secrets; nothing per team | **chosen**: the customer's role trusts the issuer only for `sub = org:<org uuid>`; a token lives 5 minutes, the session it buys 1 hour at most |

`AssumeRoleWithWebIdentity` is an unsigned STS call, so Freeploy needs no AWS
credentials of its own at all.

### 1.2 The issuer

- **Issuer URL**: `https://api.freeploy.io/aws-oidc` (stage:
  `https://api-stage.freeploy.io/aws-oidc`). It must not change once teams have
  created roles that name it, so it is on the custom domain, never on
  `workers.dev`.
- **Documents** (api-edge, public, cacheable):
  `/aws-oidc/.well-known/openid-configuration` (issuer, `jwks_uri`,
  `id_token_signing_alg_values_supported: ["RS256"]`,
  `subject_types_supported: ["public"]`, `response_types_supported: ["id_token"]`)
  and `/aws-oidc/jwks.json`.
- **Signing**: identity-worker holds `AWS_OIDC_SIGNING_KEY` (RSA 2048, PKCS#8,
  set with `orun secrets set`) and the previous key during a rotation; the JWKS
  lists both. deploy-core-worker asks identity-worker for a token over its
  existing `IDENTITY_WORKER` binding: `POST /v1/internal/aws-oidc/token`
  `{orgId}` → `{token}`.
- **Claims**: `iss`, `sub: "org:<org uuid>"`, `aud: "sts.amazonaws.com"`,
  `iat`, `exp` (+300 s), `jti`.

### 1.3 The customer's role

One CloudFormation template, served as a static file by deploy-web
(`/aws/freeploy-access.cfn.yaml`) and opened through a quick-create link
with the org's uuid filled in:

- `AWS::IAM::OIDCProvider` for the issuer URL, client id `sts.amazonaws.com`
  (skipped by a `Condition` when the account already has it).
- `AWS::IAM::Role` `FreeployAccess-<short org id>`, trust policy
  `sts:AssumeRoleWithWebIdentity` with
  `StringEquals { "<issuer host>/aws-oidc:aud": "sts.amazonaws.com", "<issuer host>/aws-oidc:sub": "org:<org uuid>" }`,
  `MaxSessionDuration` 3600.
- An inline policy, least privilege:
  - read: `ec2:Describe*` on `*`, `ssm:GetParameters` on
    `arn:aws:ssm:*::parameter/aws/service/canonical/ubuntu/*`;
  - create: `ec2:RunInstances`, `ec2:CreateSecurityGroup`,
    `ec2:ImportKeyPair`, `ec2:AllocateAddress`, `ec2:CreateTags` with
    `aws:RequestTag/freeploy:managed = true`;
  - change and delete: `ec2:StartInstances`, `StopInstances`,
    `RebootInstances`, `ModifyInstanceAttribute`, `TerminateInstances`,
    `AssociateAddress`, `DisassociateAddress`, `ReleaseAddress`,
    `AuthorizeSecurityGroupIngress`, `RevokeSecurityGroupIngress`,
    `DeleteSecurityGroup`, `DeleteKeyPair` only where
    `ec2:ResourceTag/freeploy:managed = true`;
  - ECR (AW4, optional parameter): `ecr:GetAuthorizationToken`,
    `ecr:BatchGetImage`, `ecr:GetDownloadUrlForLayer`.
- Output: the role ARN, which the team pastes back (or which the page reads
  from the stack through the connection's first call, see 1.4).

Teams that manage IAM in Terraform get the same role as a documented HCL
snippet on the same page.

### 1.4 `deploy.aws_connections`

| Column | |
|---|---|
| `id`, `uuid`, `org_id` | as every deploy table (RLS on `org_id`) |
| `name` | the team's label |
| `role_arn` | `arn:aws:iam::<account>:role/FreeployAccess-…`; validated by shape |
| `account_id` | parsed from the ARN, shown in the console |
| `default_region` | chosen at connect time |
| `status` | `pending` → `verified` → `failing` (last error kept) |
| `last_verified_at`, `last_error` | |
| `created_at`, `updated_at` | |

Verify = assume the role, then `sts:GetCallerIdentity` and
`ec2:DescribeRegions`. A connection is per org; several are allowed (several
accounts). Connections are a team-level object: member roles that cannot
manage servers cannot see them (the same policy check as cloud tokens).

## 2. The AWS client

`apps/deploy-core-worker/src/aws/`:

- `sts.ts`: `AssumeRoleWithWebIdentity` (Query API, unsigned), the
  temporary credentials cached per connection in the isolate until 5 minutes
  before expiry.
- `sigv4.ts`: AWS Signature Version 4 on WebCrypto (HMAC-SHA256, SHA-256),
  tested against AWS's published SigV4 test suite vectors. No AWS SDK: the
  SDK's size and Node shims do not suit a Worker; the request shapes Freeploy
  needs are few.
- `ec2.ts`: the EC2 Query API (`Action=…&Version=2016-11-15`), XML answers
  parsed into typed records, AWS error codes mapped to the console's messages
  (`UnauthorizedOperation`, `InsufficientInstanceCapacity`,
  `InstanceLimitExceeded`, `VcpuLimitExceeded`, `InvalidParameterValue`).
- `ssm.ts`, `ecr.ts`: the two JSON-protocol calls.
- Every call goes through the context's `fetch` (as DP-90's provider clients
  do) so tests serve recorded answers.

## 3. EC2 servers

### 3.1 The form (console, New server → AWS)

Connection, region, name, instance type (a curated list first — `t3`,
`t4g`, `m7i`, `m7g`, `c7i` — then "all offered in this region" from
`DescribeInstanceTypeOfferings`), architecture follows the type, Ubuntu
24.04 or 22.04 (AMI from the public SSM parameter
`/aws/service/canonical/ubuntu/server/<ver>/stable/current/<arch>/hvm/ebs-gp3/ami-id`),
root disk (gp3, 30 GB default), VPC and subnet (the default VPC by default),
Elastic IP (on by default), the private key (one of the team's), an optional
cloud-init script (the existing cloud-init scripts), and the SSH ingress
choice (3.3).

### 3.2 Provisioning (a Workflow, "aws-create")

1. `ImportKeyPair` with the private key's public key (reused when a pair with
   the same fingerprint and the `freeploy:managed` tag exists).
2. `CreateSecurityGroup` `freeploy-<server uuid>` in the VPC; ingress 80 and
   443 from anywhere, 22 per 3.3; tags.
3. `RunInstances` (one, the AMI, type, subnet, the group, the key pair, the
   root volume, user data = the cloud-init script, metadata options
   `HttpTokens=required`), tags on the instance and its volume.
4. Wait for `running` (`DescribeInstances`, bounded backoff, 10 minutes).
5. `AllocateAddress` + `AssociateAddress` when an Elastic IP was asked for.
6. Store the server as DP-110's `storeCloudServer()` stores a cloud server
   (IP, user `ubuntu`, port 22, the private key), plus a `deploy.aws_servers` row.
7. Start the server Workflow's "cloud" validation (DP-160): wait for SSH,
   validate, install Docker and the proxy. Ubuntu's default user is `ubuntu`
   with passwordless sudo, which DP4's non-root support handles.

A failure after step 3 terminates the instance and deletes what was made
(the "never leave an untracked billed resource" rule of DP-110), unless the
server row was already stored, in which case it stays with the error shown on
its page.

### 3.3 SSH reachability

The SSH executor runs on Cloudflare Containers, whose outbound address is
not one fixed IP. Options, offered in the form:

- **Open (default)**: 22 from `0.0.0.0/0` and `::/0`; key-only login (Ubuntu's
  default). This is what a Hetzner, DigitalOcean or Vultr server made by
  Freeploy already has.
- **Cloudflare ranges**: 22 from Cloudflare's published egress ranges
  (`https://www.cloudflare.com/ips-v4` and `-v6`), refreshed by the reconcile
  cron. Narrower; depends on Containers' egress staying inside those ranges,
  to be measured on stage in AW2 before it is offered.
- **Through Cloudflare Tunnel**: no inbound 22 at all; the server joins the
  team's tunnel at cloud-init (the existing server Cloudflare Tunnel feature).
  Offered once AW2 shows the executor reaching a tunnelled server.

### 3.4 `deploy.aws_servers`

`server_id` (unique, FK to `deploy.servers`), `org_id`, `connection_id`,
`region`, `instance_id`, `instance_type`, `ami_id`, `security_group_id`
(when Freeploy made it), `key_pair_name`, `allocation_id` (when Freeploy
made it), `state`, `state_checked_at`. Coolify's `servers` row is unchanged,
so `/api/v1/servers` answers stay byte-equal.

## 4. Lifecycle (AW3)

The server page gains an **AWS** panel (only for servers with an
`aws_servers` row): instance id with a console link, region, type, state,
addresses; **Start**, **Stop**, **Reboot**, **Change type** (stop → modify
`InstanceType` → start; the IP survives only with an Elastic IP, and the form
says so), and **Terminate with the server** on the existing Delete flow
(terminate, wait, release the address, delete the group and the key pair when
no other managed instance uses it). A reconcile cron (hourly, per
connection) reads the tagged instances and marks a server whose instance was
terminated or stopped outside Freeploy; it never starts or deletes anything
by itself.

## 5. ECR (AW4)

`apps/deploy-core-worker/src/registries/logins.ts` has the `aws` login with a
pasted 12-hour token. A new login source, **through an AWS connection**
(connection + registry host), stores no password: before each pull the
deployment Workflow calls `ecr:GetAuthorizationToken` with the connection's
session and runs the same `docker login` command the pasted token runs, so
the command goldens are unchanged.

## 6. API and audit

- Console facade routes on api-edge, Freeploy's conventions (`/v1/orgs/{org}/deploy/aws/...`):
  connections CRUD and verify, catalog reads, server create, lifecycle actions.
  No `/api/v1` route is added or changed.
- Audit lines: `aws.connection.created|verified|deleted`,
  `aws.server.created|started|stopped|rebooted|resized|terminated`,
  `aws.reconcile.drift`, each with the connection and the instance id, never a
  credential.
- Metering: none; the team pays AWS directly.

## 7. Out of scope

- Other AWS compute (ECS, Fargate, Lambda, Lightsail), RDS as a managed
  database, S3 buckets created by Freeploy (S3 backup storage already works
  with keys or any S3-compatible endpoint).
- Spot instances, Auto Scaling groups, load balancers.
- GCP and Azure (the same shape would fit: workload identity federation).
- An MCP tool for AWS (see `freeploy-mcp-server`, parity first).
