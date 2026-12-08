# freeploy-mcp-oauth (MO) — Implementation status

MCP clients (Claude, Claude Code, Cursor, VS Code, ChatGPT) connect to Freeploy's `/mcp` by signing in in a browser,
the way Orun Cloud's MCP connection works, instead of pasting an API token. Coolify's `/mcp` takes bearer tokens only,
so this is a Freeploy addition on top of the Coolify port (freeploy-mcp-server). API tokens still work as before.

| Milestone | State | PR |
|---|---|---|
| MO1 — the OAuth server | This PR | |
| MO2 — the console: consent page, sign-in return, MCP connections page | Planned | |
| MO3 — freeploy.io: "Dashboard" when signed in | Planned | |

## MO1 — as built

**Discovery** (api-edge, `src/mcp/oauth.ts`), any origin, no credentials:
- `GET /.well-known/oauth-protected-resource[/mcp]` (RFC 9728): `{resource: <edge>/mcp, authorization_servers: [<edge>], bearer_methods_supported: ["header"]}`.
- `GET /.well-known/oauth-authorization-server[/mcp]` (RFC 8414). The authorization endpoint is the console's
  `/oauth/authorize`, and the token and registration endpoints are the edge's. Only PKCE S256 and public clients
  (`token_endpoint_auth_methods_supported: ["none"]`) are supported. `scopes_supported` is left out, because a
  connection's abilities are chosen on the consent page.
- `/mcp`'s 401 now carries `resource_metadata="<edge>/.well-known/oauth-protected-resource/mcp"` in `WWW-Authenticate`.

**Registration** (`POST /oauth/register`, RFC 7591; identity-worker `handlers/mcp-oauth.ts`, rules in
`mcp-oauth/rules.ts`):
- Public clients only, with ids of the form `dcr_<32 hex>`.
- `redirect_uris` may be https on claude.ai, claude.com, chatgpt.com or vscode.dev; http on loopback (any port
  matches); or the `cursor:`/`vscode:` schemes.
- A client unused for 30 days expires.

**Consent** (`/v1/mcp-oauth/*`, as the signed-in user):
- The console reads the client (`GET clients/{id}?redirect_uri=`) and posts the user's choice to `POST authorize`:
  the team and the abilities.
- The abilities are validated exactly as the API Tokens page validates a new token for the user's role in that team.
- The answer is a single-use code (`fpmcp_code_…`, stored as a SHA-256 hash, valid for 5 minutes).

**Token** (`POST /oauth/token`, RFC 6749):
- `authorization_code` with PKCE S256. Redeeming the code creates the connection. A replayed code revokes the
  connection it created.
- `refresh_token`: refresh tokens rotate on every use. A rotated-out refresh token that comes back revokes the
  connection.
- Access tokens are `fpmcp_at_…` (8 hours) and refresh tokens are `fpmcp_rt_…` (90 days, sliding). Only their
  SHA-256 hashes are stored.

**A connection is an API token.** Redeeming the code creates an API token row named "MCP: <client>" in the chosen
team, with the chosen abilities, and a grant row (migration `994_identity_mcp_oauth`) holding the access and refresh
hashes.
- `resolveApiToken(…, {mcp: true})` resolves an access token to that API token row. `/mcp` then runs Coolify's
  `api.token.team`, `mcp.team.enabled`, ability and sensitive-data checks unchanged.
- An access token does not authenticate `/api/v1`.
- The token shows on Keys & Tokens → API Tokens. Revoking it there also ends the connection.

**Connections** (`GET /v1/mcp-oauth/connections` and `DELETE /v1/mcp-oauth/connections/{id}`): the user's live
connections, and disconnecting one, which revokes the grant and its API token.

**Tests:**
- `tests/identity-worker/src/mcp-oauth.test.ts`: the rules, registration, consent, PKCE, code expiry and replay,
  refresh rotation and replay, `/mcp` versus `/api/v1`, and connections.
- `tests/api-edge/src/mcp-oauth.test.ts`: discovery, CORS, forwarding, and the session routes.
- `tests/db/src/identity-mcp-oauth.test.ts`: the store against the migration on PGlite.
- `tests/api-edge/src/mcp.test.ts`: the new `WWW-Authenticate`.
