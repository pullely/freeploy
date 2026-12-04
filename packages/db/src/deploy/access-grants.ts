// Derived from coollabsio/coolify@91b7e3e:app/Models/Scopes/VisibleThroughAccessGrants.php,
// app/Services/Access/{AccessGrants,AccessResolver}.php (resolve(), build()) and app/Traits/ScopedByAccessGrants.php
// (Apache-2.0), modified.
//
// A member's access grants in the deploy queries (DP-264). Coolify adds a global scope to its project, environment
// and resource models that hides what the authenticated member (or API token) has no grant for. Freeploy does it
// once, in the database: withOrg() resolves the grants of the request's actor to the ids they reach (build()) and
// sets them for the transaction as `deploy.access`; the restrictive row-level security policies of migration 980
// (`access_grants`) then hide every other project, environment, resource, queued deployment and shared variable from
// that transaction — every query of the console, of /api/v1 and of the canvases alike.
//
// Who is limited: the request scope deploy-core-worker's router opens for an actor of an org (runWithDeployAccess),
// whose grants membership-worker's authorization context gave (null: an owner or admin, not limited). A grant
// that covers the whole team limits nothing. Work outside a request scope — the deployment Workflow, queues,
// scheduled jobs, the webhooks — is not limited, as Coolify's queue workers and commands are not.
// The workers' type set has no Node modules; nodejs_compat (every worker's wrangler config) provides this one at run
// time, and the tests run on Node. Typed by hand below.
// @ts-ignore -- node:async_hooks is untyped under @cloudflare/workers-types, typed under @types/node.
import { AsyncLocalStorage } from "node:async_hooks";
import type { SqlExecutor } from "../hyperdrive/executor.js";

interface ScopeStore {
  run<R>(scope: DeployAccessScope, fn: () => R): R;
  getStore(): DeployAccessScope | undefined;
}

/** One grant as membership-worker stores it (@saas/contracts' AccessGrant). */
export interface DeployAccessGrant {
  scope: string;
  uuid: string | null;
  levels: readonly string[];
}

/**
 * The access of one request. `grants`: undefined until the actor's authorization context is read (a deploy query
 * before it is refused), null when the actor is not limited, else the grants.
 */
export interface DeployAccessScope {
  orgId: string;
  /** The request's actor (`<subject type>:<subject id>`), whose grants these are. */
  subject: string;
  grants: DeployAccessGrant[] | null | undefined;
  /** The resolved visibility, kept for the request (null: the grants cover the whole team). */
  visibility?: DeployAccessVisibility | null;
}

/** What `deploy.access` holds: the ids and uuids the grants reach (AccessGrants' lists). */
export interface DeployAccessVisibility {
  /** visibleProjectIds(): granted projects and the parents of granted environments and resources. */
  p: string[];
  /** Projects granted directly (their own shared variables need a grant on the project). */
  gp: string[];
  /** visibleEnvironmentIds(): fullEnvironmentIds() and the parents of granted resources. */
  e: string[];
  /** fullEnvironmentIds(): granted environments and the environments of granted projects; all their resources show. */
  f: string[];
  /** resourceUuids(): granted resources. */
  r: string[];
}

/** AccessResolver::RESOURCE_MODELS' tables. */
export const ACCESS_RESOURCE_TABLES = [
  "applications",
  "services",
  "standalone_postgresqls",
  "standalone_mysqls",
  "standalone_mariadbs",
  "standalone_mongodbs",
  "standalone_redis",
  "standalone_keydbs",
  "standalone_dragonflies",
  "standalone_clickhouses",
  "standalone_sqlites",
] as const;

export class AccessGrantsError extends Error {}

const accessStore = new AsyncLocalStorage() as ScopeStore;

/** Run fn with the access of one request: every withOrg() inside it is confined to the actor's grants. */
export function runWithDeployAccess<T>(scope: DeployAccessScope, fn: () => T): T {
  return accessStore.run(scope, fn);
}

/** The access scope of the running request, if any. */
export function currentDeployAccess(): DeployAccessScope | undefined {
  return accessStore.getStore();
}

/** Record the actor's grants once the authorization context is read (null: not limited). */
export function setDeployAccessGrants(orgId: string, grants: DeployAccessGrant[] | null): void {
  const scope = accessStore.getStore();
  if (!scope || scope.orgId !== orgId) return;
  scope.grants = grants;
  delete scope.visibility;
}

/** AccessGrants::coversWholeTeam(): a team-wide grant with at least one level. */
function coversWholeTeam(grants: readonly DeployAccessGrant[]): boolean {
  return grants.some((g) => g.scope === "team" && g.levels.length > 0);
}

const uniq = (values: Iterable<string>): string[] => [...new Set(values)];

/**
 * AccessResolver::build(): the grants' uuids resolved to ids inside the org (the transaction's tenant isolation
 * drops what points outside it), before the visibility is set. Null when the grants cover the whole team.
 */
