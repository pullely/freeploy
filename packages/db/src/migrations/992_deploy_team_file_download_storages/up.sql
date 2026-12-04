-- 992_deploy_team_file_download_storages
-- The S3 storage an org's backup downloads go through (freeploy-coolify-parity DP4, DP-326).
-- Coolify has one "file download" storage for the whole instance (instance_settings.file_download_s3_storage_id): the
-- server PUTs the backup to it and the browser downloads it with a presigned link. Freeploy has no instance settings
-- for tenants, so each org picks one of its own S3 storages; without a row, downloads stream through the SSH executor.
--
-- One row per org, the storage's id. Deleting the storage deletes the row (deleteS3Storage()). Confined to the org by
-- the same forced row-level security as every deploy table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db).
-- Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.team_file_download_storages (
  org_id        UUID        NOT NULL PRIMARY KEY,
  s3_storage_id BIGINT      NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE deploy.team_file_download_storages IS 'The S3 storage an org''s backup downloads go through (Coolify''s instance-wide file_download_s3_storage_id, per org); none streams them.';
CREATE INDEX IF NOT EXISTS team_file_download_storages_s3_storage_id ON deploy.team_file_download_storages (s3_storage_id);

ALTER TABLE deploy.team_file_download_storages ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.team_file_download_storages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.team_file_download_storages;
CREATE POLICY tenant_isolation ON deploy.team_file_download_storages USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.team_file_download_storages TO deploy_app;
