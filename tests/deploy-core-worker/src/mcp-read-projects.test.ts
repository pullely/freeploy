// freeploy-mcp-server MC2 (mc2-projects): list_projects, get_project, get_environment, list_resources,
// list_resource_tags and list_tags against a real Postgres with the deploy schema — the cases of
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpReadToolsTest,McpEndpointTest}.php for these tools, through
// deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and BuildsResponse::respond() as api-edge applies it.
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg, APPLICATION_MORPH_CLASS, SERVICE_MORPH_CLASS } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { actionsForProject, respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool, NATIVE_TOOLS } from "@deploy-core-worker/mcp/native";
import { route } from "@deploy-core-worker/router";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const PG = "App\\Models\\StandalonePostgresql";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

/** Coolify's beforeEach: the team's project with its production environment, and one application in it. */
interface Fixture {
  project: { id: string; uuid: string; name: string };
  environment: { id: string; uuid: string; name: string };
  application: { id: string; uuid: string };
}

async function project(org: string, name = "Project"): Promise<Fixture["project"]> {
  const u = uuid("prj");
  return { id: await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, $2, $3)", [u, name, org]), uuid: u, name };
}
async function environment(org: string, projectId: string, name = "production"): Promise<Fixture["environment"]> {
  const u = uuid("env");
  return { id: await one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, $2, $3, $4)", [u, name, projectId, org]), uuid: u, name };
}
async function application(org: string, envId: string, name = "app", fqdn: string | null = null, deleted = false) {
  const u = uuid("app");
  const id = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, fqdn, status, deleted_at, org_id) VALUES ($1, $2, 'r', 'main', 'nixpacks', $3, $4, 'running:healthy', $5, $6)",
    [u, name, envId, fqdn, deleted ? new Date().toISOString() : null, org],
  );
  return { id, uuid: u };
}
async function service(org: string, envId: string, name: string) {
  const u = uuid("svc");
  const id = await one("INSERT INTO deploy.services (uuid, name, environment_id, docker_compose_raw, org_id) VALUES ($1, $2, $3, 'services: {}', $4)", [u, name, envId, org]);
  await admin("INSERT INTO deploy.service_applications (uuid, name, service_id, status, org_id) VALUES ($1, 'web', $2, 'running:healthy', $3)", [uuid("sap"), id, org]);
  return { id, uuid: u };
}
async function postgres(org: string, envId: string, name: string) {
  const u = uuid("pg");
  const id = await one("INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, environment_id, destination_id, destination_type, org_id) VALUES ($1, $2, 'x', $3, 1, 'standalone_dockers', $4)", [u, name, envId, org]);
  return { id, uuid: u };
}
async function tag(org: string, name: string) {
  const u = uuid("tag");
  return { id: await one("INSERT INTO deploy.tags (uuid, name, org_id) VALUES ($1, $2, $3)", [u, name, org]), uuid: u, name };
}
const attach = (org: string, tagId: string, type: string, id: string) => admin("INSERT INTO deploy.taggables (tag_id, taggable_id, taggable_type, org_id) VALUES ($1, $2, $3, $4)", [tagId, id, type, org]);

let f: Fixture;
beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute("TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.services, deploy.service_applications, deploy.standalone_postgresqls, deploy.tags, deploy.taggables");
  const p = await project(A);
  const e = await environment(A, p.id);
  f = { project: p, environment: e, application: await application(A, e.id, "app", "https://app.example.com") };
});

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

/** deploy-core's answer for one tool call. */
async function run(tool: string, args: Record<string, unknown> = {}, org = A): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: false, abilities: ["read"] }) });
  const res = await handleMcpTool(req, env, org, ORG_A, tool, runner as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}

/** mcpReadJson(): the tool's text as the client decodes it. */
async function body(tool: string, args: Record<string, unknown> = {}, org = A): Promise<Record<string, any>> {
  const r = await run(tool, args, org);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}

