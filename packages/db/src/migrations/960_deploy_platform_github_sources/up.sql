-- 960_deploy_platform_github_sources
-- The Freeploy GitHub App as a Git source (freeploy-coolify-parity DP6, DP-246). Freeploy-only: Coolify has one
-- GitHub App per team, registered from a manifest; Freeploy also has ONE platform GitHub App, installed on any
-- account or organization, whose connection to an org is integrations-worker's (integrations.connections and
-- integrations.github_installations). Each such connection appears in the org as a deploy.github_apps row (the
-- platform App's id, the installation's id and account, its granted permissions — no private key, no webhook secret),
-- so applications, previews, webhooks and runners use it as they use any GitHub App; this table says which rows they
-- are and which connection each mirrors. The installation token of such a row is minted by integrations-worker, never
-- stored here.
--
-- One row per platform source of an org; a connection backs at most one source of its org. Confined to the org by the
-- same forced row-level security as every deploy table. A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db).
-- Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.platform_github_sources (
  org_id                    UUID        NOT NULL,
  github_app_id             BIGINT      NOT NULL,
  integration_connection_id UUID        NOT NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, github_app_id)
);
COMMENT ON TABLE deploy.platform_github_sources IS 'The deploy.github_apps rows that mirror an org''s connection to the Freeploy GitHub App (integrations-worker), and the connection each mirrors.';
COMMENT ON COLUMN deploy.platform_github_sources.integration_connection_id IS 'integrations.connections.id: the installation token of this source is minted for this connection by integrations-worker.';
CREATE UNIQUE INDEX IF NOT EXISTS platform_github_sources_connection_unique ON deploy.platform_github_sources (org_id, integration_connection_id);

ALTER TABLE deploy.platform_github_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.platform_github_sources FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.platform_github_sources;
CREATE POLICY tenant_isolation ON deploy.platform_github_sources USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.platform_github_sources TO deploy_app;
