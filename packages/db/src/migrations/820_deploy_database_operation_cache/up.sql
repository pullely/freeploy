-- 820_deploy_database_operation_cache
-- The reservation between a database's starts, restarts, imports and backups, and the staged import uploads
-- (freeploy-coolify-parity DP4, DP-196).
-- Derived from coollabsio/coolify@91b7e3e:app/Support/DatabaseOperationReservation.php (key, acquire, isHeldByOther,
-- renew, release, TTL_SECONDS), app/Actions/Database/StartDatabaseImport.php (lockKey) and
-- app/Console/Commands/CleanupDatabaseImportUploads.php (MAX_AGE_HOURS) (Apache-2.0), modified.
--
-- Coolify keeps these in its cache: the reservation of a database for one start, restart or import
-- (Cache::add("database-operation-pending:{uuid}", $token, TTL): SET NX, so only one request holds it), and the import
-- lock of a database (Cache::lock("database-import:{uuid}")) under which CleanupDatabaseImportUploads deletes an upload
-- that was not imported within a day. deploy-core-worker has no shared cache, so each entry is one row here by its
-- Coolify cache key, with its owner token and expiry: a row past expires_at reads as no entry. The reservation is a
-- lease: taken by an insert that only succeeds over no row or an expired one (ON CONFLICT … WHERE expires_at <= now()),
-- renewed and released only by its token's holder, freed by its expiry when an instance dies holding it. An upload
-- staged on a server (database-import-upload:{db uuid}/{upload id}) is one row too, so the hourly cleanup knows which
-- server holds it and when it was last written.
--
-- A row belongs to the org of the database and is confined to it by the same forced row-level security as every deploy
-- table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.database_operation_cache (
  org_id     UUID         NOT NULL,
  key        VARCHAR(255) NOT NULL,
  value      JSONB        NOT NULL,
  expires_at TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (key)
);
CREATE INDEX IF NOT EXISTS database_operation_cache_org_id_idx ON deploy.database_operation_cache (org_id);
CREATE INDEX IF NOT EXISTS database_operation_cache_expires_at_idx ON deploy.database_operation_cache (expires_at);
COMMENT ON TABLE deploy.database_operation_cache IS 'A database''s operation reservation (DatabaseOperationReservation: one start, restart or import at a time, a backup skipped meanwhile) and its staged import uploads (CleanupDatabaseImportUploads): one row per Coolify cache key with its owner token and expiry.';
COMMENT ON COLUMN deploy.database_operation_cache.expires_at IS 'The end of the entry (its cache TTL); a row past it reads as no entry.';

ALTER TABLE deploy.database_operation_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.database_operation_cache FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.database_operation_cache;
CREATE POLICY tenant_isolation ON deploy.database_operation_cache USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.database_operation_cache TO deploy_app;
