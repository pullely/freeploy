-- 995_billing_free_plan_two_teams
--
-- The free plan allows two teams: feature.multi_org on and limit.organizations 2, as billing-worker's plan
-- catalog (apps/billing-worker/src/plan-catalog.ts) now says. Plan assignment writes these rows only when a plan
-- is assigned, so this brings every org already on the free plan up to the new values.
--
-- It never lowers a value, leaves override rows alone, and changes nothing when run again.

INSERT INTO billing.entitlements
  (id, org_id, subscription_id, entitlement_key, value_type, enabled, limit_value, source, metadata, created_at, updated_at)
SELECT gen_random_uuid()::text, s.org_id, s.id, k.entitlement_key, k.value_type, TRUE, k.limit_value, 'plan', NULL, now(), now()
  FROM billing.subscriptions s
 CROSS JOIN (VALUES
   ('feature.multi_org',   'boolean',  NULL::bigint),
   ('limit.organizations', 'quantity', 2::bigint)
 ) AS k(entitlement_key, value_type, limit_value)
 WHERE s.plan_id = 'plan_free'
   AND s.status = 'active'
ON CONFLICT (org_id, entitlement_key) DO UPDATE SET
  enabled     = TRUE,
  limit_value = CASE
                  WHEN billing.entitlements.entitlement_key = 'limit.organizations'
                       AND billing.entitlements.limit_value IS NOT NULL
                    THEN GREATEST(billing.entitlements.limit_value, 2)
                  ELSE billing.entitlements.limit_value
                END,
  updated_at  = now()
WHERE billing.entitlements.source = 'plan'
  AND (billing.entitlements.enabled = FALSE
       OR (billing.entitlements.entitlement_key = 'limit.organizations'
           AND billing.entitlements.limit_value IS NOT NULL
           AND billing.entitlements.limit_value < 2));
