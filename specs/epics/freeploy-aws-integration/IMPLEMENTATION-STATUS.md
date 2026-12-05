# freeploy-aws-integration (AW) — Implementation status

As-built ≠ intent. This file records what actually shipped, and every place
the code departed from `design.md`.

| Milestone | State | PR |
|---|---|---|
| AW0 — the spec | In progress: the doc set; the Orunbase records are created from `tasks/` | |
| AW1 — the connection | Planned | |
| AW2 — EC2 servers | Planned | |
| AW3 — lifecycle | Planned | |
| AW4 — ECR, docs, prod | Planned | |

**What Freeploy already has.** Cloud servers from a provider token on Hetzner,
DigitalOcean, Vultr and Hostinger (DP-93, DP-110, DP-118), validated and
installed by the server Workflow (DP-160); the `aws` registry login with a
pasted ECR token; S3 backup storage; the CloudWatch log drain. Nothing reaches
EC2.
