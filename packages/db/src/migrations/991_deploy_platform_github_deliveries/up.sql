-- 991_deploy_platform_github_deliveries
-- The Freeploy GitHub App's deliveries deploy-core-worker has acted on (freeploy-coolify-parity DP6, DP-271).
-- Freeploy-only: Coolify receives each delivery once, from GitHub. Here a relayed delivery can arrive again — the
-- retry of a relay whose first answer was lost or failed (990_integrations_platform_relays) — so the delivery is
-- claimed by its id (X-GitHub-Delivery) in the same transaction that queues its deployments, previews and runner
-- demand: a delivery whose row exists was acted on, and its retry does nothing. A failed attempt rolls back with its
-- row, so the retry runs.
--
-- One row per delivery and org; nothing but ids, the event and the answer's status. Confined to the org by the same
-- forced row-level security as every deploy table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db).
-- Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.platform_github_deliveries (
  org_id        UUID        NOT NULL,
  delivery_id   TEXT        NOT NULL,
  event         TEXT        NOT NULL,
  answer_status INT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, delivery_id)
);
COMMENT ON TABLE deploy.platform_github_deliveries IS 'The Freeploy GitHub App deliveries this org acted on, by X-GitHub-Delivery: a relay retried after its first attempt succeeded does nothing.';
CREATE INDEX IF NOT EXISTS platform_github_deliveries_created ON deploy.platform_github_deliveries (created_at);

ALTER TABLE deploy.platform_github_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.platform_github_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.platform_github_deliveries;
CREATE POLICY tenant_isolation ON deploy.platform_github_deliveries USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.platform_github_deliveries TO deploy_app;
