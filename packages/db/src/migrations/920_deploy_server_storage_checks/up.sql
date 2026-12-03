-- 920_deploy_server_storage_checks
-- The disk usage a server's Sentinel pushed (freeploy-coolify-parity DP4, DP-233). Derived from
-- coollabsio/coolify@91b7e3e:app/Jobs/PushServerUpdateJob.php (handle: the storage-check:{server_id} and
-- storage-high:{server_id} cache entries) (Apache-2.0), modified.
--
-- PushServerUpdateJob dispatches ServerStorageCheckJob only when the pushed root filesystem usage is at or above the
-- server's notification threshold and differs from the last one it dispatched for (Cache::put("storage-check:{id}",
-- …, 600)), and marks the high usage (Cache::forever("storage-high:{id}")) so that the HighDiskUsage throttle is released
-- once when the usage recovers. deploy-core-worker has no shared cache, so the two entries are one row per server:
-- last_percentage with its expiry (a row past last_percentage_expires_at reads as no entry) and high_usage.
--
-- A row belongs to the org of the server and is confined to it by the same forced row-level security as every deploy
-- table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.server_storage_checks (
  org_id                     UUID        NOT NULL,
  server_id                  BIGINT      NOT NULL,
  last_percentage            VARCHAR(64),
  last_percentage_expires_at TIMESTAMPTZ,
  high_usage                 BOOLEAN     NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, server_id)
);
COMMENT ON TABLE deploy.server_storage_checks IS 'Coolify''s cache entries storage-check:{server_id} and storage-high:{server_id} (PushServerUpdateJob): the pushed disk usage last checked, and whether it was high.';
COMMENT ON COLUMN deploy.server_storage_checks.last_percentage IS 'The used percentage ServerStorageCheckJob last ran for, as PHP''s (string) cast writes it.';
COMMENT ON COLUMN deploy.server_storage_checks.last_percentage_expires_at IS 'Ten minutes after it was put (the cache TTL); a row past it reads as no entry.';
COMMENT ON COLUMN deploy.server_storage_checks.high_usage IS 'storage-high:{server_id}: set while the usage was at or above the threshold, pulled once when it recovers.';

ALTER TABLE deploy.server_storage_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.server_storage_checks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.server_storage_checks;
CREATE POLICY tenant_isolation ON deploy.server_storage_checks USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.server_storage_checks TO deploy_app;