export async function resolveDeployAccess(tx: SqlExecutor, grants: readonly DeployAccessGrant[]): Promise<DeployAccessVisibility | null> {
  if (coversWholeTeam(grants)) return null;
  const byScope: Record<"project" | "environment" | "resource", Set<string>> = { project: new Set(), environment: new Set(), resource: new Set() };
  for (const g of grants) {
    if (g.levels.length === 0 || g.uuid === null) continue;
    if (g.scope === "project" || g.scope === "environment" || g.scope === "resource") byScope[g.scope].add(g.uuid);
  }

  let projectIds: string[] = [];
  let projectEnvironmentIds: string[] = [];
  if (byScope.project.size) {
    const projects = await tx.execute<{ id: string }>(`SELECT id::text AS id FROM deploy.projects WHERE uuid = ANY($1::text[])`, [[...byScope.project]]);
    projectIds = projects.rows.map((r) => r.id);
    if (projectIds.length) {
      const envs = await tx.execute<{ id: string }>(`SELECT id::text AS id FROM deploy.environments WHERE project_id = ANY($1::bigint[])`, [projectIds]);
      projectEnvironmentIds = envs.rows.map((r) => r.id);
    }
  }

  const environmentIds: string[] = [];
  const environmentProjects = new Map<string, string>();
  if (byScope.environment.size) {
    const envs = await tx.execute<{ id: string; project_id: string }>(
      `SELECT e.id::text AS id, e.project_id::text AS project_id FROM deploy.environments e JOIN deploy.projects p ON p.id = e.project_id WHERE e.uuid = ANY($1::text[])`,
      [[...byScope.environment]],
    );
    for (const row of envs.rows) {
      environmentIds.push(row.id);
      environmentProjects.set(row.id, row.project_id);
    }
  }

  const resourceUuids: string[] = [];
  const resourceEnvironments: string[] = [];
  if (byScope.resource.size) {
    const union = ACCESS_RESOURCE_TABLES.map((t) => `SELECT uuid::text AS uuid, environment_id FROM deploy.${t} WHERE uuid = ANY($1::text[])`).join(" UNION ALL ");
    const rows = await tx.execute<{ uuid: string; environment_id: string; project_id: string }>(
      `SELECT r.uuid, e.id::text AS environment_id, e.project_id::text AS project_id FROM (${union}) r JOIN deploy.environments e ON e.id = r.environment_id JOIN deploy.projects p ON p.id = e.project_id`,
      [[...byScope.resource]],
    );
    for (const row of rows.rows) {
      resourceUuids.push(row.uuid);
      resourceEnvironments.push(row.environment_id);
      environmentProjects.set(row.environment_id, row.project_id);
    }
  }

  const full = uniq([...environmentIds, ...projectEnvironmentIds]);
  return {
    p: uniq([...projectIds, ...environmentProjects.values()]),
    gp: uniq(projectIds),
    e: uniq([...full, ...resourceEnvironments]),
    f: full,
    r: uniq(resourceUuids),
  };
}

/** Characters a visibility value may hold to be written into a statement (ids and uuids); anything else is a parameter. */
const LITERAL_SAFE_RE = /^[A-Za-z0-9._-]*$/;

/**
 * DP-259 with DP-264: what withOrg() adds to its setup statements for the request's access, decided before the
 * transaction opens, with applyDeployAccess()'s refusals thrown here. `statement`: the `deploy.access` setting of
 * grants the request already resolved, without a parameter, so it goes out in the same flight as BEGIN and the org;
 * `resolve`: the grants are not resolved yet (or a value is not safe to write into a statement), so applyDeployAccess()
 * runs inside the transaction before fn, as before. Neither: the request is not limited (or has no scope).
 */
export function deployAccessSetup(orgId: string): { statement?: string; resolve: boolean } {
  const scope = accessStore.getStore();
  if (!scope) return { resolve: false };
  if (scope.orgId !== orgId) throw new AccessGrantsError("A request's deploy queries are for its own org only.");
  if (scope.grants === undefined) throw new AccessGrantsError("The actor's access grants were not read before a deploy query.");
  if (scope.grants === null) return { resolve: false };
  if (scope.visibility === undefined) return { resolve: true };
  if (scope.visibility === null) return { resolve: false };
  const v = scope.visibility;
  if (![...v.p, ...v.gp, ...v.e, ...v.f, ...v.r].every((x) => LITERAL_SAFE_RE.test(x))) return { resolve: true };
  return { statement: `SELECT set_config('deploy.access', '${JSON.stringify(v)}', true)`, resolve: false };
}

/**
 * Inside withOrg(), after the org is set: confine the transaction to the request actor's grants, when the request
 * has a scope for this org. A scope whose grants were never read refuses the query (fail closed).
 */
export async function applyDeployAccess(tx: SqlExecutor, orgId: string): Promise<void> {
  const scope = accessStore.getStore();
  if (!scope) return;
  if (scope.orgId !== orgId) throw new AccessGrantsError("A request's deploy queries are for its own org only.");
  if (scope.grants === undefined) throw new AccessGrantsError("The actor's access grants were not read before a deploy query.");
  if (scope.grants === null) return;
  if (scope.visibility === undefined) {
    // The grants resolve against the whole org: no earlier setting may narrow what they reach (an executor whose
    // transactions are savepoints of a longer one keeps it).
    await tx.execute("SELECT set_config('deploy.access', '', true)");
    scope.visibility = await resolveDeployAccess(tx, scope.grants);
  }
  if (scope.visibility === null) return;
  await tx.execute("SELECT set_config('deploy.access', $1, true)", [JSON.stringify(scope.visibility)]);
}
