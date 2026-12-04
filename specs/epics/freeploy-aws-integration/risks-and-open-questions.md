# freeploy-aws-integration — risks and open questions

States as in the parity epic: **RISK**, **RESOLVED**, **ACCEPTED**, **OPEN**.

## AW-A — The issuer URL is forever (RISK, mitigated)

Every connected account's role names the issuer URL. Moving it breaks every
connection at once. Mitigation: the issuer is on `api.freeploy.io` (not
`workers.dev`), under its own path (`/aws-oidc`), served by api-edge with no
dependency on the console; a change of domain would serve the old path too
until every connection has moved.

## AW-B — The signing key is the keys to every connected account (RISK, mitigated)

Whoever holds `AWS_OIDC_SIGNING_KEY` can mint a token for any org's `sub`.
Mitigation: it lives only in identity-worker's secrets; tokens are minted only
for the org of the authenticated request (the facade's org guard) and logged;
rotation is two keys in the JWKS; the customer's role grants only tagged-EC2
actions, not IAM or data access. A key leak is an incident: rotate, then the
old `kid` leaves the JWKS within one token lifetime (5 minutes).

## AW-C — SSH from Cloudflare to EC2 (OPEN, measured in AW2)

Containers have no fixed egress address. "Open" ingress on 22 is what every
other Freeploy-made server has. Cloudflare's published ranges and the tunnel
mode are narrower; each is offered only once stage shows the executor
reaching an instance through it. Owner decision wanted on the default if
"Cloudflare ranges" proves reliable.

## AW-D — Orphaned, billed resources (RISK, mitigated)

A crash between `RunInstances` and storing the server, or a delete that
fails half-way, leaves an instance, a volume, an address or a group that the
team pays for. Mitigation: everything is tagged at creation (the IAM policy
refuses untagged creates), the Workflow's steps are retried and cleaned up,
and the reconcile lists managed resources with no server row on the
connection's page.

## AW-E — Public IPv4 is billed (ACCEPTED)

AWS charges for every public IPv4 address (in use or not). The form says
so beside the Elastic IP choice; IPv6-only servers are out of scope until the
executor and the proxy are checked on IPv6-only hosts.

## AW-F — No AWS SDK (ACCEPTED)

Freeploy signs requests itself (SigV4 on WebCrypto) and speaks EC2's Query
API. Fewer moving parts in a Worker, at the cost of owning ~10 request
shapes. Tested against AWS's SigV4 vectors and recorded answers.

## AW-G — Not part of Coolify parity (ACCEPTED)

Coolify has no AWS provider, so nothing here is measured against the
reference. The parity rule that matters is the negative one: `/api/v1`
answers, `cloud_provider_tokens` and the `servers` columns stay exactly
Coolify's. The parity job's API and DOM gates must stay green with an AWS
server present.

## AW-H — The test account (OPEN, owner)

Stage needs one AWS account connected through the product. Who owns it and
its budget alarm is the owner's call (`WAITING.md`).
