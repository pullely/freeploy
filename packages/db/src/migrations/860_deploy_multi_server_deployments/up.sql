-- 860_deploy_multi_server_deployments
-- The two cache entries of a deployment to several servers (freeploy-coolify-parity DP4, DP-207). Derived from
-- coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (handleSuccessfulDeployment,
-- sendMultiServerDeploymentNotification) (Apache-2.0), modified.
--
-- After the main deployment of an application with additional destinations queued one deployment for each additional
-- server, Coolify puts "multi-server-deployment-queued:{parent uuid}" in its cache for a day, and the last of those
-- deployments to end adds "multi-server-deployment-notified:{parent uuid}" (Cache::add: only the first one succeeds)
-- before it sends the one notification of them all. deploy-core-worker has no shared cache, and each deployment runs in
-- a Workflow instance of its own, so each entry is one row here by the org, the parent deployment's uuid and the
-- entry's kind, with its expiry: a row past expires_at reads as no entry, and an insert over an expired row succeeds
-- again (ON CONFLICT … WHERE expires_at <= now()).
--
-- A row belongs to the org of the deployment and is confined to it by the same forced row-level security as every
-- deploy table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.multi_server_deployments (
  org_id                 UUID         NOT NULL,
  parent_deployment_uuid VARCHAR(255) NOT NULL,
  kind                   VARCHAR(16)  NOT NULL,
  expires_at             TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (org_id, parent_deployment_uuid, kind)
);
COMMENT ON TABLE deploy.multi_server_deployments IS 'Coolify''s cache entries multi-server-deployment-queued:{uuid} and multi-server-deployment-notified:{uuid} (ApplicationDeploymentJob): the main deployment queued its additional servers'' deployments, and their one notification was sent.';
COMMENT ON COLUMN deploy.multi_server_deployments.kind IS 'queued or notified: which of the two entries.';
COMMENT ON COLUMN deploy.multi_server_deployments.expires_at IS 'A day after the entry was put (the cache TTL); a row past it reads as no entry.';

ALTER TABLE deploy.multi_server_deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.multi_server_deployments FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.multi_server_deployments;
CREATE POLICY tenant_isolation ON deploy.multi_server_deployments USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.multi_server_deployments TO deploy_app;
