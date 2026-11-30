-- 750_deploy_server_validation_limits
-- The counters of the SSH validation rate limit (freeploy-coolify-parity DP4, DP-127).
-- Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (throttleValidation,
-- validationRateLimits, refundValidationAttempt) and
-- database/migrations/2026_10_23_090005_add_server_validation_limits_to_instance_settings_table.php
-- (Apache-2.0), modified.
--
-- Coolify Cloud limits how often SSH validations run, so that users cannot make it try SSH
-- logins on hosts they do not own: Laravel's RateLimiter (the cache) keeps one counter per key
-- with the end of its window; a check, a validation, a new private key or the API's validate
-- counts one attempt, and a connection that works gives it back. Freeploy has no shared cache
-- in deploy-core-worker, so each counter is one row here: Laravel's fixed window (the first hit
-- starts the window; attempts and the window's end are kept until it ends), by the org's key.
--
-- A counter belongs to the org that made the attempt and is confined to it by the same forced
-- row-level security as every deploy table. Coolify's per-IP counter is shared by every team;
-- here it is per org and address (no org can read another org's rows).
--
-- A Freeploy-only table (FREEPLOY_ONLY_TABLES in tests/db): Coolify has no counterpart in its
-- schema. Every statement can run again.
-- Bounded context: deploy

CREATE TABLE IF NOT EXISTS deploy.server_validation_limits (
  org_id       UUID         NOT NULL,
  "key"        VARCHAR(255) NOT NULL,
  attempts     INTEGER      NOT NULL DEFAULT 0,
  available_at TIMESTAMPTZ  NOT NULL,
  PRIMARY KEY (org_id, "key")
);
COMMENT ON TABLE deploy.server_validation_limits IS 'The SSH validation rate limit (Server::throttleValidation): one fixed-window counter per org and key (ip:<address>, team).';
COMMENT ON COLUMN deploy.server_validation_limits.available_at IS 'The end of the counter''s window (RateLimiter::availableIn()).';

ALTER TABLE deploy.server_validation_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE deploy.server_validation_limits FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON deploy.server_validation_limits;
CREATE POLICY tenant_isolation ON deploy.server_validation_limits USING (org_id = deploy.current_org() OR deploy.is_platform_admin()) WITH CHECK (org_id = deploy.current_org() OR deploy.is_platform_admin());
GRANT SELECT, INSERT, UPDATE, DELETE ON deploy.server_validation_limits TO deploy_app;
