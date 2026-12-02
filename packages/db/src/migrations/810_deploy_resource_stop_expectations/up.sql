-- 810_deploy_resource_stop_expectations
-- A stop that Freeploy starts itself, so that it sends no "resource stopped" notification (freeploy-coolify-parity DP9,
-- DP-202). Derived from coollabsio/coolify@91b7e3e:app/Jobs/NotifyResourceStoppedJob.php (expectStop, stopIsExpected,
-- expectedStopKey, EXPECTED_STOP_SECONDS) (Apache-2.0), modified.
--
-- Coolify keeps this in its cache: NotifyResourceStoppedJob::expectStop($resource, $stopTimeoutSeconds) puts
-- "resource-stop-expected:{morph class}:{id}" for the stop timeout plus 300 seconds before StopApplication, StopDatabase,
-- RestartDatabase, StartService and StopService stop or recreate the containers, and a status check that finds the
-- resource exited sends StatusChanged only when no such entry is there. deploy-core-worker has no shared cache, so each
-- entry is one row here by the resource's morph class and id, with its expiry: a row past expires_at reads as no entry.
--
-- A row belongs to the org of the resource and is confined to it by the same forced row-level security as every deploy
-- table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.resource_stop_expectations (
  org_id        UUID         NOT NULL,
  resource_type VARCHAR(255) NOT NULL,
  resource_id   BIGINT       NOT NULL,
  expires_at    TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (org_id, resource_type, resource_id)
);
COMMENT ON TABLE deploy.resource_stop_expectations IS 'NotifyResourceStoppedJob::expectStop(): a stop Freeploy starts itself, one row per resource (its morph class and id), so that a status check sends no StatusChanged for it until expires_at.';
COMMENT ON COLUMN deploy.resource_stop_expectations.expires_at IS 'The stop timeout plus 300 seconds after the stop started (the cache TTL); a row past it reads as no entry.';

ALTER TABLE deploy.resource_stop_expectations ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.resource_stop_expectations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.resource_stop_expectations;
CREATE POLICY tenant_isolation ON deploy.resource_stop_expectations USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.resource_stop_expectations TO deploy_app;