describe("McpEndpointTest (coollabsio/coolify@91b7e3e): list_projects", () => {
  it("list_projects returns summary + pagination scoped to the token team", async () => {
    const theirs = await project(B, "Theirs");
    const b = await body("list_projects");
    expect(b._pagination).toEqual({ page: 1, per_page: 50, total: 1, total_pages: 1 });
    expect(b.data).toEqual([{ uuid: f.project.uuid, name: "Project", description: null }]);
    expect(b.data.map((p: { uuid: string }) => p.uuid)).not.toContain(theirs.uuid);
  });

  it("list_projects paginates with per_page cap at 100", async () => {
    for (let i = 0; i < 2; i++) await project(A, `P${i}`);
    const b = await body("list_projects", { per_page: 2, page: 1 });
    expect(b._pagination.total).toBe(3);
    expect(b._pagination.total_pages).toBe(2);
    expect(b._pagination.next).toEqual({ tool: "list_projects", args: { page: 2, per_page: 2 } });
    expect(b.data).toHaveLength(2);
    expect((await body("list_projects", { per_page: 500 }))._pagination.per_page).toBe(100);
    expect((await body("list_projects", { per_page: "2", page: "2" })).data.map((p: { name: string }) => p.name)).toEqual(["Project"]);
  });
});

