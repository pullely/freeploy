// DP-264: a member's access grants in the deploy queries (packages/db/src/deploy/access-grants.ts and migration 980's
// restrictive row-level security). Coolify's VisibleThroughAccessGrants and AccessGrants: a member limited to some
// projects, environments or resources sees only those — and their parents, to open them — and its queries can neither
// read nor change nor delete what it is not granted; an owner, an admin, a team-wide member and every job outside a
// request see the whole org. The same checks ran against the local Postgres (the policies are plain SQL).
import type { PGlite } from "@electric-sql/pglite";
import { withOrg, asPlatformAdmin, runWithDeployAccess, resolveDeployAccess, AccessGrantsError, type DeployAccessGrant } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { deployDatabase, executor, migrationSql } from "./deploy-schema.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const ids: Record<string, string> = {};

const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
  // Org A: projects Alpha (environments production, staging) and Beta (production); org B: project Gamma.
  for (const [uuid, name, org] of [["p-alpha", "Alpha", A], ["p-beta", "Beta", A], ["p-gamma", "Gamma", B]] as const) {
    ids[uuid] = String((await admin<{ id: string }>("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, $2, $3) RETURNING id", [uuid, name, org]))[0]!.id);
  }
  for (const [uuid, name, project, org] of [["e-alpha-prod", "production", "p-alpha", A], ["e-alpha-stage", "staging", "p-alpha", A], ["e-beta-prod", "production", "p-beta", A], ["e-gamma-prod", "production", "p-gamma", B]] as const) {
    ids[uuid] = String((await admin<{ id: string }>("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, $2, $3, $4) RETURNING id", [uuid, name, ids[project], org]))[0]!.id);
  }
  const app = async (uuid: string, env: string, org = A) =>
    (ids[uuid] = String((await admin<{ id: string }>("INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, org_id) VALUES ($1, $1, 'r', 'main', 'nixpacks', $2, $3) RETURNING id", [uuid, ids[env], org]))[0]!.id));
  await app("a-web", "e-alpha-prod");
  await app("a-api", "e-alpha-stage");
  await app("a-shop", "e-beta-prod");
  await app("a-other", "e-gamma-prod", B);
  await admin("INSERT INTO deploy.services (uuid, name, environment_id, docker_compose_raw, org_id) VALUES ('s-mail', 'mail', $1, 'services: {}', $2)", [ids["e-beta-prod"], A]);
  await admin("INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, environment_id, destination_id, destination_type, org_id) VALUES ('d-pg', 'pg', 'x', $1, 1, 'standalone_dockers', $2)", [ids["e-beta-prod"], A]);
  for (const a of ["a-web", "a-api", "a-shop"]) await admin("INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, org_id) VALUES ($1, $2, $3)", [ids[a], `dep-${a}`, A]);
  for (const [key, type, project, env] of [["T", "team", null, null], ["PA", "project", "p-alpha", null], ["PB", "project", "p-beta", null], ["EA", "environment", null, "e-alpha-prod"], ["EB", "environment", null, "e-beta-prod"]] as const) {
    await admin(`INSERT INTO deploy.shared_environment_variables (key, value, type, project_id, environment_id, org_id) VALUES ($1, 'v', $2, $3, $4, $5)`, [key, type, project ? ids[project] : null, env ? ids[env] : null, A]);
  }
}, 180_000);
afterAll(async () => db?.close());

/** What one request of an actor with these grants sees in org A (null: an owner or admin). */
async function seen(grants: DeployAccessGrant[] | null, org = A) {
  return runWithDeployAccess({ orgId: org, subject: "user:usr_x", grants }, () =>
    withOrg(ex, org, async (tx) => {
      const col = async (sql: string) => (await tx.execute<{ v: string }>(sql)).rows.map((r) => r.v).sort();
      return {
        projects: await col("SELECT uuid AS v FROM deploy.projects"),
        environments: await col("SELECT uuid AS v FROM deploy.environments"),
        applications: await col("SELECT uuid AS v FROM deploy.applications"),
        services: await col("SELECT uuid AS v FROM deploy.services"),
        databases: await col("SELECT uuid AS v FROM deploy.standalone_postgresqls"),
        queue: await col("SELECT deployment_uuid AS v FROM deploy.application_deployment_queues"),
        shared: await col("SELECT key AS v FROM deploy.shared_environment_variables"),
      };
    }),
  );
}

const EVERYTHING = {
  projects: ["p-alpha", "p-beta"],
  environments: ["e-alpha-prod", "e-alpha-stage", "e-beta-prod"],
  applications: ["a-api", "a-shop", "a-web"],
  services: ["s-mail"],
  databases: ["d-pg"],
  queue: ["dep-a-api", "dep-a-shop", "dep-a-web"],
  shared: ["EA", "EB", "PA", "PB", "T"],
};
const grant = (scope: string, uuid: string | null, levels = ["read"]): DeployAccessGrant => ({ scope, uuid, levels });

