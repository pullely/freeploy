-- 993_deploy_server_swap_settings
-- A server's swap settings (freeploy-coolify-parity DP4, DP-333). Freeploy-only: Coolify creates no swap. Since DP-307
-- the Docker installation gives a server without swap a swap file (servers/install.ts, ensureSwapCommand()); this row
-- lets a server opt out of that (swap_on_install false) and sets the size of the swap file, both for the installation
-- and for Server → Advanced's "Create swap now", which runs the same script on an installed server. No row: the
-- defaults (swap on install, the size from the server's memory, at most 2 GB).
--
-- One row per server and org. Confined to the org by the same forced row-level security as every deploy table. A
-- Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db). Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.server_swap_settings (
  org_id          UUID        NOT NULL,
  server_id       BIGINT      NOT NULL,
  swap_on_install BOOLEAN     NOT NULL DEFAULT true,
  swap_size_mb    INT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, server_id)
);
COMMENT ON TABLE deploy.server_swap_settings IS 'A server''s swap settings: whether the Docker installation creates a swap file, and its size.';
COMMENT ON COLUMN deploy.server_swap_settings.swap_on_install IS 'The Docker installation creates a swap file where the server has no swap (DP-307); false opts out.';
COMMENT ON COLUMN deploy.server_swap_settings.swap_size_mb IS 'The swap file''s size in MB; NULL: the server''s memory, at most 2048.';

ALTER TABLE deploy.server_swap_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.server_swap_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.server_swap_settings;
CREATE POLICY tenant_isolation ON deploy.server_swap_settings USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.server_swap_settings TO deploy_app;