describe("McpReadToolsTest (coollabsio/coolify@91b7e3e): projects, environments, resources, tags", () => {
  it("get_project returns environments and counts for team project only", async () => {
    await environment(A, f.project.id, "staging");
    await application(A, f.environment.id, "gone", null, true);
    await postgres(A, f.environment.id, "db");
    const b = await body("get_project", { uuid: f.project.uuid });
    expect(b.data).toEqual({
      uuid: f.project.uuid,
      name: "Project",
      description: null,
      environments: [
        { uuid: f.environment.uuid, name: "production" },
        { uuid: expect.any(String), name: "staging" },
      ],
      counts: { applications: 1, services: 0, databases: 1 },
    });
    expect(b._actions).toEqual(actionsForProject(f.project.uuid));

    const other = await project(B, "Theirs");
    expect(await run("get_project", { uuid: other.uuid })).toEqual({ ok: false, error: `Project [${other.uuid}] not found.`, context: { resource_uuid: other.uuid } });
    expect(await run("get_project", {})).toEqual({ ok: false, error: "uuid argument is required." });
  });

  it("get_environment is team scoped via project", async () => {
    const b = await body("get_environment", { project_uuid: f.project.uuid, environment_name_or_uuid: f.environment.name });
    expect(b.data.uuid).toBe(f.environment.uuid);
    expect(b.data.applications).toEqual([{ uuid: f.application.uuid, name: "app", status: "running:healthy", fqdn: "https://app.example.com" }]);
    expect(b.data.counts).toEqual({ applications: 1, services: 0, databases: 0 });
    expect(b.data.truncated).toEqual({ applications: false, services: false, databases: false });
    expect(b.data.next_tools).toEqual([]);
    expect(b.data.project).toEqual({ uuid: f.project.uuid, name: "Project" });
    expect(b.data.sample_per_type).toBe(50);

    const other = await project(B, "Theirs");
    const otherEnv = await environment(B, other.id);
    const denied = await run("get_environment", { project_uuid: other.uuid, environment_name_or_uuid: otherEnv.uuid });
    expect(denied.ok).toBe(false);
    expect(await run("get_environment", { project_uuid: f.project.uuid, environment_name_or_uuid: "nope" })).toEqual({ ok: false, error: "Environment [nope] not found.", context: { resource_uuid: "nope" } });
    expect((await run("get_environment", { project_uuid: f.project.uuid })) as unknown).toEqual({ ok: false, error: "environment_name_or_uuid argument is required." });
  });

  it("get_environment caps resource samples and points to list tools when truncated", async () => {
    for (const name of ["env-app-a", "env-app-b", "env-app-c"]) await application(A, f.environment.id, name);
    const b = await body("get_environment", { project_uuid: f.project.uuid, environment_name_or_uuid: f.environment.uuid, sample_per_type: 2 });
    expect(b.data.counts.applications).toBe(4);
    expect(b.data.applications.map((a: { name: string }) => a.name)).toEqual(["app", "env-app-a"]);
    expect(b.data.truncated.applications).toBe(true);
    expect(b.data.next_tools).toEqual([{ tool: "list_applications", args: { environment_uuid: f.environment.uuid }, hint: "Full application list for this environment" }]);
  });

  it("get_environment samples services with their computed status and databases in natural name order", async () => {
    await service(A, f.environment.id, "mail");
    await postgres(A, f.environment.id, "DB10");
    await postgres(A, f.environment.id, "db9");
    const b = await body("get_environment", { project_uuid: f.project.uuid, environment_name_or_uuid: "production" });
    expect(b.data.services).toEqual([{ uuid: expect.any(String), name: "mail", status: "running:healthy" }]);
    expect(b.data.databases.map((d: { name: string; type: string }) => [d.name, d.type])).toEqual([
      ["db9", "standalone-postgresql"],
      ["DB10", "standalone-postgresql"],
    ]);
  });

  it("list_resources only returns team resources", async () => {
    const other = await project(B, "Theirs");
    const otherEnv = await environment(B, other.id);
    await application(B, otherEnv.id, "OtherTeamApp");
    const b = await body("list_resources");
    expect(b.data.map((r: { uuid: string }) => r.uuid)).toContain(f.application.uuid);
    expect(b.data.map((r: { name: string }) => r.name)).not.toContain("OtherTeamApp");
  });

  it("list_resources paginates sorts and filters at the query layer", async () => {
    await admin("UPDATE deploy.applications SET name = 'Charlie App' WHERE id = $1", [f.application.id]);
    const alpha = await application(A, f.environment.id, "Alpha App");
    const bravo = await service(A, f.environment.id, "Bravo Service");
    const delta = await postgres(A, f.environment.id, "Delta DB");
    const t = await tag(A, "mcp-listed");
    await attach(A, t.id, APPLICATION_MORPH_CLASS, alpha.id);
    await attach(A, t.id, SERVICE_MORPH_CLASS, bravo.id);
    const otherProject = await project(A, "Other Project");
    const otherEnv = await environment(A, otherProject.id);
    await application(A, otherEnv.id, "Zed Other Project App");

    const page1 = await body("list_resources", { page: 1, per_page: 2 });
    expect(page1._pagination).toMatchObject({ total: 5, per_page: 2, page: 1 });
    expect(page1.data.map((r: { name: string }) => r.name)).toEqual(["Alpha App", "Bravo Service"]);
    expect(page1.data[1]).toEqual({ uuid: bravo.uuid, name: "Bravo Service", type: "service", status: "running:healthy", project_uuid: f.project.uuid, project_name: "Project" });

    const page2 = await body("list_resources", { page: 2, per_page: 2 });
    expect(page2.data.map((r: { name: string }) => r.name)).toEqual(["Charlie App", "Delta DB"]);

    const apps = await body("list_resources", { type: "application" });
    expect([...new Set(apps.data.map((r: { type: string }) => r.type))]).toEqual(["application"]);
    expect(apps._pagination.total).toBe(3);

    const dbs = await body("list_resources", { type: "database" });
    expect(dbs._pagination.total).toBe(1);
    expect(dbs.data[0].uuid).toBe(delta.uuid);
    expect(dbs.data[0].type).toBe("standalone-postgresql");

    const tagged = await body("list_resources", { tag: "mcp-listed" });
    expect(tagged.data.map((r: { uuid: string }) => r.uuid).sort()).toEqual([alpha.uuid, bravo.uuid].sort());

    const byProject = await body("list_resources", { project_uuid: otherProject.uuid, per_page: 1 });
    expect(byProject._pagination.total).toBe(1);
    expect(byProject.data[0].name).toBe("Zed Other Project App");
    expect(byProject.data[0].project_uuid).toBe(otherProject.uuid);

    // The filters travel on the next page's arguments (paginationMeta's $extraArgs).
    const filtered = await body("list_resources", { type: "application", per_page: 1 });
    expect(filtered._pagination.next).toEqual({ tool: "list_resources", args: { type: "application", page: 2, per_page: 1 } });
  });

  it("list_resources validates its filters with Coolify's messages", async () => {
    expect(await run("list_resources", { type: "server" })).toEqual({ ok: false, error: "type must be one of: application, service, database." });
    expect(await run("list_resources", { project_uuid: "" })).toEqual({ ok: false, error: "project_uuid must be a non-empty string." });
    expect(await run("list_resources", { tag: " \t" })).toEqual({ ok: false, error: "tag argument must be a non-empty string." });
  });

  it("list_resource_tags lists a resource's tags in the order they were attached", async () => {
    const z = await tag(A, "zeta");
    const a = await tag(A, "alpha");
    await attach(A, z.id, APPLICATION_MORPH_CLASS, f.application.id);
    await attach(A, a.id, APPLICATION_MORPH_CLASS, f.application.id);
    const b = await body("list_resource_tags", { resource: "application", uuid: f.application.uuid });
    expect(b).toEqual({ data: { resource: "application", uuid: f.application.uuid, tags: [{ uuid: z.uuid, name: "zeta" }, { uuid: a.uuid, name: "alpha" }] } });

    const pg = await postgres(A, f.environment.id, "db");
    await attach(A, a.id, PG, pg.id);
    expect((await body("list_resource_tags", { resource: "database", uuid: pg.uuid })).data.tags).toEqual([{ uuid: a.uuid, name: "alpha" }]);

    expect(await run("list_resource_tags", { resource: "server", uuid: "x" })).toEqual({ ok: false, error: "resource must be one of: application, database, service." });
    expect(await run("list_resource_tags", { resource: "service" })).toEqual({ ok: false, error: "uuid argument is required." });
    expect(await run("list_resource_tags", { resource: "service", uuid: "missing" })).toEqual({ ok: false, error: "Service [missing] not found.", context: { resource_uuid: "missing" } });
  });

  it("list_tags is team scoped", async () => {
    await tag(A, "prod");
    await tag(B, "theirs");
    const b = await body("list_tags");
    expect(b.data.map((t: { name: string }) => t.name)).toEqual(["prod"]);
    expect(b._pagination).toEqual({ page: 1, per_page: 50, total: 1, total_pages: 1 });
  });
});

