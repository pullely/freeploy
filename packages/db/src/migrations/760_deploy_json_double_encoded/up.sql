-- 760_deploy_json_double_encoded
-- Repairs the json and jsonb values the Workers wrote encoded twice (freeploy-coolify-parity DP4, DP-131).
--
-- Until DP-131 the Workers' Postgres client (postgres.js, @saas/db/hyperdrive) serialized every parameter that
-- Postgres described as json or jsonb with JSON.stringify(), and the callers pass JSON text (JSON.stringify of the
-- value, which PGlite stores as it is). On stage that stored a JSON string holding the text — a server's proxy as
-- "{\"type\":\"TRAEFIK\",…}" (json_typeof 'string') — so the value read back as a string: a server's proxy type and
-- status read as null, and the proxy page and the deployments saw no proxy. The client now sends JSON text as it is.
--
-- This turns each such value of the deploy schema back into the JSON it holds: a json or jsonb column whose value is
-- a JSON string whose text is a JSON object or array. No column of the deploy schema stores a JSON string of that
-- shape on purpose (Coolify's json columns hold objects and arrays). Every row of every org is repaired (the
-- platform's own setting, deploy.is_platform_admin(), for this statement's transaction only). Every statement can
-- run again: a repaired value is no longer a string.
-- Bounded context: deploy

DO $repair$
DECLARE
  c RECORD;
BEGIN
  PERFORM set_config('deploy.platform_admin', 'on', true);
  FOR c IN
    SELECT col.table_name, col.column_name, col.data_type
      FROM information_schema.columns col
      JOIN information_schema.tables t ON t.table_schema = col.table_schema AND t.table_name = col.table_name
     WHERE col.table_schema = 'deploy' AND col.data_type IN ('json', 'jsonb') AND t.table_type = 'BASE TABLE'
     ORDER BY col.table_name, col.column_name
  LOOP
    EXECUTE format(
      'UPDATE deploy.%I SET %I = (%I #>> ''{}'')::%s WHERE %I IS NOT NULL AND %s(%I) = ''string'' AND ltrim(%I #>> ''{}'') ~ ''^[\[{]''',
      c.table_name, c.column_name, c.column_name, c.data_type, c.column_name,
      CASE WHEN c.data_type = 'jsonb' THEN 'jsonb_typeof' ELSE 'json_typeof' END, c.column_name, c.column_name
    );
  END LOOP;
  PERFORM set_config('deploy.platform_admin', '', true);
END
$repair$;