describe("VisibleThroughAccessGrants as row-level security (980)", () => {
  test("an owner or admin, a team-wide member and a query outside any request see the whole org", async () => {
    expect(await seen(null)).toEqual(EVERYTHING);
    expect(await seen([grant("team", null, ["read"])])).toEqual(EVERYTHING);
    expect(await seen([grant("team", null, ["deploy"]), grant("project", "p-alpha")])).toEqual(EVERYTHING);
    expect(await withOrg(ex, A, async (tx) => (await tx.execute("SELECT 1 FROM deploy.applications")).rows.length)).toBe(3);
  });

  test("a project grant shows the project, all its environments and resources, and its own shared variables", async () => {
    expect(await seen([grant("project", "p-alpha")])).toEqual({
      projects: ["p-alpha"],
      environments: ["e-alpha-prod", "e-alpha-stage"],
      applications: ["a-api", "a-web"],
      services: [],
      databases: [],
      queue: ["dep-a-api", "dep-a-web"],
      shared: ["EA", "PA"],
    });
  });

  test("an environment grant shows its project (to open it) but only that environment's resources", async () => {
    expect(await seen([grant("environment", "e-beta-prod")])).toEqual({
      projects: ["p-beta"],
      environments: ["e-beta-prod"],
      applications: ["a-shop"],
      services: ["s-mail"],
      databases: ["d-pg"],
      queue: ["dep-a-shop"],
      // A project's own variables need a grant on the project (ProjectPolicy::viewSharedVariables).
      shared: ["EB"],
    });
  });

  test("a resource grant shows the resource and its parents, nothing beside it", async () => {
    expect(await seen([grant("resource", "d-pg")])).toEqual({
      projects: ["p-beta"],
      environments: ["e-beta-prod"],
      applications: [],
      services: [],
      databases: ["d-pg"],
      queue: [],
      // The environment is open, not granted: its variables need read on it.
      shared: [],
    });
    expect((await seen([grant("resource", "a-web"), grant("resource", "s-mail")])).applications).toEqual(["a-web"]);
  });

  test("grants add up; a grant without levels, an unknown uuid or another org's record grants nothing", async () => {
    expect((await seen([grant("resource", "a-web"), grant("environment", "e-beta-prod")])).applications).toEqual(["a-shop", "a-web"]);
    const none = { projects: [], environments: [], applications: [], services: [], databases: [], queue: [], shared: [] };
    expect(await seen([grant("project", "p-alpha", [])])).toEqual(none);
    expect(await seen([grant("project", "p-nope"), grant("resource", "a-other"), grant("project", "p-gamma"), grant("environment", "e-gamma-prod")])).toEqual(none);
    expect(await seen([])).toEqual(none);
  });

  test("a limited member's queries cannot change or delete what they cannot see", async () => {
    const limited = [grant("project", "p-alpha")];
    await runWithDeployAccess({ orgId: A, subject: "user:usr_x", grants: limited }, () =>
      withOrg(ex, A, async (tx) => {
        expect((await tx.execute("UPDATE deploy.applications SET name = 'x' WHERE uuid = 'a-shop' RETURNING id")).rows).toEqual([]);
        expect((await tx.execute("UPDATE deploy.projects SET name = 'x' RETURNING uuid")).rows).toEqual([{ uuid: "p-alpha" }]);
        expect((await tx.execute("DELETE FROM deploy.standalone_postgresqls RETURNING id")).rows).toEqual([]);
        expect((await tx.execute("DELETE FROM deploy.application_deployment_queues WHERE deployment_uuid = 'dep-a-shop' RETURNING id")).rows).toEqual([]);
        expect((await tx.execute("UPDATE deploy.shared_environment_variables SET value = 'leak' WHERE key IN ('T', 'PB') RETURNING key")).rows).toEqual([]);
        throw new Error("rollback");
      }),
    ).catch((e: Error) => expect(e.message).toBe("rollback"));
    const rows = await admin<{ uuid: string; name: string }>("SELECT uuid, name FROM deploy.applications WHERE uuid = 'a-shop'");
    expect(rows).toEqual([{ uuid: "a-shop", name: "a-shop" }]);
    expect((await admin("SELECT 1 FROM deploy.standalone_postgresqls")).length).toBe(1);
  });

  test("a request whose grants were never read refuses its deploy queries, and stays in its own org", async () => {
    await expect(runWithDeployAccess({ orgId: A, subject: "user:usr_x", grants: undefined }, () => withOrg(ex, A, async () => 1))).rejects.toBeInstanceOf(AccessGrantsError);
    await expect(runWithDeployAccess({ orgId: A, subject: "user:usr_x", grants: null }, () => withOrg(ex, B, async () => 1))).rejects.toBeInstanceOf(AccessGrantsError);
  });

  test("resolveDeployAccess() is AccessResolver::build(): the ids and uuids the grants reach in the org", async () => {
    const v = await withOrg(ex, A, (tx) => resolveDeployAccess(tx, [grant("project", "p-alpha"), grant("environment", "e-beta-prod"), grant("resource", "a-other")]));
    const sorted = (o: Record<string, string[]>) => Object.fromEntries(Object.entries(o).map(([k, xs]) => [k, [...xs].sort()]));
    const of = (...keys: string[]) => keys.map((k) => ids[k]!);
    expect(sorted(v as unknown as Record<string, string[]>)).toEqual(
      sorted({ p: of("p-alpha", "p-beta"), gp: of("p-alpha"), e: of("e-beta-prod", "e-alpha-prod", "e-alpha-stage"), f: of("e-beta-prod", "e-alpha-prod", "e-alpha-stage"), r: [] }),
    );
    expect(await withOrg(ex, A, (tx) => resolveDeployAccess(tx, [grant("team", null, ["root"])]))).toBeNull();
  });

  test("applies a second time and changes nothing", async () => {
    await db.exec(migrationSql("980_deploy_member_access_grants"));
    expect((await seen([grant("project", "p-alpha")])).applications).toEqual(["a-api", "a-web"]);
  });
});