describe("POST /v1/internal/mcp/{org}/tools/{tool}", () => {
  it("serves the ported tools, 404 for one not ported, and only with an actor", async () => {
    expect(Object.keys(NATIVE_TOOLS)).toEqual(["get_infrastructure_overview", "search_resources", "list_unhealthy_resources", "overview_resource", "list_servers", "get_server", "get_server_domains", "get_server_resources", "list_destinations", "get_destination", "get_server_metrics", "list_projects", "get_project", "get_environment", "list_resources", "list_resource_tags", "list_tags", "list_applications", "get_application", "list_application_previews", "list_deployments", "get_deployment", "application_resource", "list_databases", "get_database", "list_database_backups", "list_backup_executions", "list_services", "get_service", "list_service_applications", "get_service_application", "list_service_databases", "get_service_database", "list_service_templates", "get_logs", "list_env_keys", "list_shared_env_keys", "list_storages", "list_scheduled_tasks", "list_scheduled_task_executions", "list_github_apps", "list_github_repositories", "list_github_branches", "deploy", "cancel_deployment", "control"]);
    const unknown = await handleMcpTool(new Request("https://x/", { method: "POST", body: "{}" }), env, A, ORG_A, "nope", runner as never);
    expect(unknown.status).toBe(404);
    expect((await handleMcpTool(new Request("https://x/"), env, A, ORG_A, "list_tags", runner as never)).status).toBe(405);
    const noActor = await route(new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/list_tags`, { method: "POST", body: "{}" }), env);
    expect(noActor.status).toBe(401);
  });
});
