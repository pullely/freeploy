# freeploy-mcp-oauth (MO) — Implementation status

MCP clients (Claude, Claude Code, Cursor, VS Code, ChatGPT) connect to Freeploy's `/mcp` by signing in in a browser,
the way Orun Cloud's MCP connection works, instead of pasting an API token. Coolify's `/mcp` takes bearer tokens only,
so this is a Freeploy addition on top of the Coolify port (freeploy-mcp-server). API tokens still work as before.

| Milestone | State | PR |
|---|---|---|
| MO1 — the OAuth server | Done | see below |
| MO2 — the console: consent page, sign-in return, MCP connections page | Done | see below |
| MO3 — freeploy.io: "Dashboard" when signed in | Done | see below |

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

## MO2: the console

**The consent page** (`/oauth/authorize`, `pages/McpAuthorize.tsx`, rules in `lib/mcp-oauth.ts`):
- The authorization-server metadata names this page as its `authorization_endpoint`.
- A request without `client_id` or `redirect_uri` is shown as an error. So is an unregistered client, or a redirect
  URI the client did not register. None of these is ever redirected.
- After the client and redirect URI check out, a wrong `response_type` or a missing or non-S256 PKCE challenge goes
  back to the client as an RFC 6749 error.
- A signed-out visitor is sent to `/login` and returns here afterwards.
- The page shows:
  - the client's self-asserted name, marked unverified, and where the answer will go;
  - the signed-in account;
  - a team picker, defaulting to the current team;
  - the abilities. Read is the default. The others are limited by the team role, using the API Tokens page's
    `canUse*` flags and `togglePermission`.
- Allow posts `/v1/mcp-oauth/authorize` and sends the browser to `redirect_uri?code=…&state=…`.
- Deny sends `error=access_denied`.

**Returning after sign-in** (`lib/return-to.ts`):
- Password, passkey, two-factor, provider sign-in and registration all finish at the kept path, else at `/`.
- Only a same-origin path is kept.
- `/login` while signed in goes on to the kept path, else to the dashboard.

**MCP Connections** (`/security/mcp-connections`, `pages/McpConnections.tsx`):
- The page is under Keys & Tokens in the sidebar and in settings search.
- It shows the MCP server's address, with how to connect a client.
- It lists the user's connections: client, team, abilities, when connected, last used.
- Disconnect revokes the connection and its API token.

**Tests:** `apps/deploy-web/test/mcp-oauth.test.ts`, and the route and sidebar tests.

## MO3: freeploy.io when signed in

freeploy.io cannot read the console's session, because it is held in app.freeploy.io's localStorage.
- The console leaves a hint cookie on the parent domain: `fp_signed_in=1; Domain=freeploy.io; Secure; SameSite=Lax`,
  for 30 days. It holds no token.
- Only `app.<domain>` sets it, in `signedInHintCookie` in `lib/api.ts`. It is set when you sign in and when a session
  is confirmed, and cleared on sign-out.
- The landing pages' `/session.js` changes Sign in to **Dashboard** and Start for free to **Go to dashboard**, both
  pointing at `https://app.freeploy.io/`. The marketing page is never redirected.

**Tests:** `apps/landing/test/pages.test.mjs` and `apps/deploy-web/test/edge-base.test.ts`.

## MO4: Client ID Metadata Documents

Claude's custom connector registers as "Claude's OAuth client (CIMD)". Its `client_id` is
`https://claude.ai/oauth/mcp-oauth-client-metadata`, a URL to a document that names the client and its redirect URIs
(draft-ietf-oauth-client-id-metadata-document, the MCP authorization spec's preferred registration).

- The authorization-server metadata says `client_id_metadata_document_supported: true`.
- **Which client IDs count:** an https URL with a path. It may not carry credentials, a query, a fragment or dot
  segments, and its host may not be an IP address, localhost or a bare name.
- **Fetching the document** (`fetchMetadataDocument`): never follows redirects, 5 seconds at most, 16 KiB at most,
  never stored.
- **Checking the document** (`checkMetadataDocument`):
  - Its `client_id` must be its own URL.
  - It must be a public client with no secret.
  - Its grant and response types must include `authorization_code` and `code`.
  - Only its redirect URIs that meet `checkRedirectUri` count, so a document can only send codes where a registered
    client could.
  - With no name, the client is named after the host.
- The consent page shows such a client as "Published by <host>" instead of "Unverified application".
- The token endpoint matches the code's stored `client_id` as for any client.
