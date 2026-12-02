-- 770_deploy_private_key_rotations
-- The state of a private key's rotation (freeploy-coolify-parity DP4, DP-170).
-- Derived from coollabsio/coolify@91b7e3e:app/Livewire/Security/PrivateKey/Rotate.php and
-- app/Jobs/{RotatePrivateKeyJob,RemoveRotatedAuthorizedKeyJob}.php (Apache-2.0), modified.
--
-- Coolify keeps a rotation's state in its cache for a day (RotatePrivateKeyJob::cacheKey(), RESULT_TTL_SECONDS):
-- its status (running, finished, failed), when it started, the new key, and one result per server. deploy-core-worker
-- has no shared cache, so each rotation's state is one row here, by the org and the old key's uuid, with the end of
-- its day: a row past expires_at reads as no state.
--
-- A row belongs to the org of the key and is confined to it by the same forced row-level security as every deploy
-- table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.private_key_rotations (
  org_id           UUID         NOT NULL,
  private_key_uuid VARCHAR(255) NOT NULL,
  state            JSONB        NOT NULL,
  expires_at       TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (org_id, private_key_uuid)
);
COMMENT ON TABLE deploy.private_key_rotations IS 'A private key''s rotation (Rotate, RotatePrivateKeyJob): Coolify''s cache entry private-key-rotation:{uuid}, one row per org and old key.';
COMMENT ON COLUMN deploy.private_key_rotations.expires_at IS 'The end of the cache entry''s day (RESULT_TTL_SECONDS).';

ALTER TABLE deploy.private_key_rotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.private_key_rotations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.private_key_rotations;
CREATE POLICY tenant_isolation ON deploy.private_key_rotations USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.private_key_rotations TO deploy_app;
