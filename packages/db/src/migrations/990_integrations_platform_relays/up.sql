-- 990_integrations_platform_relays
-- The Freeploy GitHub App's relays to deploy-core-worker, made durable (freeploy-coolify-parity DP6, DP-271).
--
-- Context: integrations
-- A push, pull_request or workflow_job delivery that integrations-worker's ingress routes to an org's active
-- connection is relayed by api-edge to deploy-core-worker (DP-247). GitHub already has integrations-worker's 202 by
-- then and never redelivers on its own, so a relay that deploy-core fails (5xx, or the binding throws) was lost. Each
-- such inbox row now carries its relay: the route (org, connection, installation), the outcome of every attempt, and
-- when the next one is due. api-edge reports the first attempt's outcome; deploy-core-worker's cron pulls the due
-- ones over its INTEGRATIONS_WORKER binding, runs them and reports back (no binding from integrations-worker to
-- deploy-core-worker). deploy-core-worker keys its processing on the delivery id
-- (991_deploy_platform_github_deliveries), so a retry never deploys twice.
--
--   relay_status   NULL = not a relayed delivery; 'pending' = due at relay_next_attempt_at (also the lease of the
--                  attempt in flight); 'relayed' = deploy-core answered below 500; 'failed' = attempts spent — the
--                  operator's list, and what a replay of the delivery queues again.
--
-- Additive + idempotent: ADD COLUMN IF NOT EXISTS; no payload is copied (the inbox row's payload is the relay's body).

ALTER TABLE integrations.inbound_deliveries
  ADD COLUMN IF NOT EXISTS relay_status          TEXT,
  ADD COLUMN IF NOT EXISTS relay_org_id          UUID,
  ADD COLUMN IF NOT EXISTS relay_connection_id   UUID,
  ADD COLUMN IF NOT EXISTS relay_installation_id BIGINT,
  ADD COLUMN IF NOT EXISTS relay_attempts        INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS relay_next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS relay_last_status     INT,
  ADD COLUMN IF NOT EXISTS relay_last_error      TEXT,
  ADD COLUMN IF NOT EXISTS relayed_at            TIMESTAMPTZ;

ALTER TABLE integrations.inbound_deliveries DROP CONSTRAINT IF EXISTS inbound_deliveries_relay_status_check;
ALTER TABLE integrations.inbound_deliveries
  ADD CONSTRAINT inbound_deliveries_relay_status_check
  CHECK (relay_status IS NULL OR relay_status IN ('pending', 'relayed', 'failed'));

COMMENT ON COLUMN integrations.inbound_deliveries.relay_status IS
  'DP-271: the relay to deploy-core-worker — NULL (not relayed), pending, relayed, failed (attempts spent).';
COMMENT ON COLUMN integrations.inbound_deliveries.relay_last_error IS
  'DP-271: a safe summary of the last failed attempt (HTTP status or binding error); never a body.';

-- The retry sweep's scan: pending relays by due time.
CREATE INDEX IF NOT EXISTS idx_integrations_inbound_deliveries_relay_due
  ON integrations.inbound_deliveries (relay_next_attempt_at)
  WHERE relay_status = 'pending';
-- The operator's list: failed relays, newest first.
CREATE INDEX IF NOT EXISTS idx_integrations_inbound_deliveries_relay_failed
  ON integrations.inbound_deliveries (received_at DESC, id DESC)
  WHERE relay_status = 'failed';
