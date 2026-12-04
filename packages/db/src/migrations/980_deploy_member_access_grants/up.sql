-- 980_deploy_member_access_grants: a member's access grants and the row-level security that applies them.
--
-- Context: deploy (and one membership column)
-- Epic: freeploy-coolify-parity (DP10, DP-264). Derived from coollabsio/coolify@91b7e3e:
--       database/migrations/2026_10_25_100000_add_access_grants_to_team_members_and_tokens.php (team_user.access only),
--       app/Models/Scopes/VisibleThroughAccessGrants.php and app/Services/Access/AccessGrants.php (Apache-2.0), modified.
--
-- membership.organization_members.access is Coolify's team_user.access: the member's grants as JSON
-- ([{scope, uuid, levels}]), NULL for a member without stored grants (the default, team-wide Read).
--
-- VisibleThroughAccessGrants as row-level security: a RESTRICTIVE policy `access_grants` on the projects, the
-- environments and every resource table (AccessResolver::RESOURCE_MODELS), and on the queued deployments
-- (DeployController::deployments filters them by the applications the actor sees) and the shared variables (a
-- project's or environment's need a grant there; the team's and a server's need the whole team). It hides rows
-- only while `deploy.access` is set — withOrg() sets it, for one transaction, from the request actor's grants when
-- they do not cover the whole team (packages/db/src/deploy/access-grants.ts): the lists of ids and uuids
-- AccessGrants computes (p: visible projects, gp: granted projects, e: visible environments, f: environments whose
-- resources all show, r: granted resources). Without it — owners, admins, team-wide members, jobs — every
-- policy is true and nothing changes. Inserts are not limited (WITH CHECK true), as Coolify's scope limits queries.
--
-- Additive + idempotent: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE FUNCTION, DROP POLICY IF EXISTS + CREATE POLICY.

-- Guarded: a database with the deploy schema only (the deploy suites' fresh schema) has no membership tables.
DO $do$
BEGIN
  IF to_regclass('membership.organization_members') IS NOT NULL THEN
    ALTER TABLE membership.organization_members ADD COLUMN IF NOT EXISTS access JSONB;
    COMMENT ON COLUMN membership.organization_members.access IS
      'Coolify team_user.access: the member''s access grants [{scope, uuid, levels}]; NULL = the default grants (team-wide read). Owners and admins are never limited.';
  END IF;
END
$do$;

CREATE OR REPLACE FUNCTION deploy.access_limited() RETURNS boolean LANGUAGE sql STABLE AS
$fn$ SELECT coalesce(current_setting('deploy.access', true), '') <> '' $fn$;

CREATE OR REPLACE FUNCTION deploy.access_ids(key text) RETURNS bigint[] LANGUAGE sql STABLE AS
$fn$ SELECT coalesce(array_agg(v::bigint), '{}'::bigint[])
     FROM jsonb_array_elements_text(coalesce(nullif(current_setting('deploy.access', true), ''), '{}')::jsonb -> key) AS v $fn$;

CREATE OR REPLACE FUNCTION deploy.access_uuids(key text) RETURNS text[] LANGUAGE sql STABLE AS
$fn$ SELECT coalesce(array_agg(v), '{}'::text[])
     FROM jsonb_array_elements_text(coalesce(nullif(current_setting('deploy.access', true), ''), '{}')::jsonb -> key) AS v $fn$;

DROP POLICY IF EXISTS access_grants ON deploy.projects;
CREATE POLICY access_grants ON deploy.projects AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR id = ANY (deploy.access_ids('p'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.environments;
CREATE POLICY access_grants ON deploy.environments AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR id = ANY (deploy.access_ids('e'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.applications;
CREATE POLICY access_grants ON deploy.applications AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.services;
CREATE POLICY access_grants ON deploy.services AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_postgresqls;
CREATE POLICY access_grants ON deploy.standalone_postgresqls AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_mysqls;
CREATE POLICY access_grants ON deploy.standalone_mysqls AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_mariadbs;
CREATE POLICY access_grants ON deploy.standalone_mariadbs AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_mongodbs;
CREATE POLICY access_grants ON deploy.standalone_mongodbs AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_redis;
CREATE POLICY access_grants ON deploy.standalone_redis AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_keydbs;
CREATE POLICY access_grants ON deploy.standalone_keydbs AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_dragonflies;
CREATE POLICY access_grants ON deploy.standalone_dragonflies AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_clickhouses;
CREATE POLICY access_grants ON deploy.standalone_clickhouses AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.standalone_sqlites;
CREATE POLICY access_grants ON deploy.standalone_sqlites AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR environment_id = ANY (deploy.access_ids('f')) OR uuid = ANY (deploy.access_uuids('r'))) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.application_deployment_queues;
CREATE POLICY access_grants ON deploy.application_deployment_queues AS RESTRICTIVE FOR ALL
  USING (NOT deploy.access_limited() OR application_id IN (SELECT a.id::text FROM deploy.applications a)) WITH CHECK (true);

DROP POLICY IF EXISTS access_grants ON deploy.shared_environment_variables;
CREATE POLICY access_grants ON deploy.shared_environment_variables AS RESTRICTIVE FOR ALL
  USING (
    NOT deploy.access_limited()
    OR (environment_id IS NOT NULL AND environment_id = ANY (deploy.access_ids('f')))
    OR (environment_id IS NULL AND project_id IS NOT NULL AND project_id = ANY (deploy.access_ids('gp')))
  ) WITH CHECK (true);
