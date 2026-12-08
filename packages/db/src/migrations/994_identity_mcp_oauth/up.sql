-- 994_identity_mcp_oauth
-- MCP OAuth (freeploy-mcp-oauth): MCP clients such as Claude connect to /mcp by
-- signing in in a browser instead of pasting an API token. The flow is OAuth 2.1
-- with PKCE (S256) and dynamic client registration (RFC 7591), as Orun Cloud's MCP
-- connection works.
--
--   mcp_oauth_clients  registered clients ("dcr_<hex>"), public (no secret); a
--                      client unused for 30 days expires.
--   mcp_oauth_codes    authorization codes: the SHA-256 of the code, the PKCE
--                      challenge, and what the user approved (team, abilities).
--                      Single use, short-lived.
--   mcp_oauth_grants   a connection: one approved client for one user and team.
--                      It is backed by an API token row (identity.api_keys,
--                      migration 720) that carries the team and the abilities, so
--                      /mcp checks a connection exactly as it checks a token.
--                      The access and refresh tokens are stored as SHA-256 hashes;
--                      the refresh token rotates on each use and the one it
--                      replaced is kept to detect replay.
-- Bounded context: identity

CREATE TABLE IF NOT EXISTS identity.mcp_oauth_clients (
  client_id     TEXT PRIMARY KEY CHECK (client_id LIKE 'dcr\_%'),
  client_name   TEXT NOT NULL,
  redirect_uris JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  expires_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS identity.mcp_oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  client_name    TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  user_id        UUID NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  org_id         UUID NOT NULL,
  abilities      TEXT[] NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ,
  grant_id       UUID
);

CREATE TABLE IF NOT EXISTS identity.mcp_oauth_grants (
  id                    UUID PRIMARY KEY,
  api_key_id            UUID NOT NULL REFERENCES identity.api_keys(id) ON DELETE CASCADE,
  client_id             TEXT NOT NULL,
  client_name           TEXT NOT NULL,
  user_id               UUID NOT NULL REFERENCES identity.users(id) ON DELETE CASCADE,
  org_id                UUID NOT NULL,
  access_hash           TEXT NOT NULL UNIQUE,
  access_expires_at     TIMESTAMPTZ NOT NULL,
  refresh_hash          TEXT NOT NULL UNIQUE,
  previous_refresh_hash TEXT,
  refresh_expires_at    TIMESTAMPTZ NOT NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at          TIMESTAMPTZ,
  revoked_at            TIMESTAMPTZ
);

-- A user's connections, newest first (Keys & Tokens → MCP connections).
CREATE INDEX IF NOT EXISTS mcp_oauth_grants_user_idx ON identity.mcp_oauth_grants (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS mcp_oauth_grants_previous_refresh_idx ON identity.mcp_oauth_grants (previous_refresh_hash) WHERE previous_refresh_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS mcp_oauth_codes_expires_idx ON identity.mcp_oauth_codes (expires_at);
CREATE INDEX IF NOT EXISTS mcp_oauth_clients_expires_idx ON identity.mcp_oauth_clients (expires_at);
