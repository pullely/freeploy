-- 790_deploy_image_scan_cache
-- The image scanner's cache entries and the per-server scan lock (freeploy-coolify-parity DP4, DP-181).
-- Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/ScanImage.php (serverLock, progressCacheKey,
-- lastErrorCacheKey), app/Jobs/PrepareImageScannerJob.php (stateCacheKey and its :built-at, :disk-used and
-- :failed-step entries) and app/Livewire/ImageScan/Vulnerabilities.php (scanNow's RateLimiter) (Apache-2.0), modified.
--
-- Coolify keeps these in its cache: the scan lock of a server (Cache::lock("image-scan:{server_id}"), one scan or scanner
-- data change at a time per server, across queue workers), a resource's scan progress and last error, the scanner's
-- preparation state, database build date and disk use, and the "Scan now" rate limit. deploy-core-worker has no shared
-- cache, and a scan runs in a Workflow instance of its own, so each entry is one row here by the org and Coolify's cache
-- key, with its expiry: a row past expires_at reads as no entry. The lock is a lease: taken by an insert that only
-- succeeds over no row or an expired one (ON CONFLICT … WHERE expires_at <= now), released by deleting the row of its
-- owner token, and freed by its expiry (ScanImage::lockTtl()) when an instance dies holding it.
--
-- A row belongs to the org of the server or resource and is confined to it by the same forced row-level security as
-- every deploy table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.image_scan_cache (
  org_id     UUID         NOT NULL,
  key        VARCHAR(255) NOT NULL,
  value      JSONB        NOT NULL,
  expires_at TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (org_id, key)
);
COMMENT ON TABLE deploy.image_scan_cache IS 'The image scanner''s cache entries (ScanImage, PrepareImageScannerJob, Vulnerabilities::scanNow): one row per org and Coolify cache key, the per-server scan lock among them as a lease.';
COMMENT ON COLUMN deploy.image_scan_cache.expires_at IS 'The end of the entry (its cache TTL); a row past it reads as no entry.';

ALTER TABLE deploy.image_scan_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.image_scan_cache FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.image_scan_cache;
CREATE POLICY tenant_isolation ON deploy.image_scan_cache USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.image_scan_cache TO deploy_app;
