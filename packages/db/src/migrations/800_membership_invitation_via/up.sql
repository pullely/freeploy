-- 800_membership_invitation_via: how a team invitation was delivered.
--
-- Context: membership
-- Epic: freeploy-coolify-parity (DP10, DP-200). Derived from coollabsio/coolify@91b7e3e:
--       database/migrations/2023_03_20_112813_create_team_invitations_table.php (team_invitations.via,
--       string, default 'link') and app/Livewire/Team/InviteLink.php (viaLink writes 'link', viaEmail
--       'email') (Apache-2.0), modified. The team page's pending invitations show it as their "Method".
--
-- Additive + idempotent: ADD COLUMN IF NOT EXISTS with Coolify's default, so every existing invitation
-- (all of them made by a link until now) reads as 'link'.

ALTER TABLE membership.organization_invitations
  ADD COLUMN IF NOT EXISTS via TEXT NOT NULL DEFAULT 'link';

ALTER TABLE membership.organization_invitations
  DROP CONSTRAINT IF EXISTS org_invitations_via_check;
ALTER TABLE membership.organization_invitations
  ADD CONSTRAINT org_invitations_via_check CHECK (via IN ('link', 'email'));

COMMENT ON COLUMN membership.organization_invitations.via IS
  'Coolify team_invitations.via: link (InviteLink::viaLink, the link is copied by an admin) or email (InviteLink::viaEmail, the link was sent to the address).';
