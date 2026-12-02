-- 840_membership_team_page: the team page's MCP server and two-factor listboxes, and the team avatar.
--
-- Context: membership
-- Epic: freeploy-coolify-parity (DP10, DP-214). Derived from coollabsio/coolify@91b7e3e:
--       database/migrations/2026_06_25_000000_add_is_mcp_server_enabled_to_teams_table.php (default true),
--       2026_10_25_115811_add_is_two_factor_required_to_teams_table.php (default false),
--       2026_10_13_132049_add_avatar_columns_to_teams_table.php and app/Services/TeamAvatarStorageService.php
--       (Apache-2.0), modified. Coolify keeps the avatar on a storage disk; Freeploy has no object storage bound, so
--       the browser-compressed 256 px JPEG is kept here, base64, one per team, as identity.avatars keeps a user's
--       (580_identity_avatars). The build server fallback is migration 730's.
--
-- Additive + idempotent: ADD COLUMN IF NOT EXISTS with Coolify's defaults; CREATE TABLE IF NOT EXISTS.

ALTER TABLE membership.organizations
  ADD COLUMN IF NOT EXISTS is_mcp_server_enabled BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE membership.organizations
  ADD COLUMN IF NOT EXISTS is_two_factor_required BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN membership.organizations.is_mcp_server_enabled IS
  'Coolify teams.is_mcp_server_enabled: whether the team''s API tokens may use the instance MCP endpoint (Freeploy has none yet).';
COMMENT ON COLUMN membership.organizations.is_two_factor_required IS
  'Coolify teams.is_two_factor_required: members without confirmed two-factor authentication must configure it before they use the team (RequireTeamTwoFactor).';

CREATE TABLE IF NOT EXISTS membership.team_avatars (
  org_id        UUID        PRIMARY KEY REFERENCES membership.organizations(id) ON DELETE CASCADE,
  content_type  TEXT        NOT NULL,
  data          TEXT        NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE membership.team_avatars IS
  'Coolify teams.avatar_path (TeamAvatarStorageService::storeTeam): the team avatar, base64, one per team.';
