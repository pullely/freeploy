// freeploy-mcp-server MC2 (mc2-orientation): get_infrastructure_overview, search_resources, list_unhealthy_resources
// and the coolify://overview resource's rows against a real Postgres with the deploy schema — the cases of
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpReadToolsTest,McpEndpointTest,McpImproveTest}.php for these tools,
// through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and BuildsResponse::respond() as api-edge applies it.
// (get_current_team and list_team_members run in identity-worker: tests/identity-worker/src/mcp-team-tools.test.ts.)
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool } from "@deploy-core-worker/mcp/native";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

async function project(org: string, name = "Project") {
  const u = uuid("prj");
  return { id: await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, $2, $3)", [u, name, org]), uuid: u, name };
}
async function environment(org: string, projectId: string, name = "production") {
  const u = uuid("env");
  return { id: await one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, $2, $3, $4)", [u, name, projectId, org]), uuid: u, name };
}
async function application(org: string, envId: string, name: string, status = "running:healthy", fqdn: string | null = null) {
  const u = uuid("app");
  const id = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, fqdn, status, org_id) VALUES ($1, $2, 'r', 'main', 'nixpacks', $3, $4, $5, $6)",
    [u, name, envId, fqdn, status, org],
  );
  return { id, uuid: u, name };
}
/** A service; with `status`, one service application in that status (none: an empty service, never healthy). */
async function service(org: string, envId: string, name: string, status?: string) {
  const u = uuid("svc");
  const id = await one("INSERT INTO deploy.services (uuid, name, environment_id, docker_compose_raw, org_id) VALUES ($1, $2, $3, 'services: {}', $4)", [u, name, envId, org]);
  if (status) await admin("INSERT INTO deploy.service_applications (uuid, name, service_id, status, org_id) VALUES ($1, 'web', $2, $3, $4)", [uuid("sap"), id, status, org]);
  return { id, uuid: u, name };
}
async function postgres(org: string, envId: string, name: string, status = "running:healthy") {
  const u = uuid("pg");
  const id = await one(
    "INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, status, environment_id, destination_id, destination_type, org_id) VALUES ($1, $2, 'x', $3, $4, 1, 'standalone_dockers', $5)",
    [u, name, status, envId, org],
  );
  return { id, uuid: u, name };
}
async function server(org: string, name: string, reachable: boolean, usable = true) {
  const u = uuid("srv");
  const id = await one("INSERT INTO deploy.servers (uuid, name, ip, private_key_id, proxy, org_id) VALUES ($1, $2, '10.0.0.1', 1, '{}', $3)", [u, name, org]);
  await admin("INSERT INTO deploy.server_settings (server_id, is_reachable, is_usable, org_id) VALUES ($1, $2, $3, $4)", [id, reachable, usable, org]);
  return { id, uuid: u, name };
}
const deployment = (org: string, applicationId: string, status: string) =>
  admin("INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, status, server_id, org_id, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, now(), now())", [applicationId, uuid("dep"), status, org]);

interface Fixture {
  project: Awaited<ReturnType<typeof project>>;
  environment: Awaited<ReturnType<typeof environment>>;
  application: Awaited<ReturnType<typeof application>>;
  server: Awaited<ReturnType<typeof server>>;
}
let f: Fixture;
/** The other team's project, environment and server. */
async function otherTeam() {
  const p = await project(B, "Theirs");
  return { project: p, environment: await environment(B, p.id), server: await server(B, "their-server", false) };
}

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.services, deploy.service_applications, deploy.standalone_postgresqls, deploy.servers, deploy.server_settings, deploy.application_deployment_queues",
  );
  const p = await project(A);
  const e = await environment(A, p.id);
  f = { project: p, environment: e, application: await application(A, e.id, "app", "running:healthy", "https://app.example.com"), server: await server(A, "localhost", true) };
});

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

async function run(tool: string, args: Record<string, unknown> = {}, org = A): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: false, abilities: ["read"] }) });
  const res = await handleMcpTool(req, env, org, ORG_A, tool, runner as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
async function body(tool: string, args: Record<string, unknown> = {}, org = A): Promise<Record<string, any>> {
  const r = await run(tool, args, org);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const names = (items: Array<{ name: string }>) => items.map((i) => i.name);

describe("get_infrastructure_overview (McpEndpointTest, McpReadToolsTest)", () => {
  it("get_infrastructure_overview returns counts", async () => {
    await project(A, "Two");
    const b = await body("get_infrastructure_overview");
    expect(Object.keys(b.data)).toEqual(["coolify_version", "servers", "projects", "counts", "health_hints"]);
    expect(b.data.coolify_version).toBe("4.7.6");
    expect(b.data.counts.projects).toBe(2);
    expect(b.data.projects).toHaveLength(2);
    expect(Object.keys(b.data.projects[0].counts)).toEqual(["applications", "services", "databases"]);
    expect(Object.keys(b.data.health_hints)).toEqual(["unreachable_servers", "applications_not_running", "services_not_running", "databases_not_running", "next"]);
    expect(b.data.servers).toEqual([{ uuid: f.server.uuid, name: "localhost", ip: "10.0.0.1", is_reachable: true, is_usable: true }]);
  });

  it("get_infrastructure_overview health_hints and project counts stay accurate", async () => {
    await admin("UPDATE deploy.applications SET status = 'exited:unhealthy' WHERE id = $1", [f.application.id]);
    await application(A, f.environment.id, "HealthyApp");
    await postgres(A, f.environment.id, "DownDb", "exited:unhealthy");
    await postgres(A, f.environment.id, "UpDb");
    await service(A, f.environment.id, "EmptyService");
    const other = await otherTeam();
    await application(B, other.environment.id, "OtherTeamDown", "exited:unhealthy");
    await postgres(B, other.environment.id, "OtherTeamDb", "exited:unhealthy");

    const { data } = await body("get_infrastructure_overview");
    expect(data.counts).toMatchObject({ applications: 2, services: 1, databases: 2 });
    expect(data.projects[0].counts).toEqual({ applications: 2, services: 1, databases: 2 });
    expect(data.health_hints).toMatchObject({ applications_not_running: 1, databases_not_running: 1, services_not_running: 1, unreachable_servers: 0 });
    expect(data.servers.map((s: { uuid: string }) => s.uuid)).not.toContain(other.server.uuid);
  });

  it("deployment listings and overview scope shared server deployments by application team", async () => {
    await deployment(A, f.application.id, "in_progress");
    await deployment(A, f.application.id, "finished");
    const other = await otherTeam();
    const theirs = await application(B, other.environment.id, "theirs");
    await deployment(B, theirs.id, "in_progress");
    expect((await body("get_infrastructure_overview")).data.counts.open_deployments).toBe(1);
  });

  it("the overview resource's rows: servers, projects with counts, and their totals", async () => {
    await service(A, f.environment.id, "overview-service", "running:healthy");
    await postgres(A, f.environment.id, "overview-postgres");
    await otherTeam();
    const r = await run("overview_resource");
    expect(r).toEqual({
      ok: true,
      data: {
        coolify_version: "4.7.6",
        servers: [{ uuid: f.server.uuid, name: "localhost", ip: "10.0.0.1", is_reachable: true, is_usable: true }],
        projects: [{ uuid: f.project.uuid, name: "Project", counts: { applications: 1, services: 1, databases: 1 } }],
        counts: { servers: 1, projects: 1 },
      },
    });
  });
});

describe("search_resources (McpReadToolsTest)", () => {
  it("search_resources finds team app by name and domain and excludes other team", async () => {
    const other = await otherTeam();
    await application(B, other.environment.id, "SecretOtherApp", "running:healthy", "https://app.example.com");
    const byName = await body("search_resources", { query: f.application.name });
    expect(names(byName.data.results)).toContain("app");
    expect(names(byName.data.results)).not.toContain("SecretOtherApp");
    const byDomain = await body("search_resources", { query: "app.example.com", types: "application" });
    expect(byDomain.data.results.map((r: { uuid: string }) => r.uuid)).toEqual([f.application.uuid]);
  });

  it("validates query and types", async () => {
    expect(await run("search_resources", {})).toMatchObject({ ok: false });
    expect(await run("search_resources", { query: "x", types: "nope" })).toMatchObject({ ok: false });
  });
});

describe("list_unhealthy_resources (McpReadToolsTest, McpImproveTest)", () => {
  it("list_unhealthy_resources includes non-running apps and is team scoped", async () => {
    await admin("UPDATE deploy.applications SET status = 'exited:unhealthy' WHERE id = $1", [f.application.id]);
    const other = await otherTeam();
    await application(B, other.environment.id, "OtherDown", "exited:unhealthy");
    const b = await body("list_unhealthy_resources");
    expect(names(b.data.unhealthy)).toContain("app");
    expect(names(b.data.unhealthy)).not.toContain("OtherDown");
    expect(names(b.data.unhealthy)).not.toContain("their-server");
  });

  it("list_unhealthy_resources sample_only returns summary and samples", async () => {
    await admin("UPDATE deploy.applications SET status = 'exited:unhealthy' WHERE id = $1", [f.application.id]);
    const b = await body("list_unhealthy_resources", { sample_only: true, sample_per_type: 3 });
    expect(b.data.sample_only).toBe(true);
    expect(Object.keys(b.data.summary)).toEqual(expect.arrayContaining(["total", "applications", "servers"]));
    expect(Object.keys(b.data.samples)).toEqual(expect.arrayContaining(["applications", "servers", "services", "databases"]));
    expect(names(b.data.samples.applications)).toEqual(["app"]);
  });

  it("list_unhealthy_resources full mode paginates without dropping summary totals", async () => {
    await admin("UPDATE deploy.applications SET name = 'AppA', status = 'exited:unhealthy' WHERE id = $1", [f.application.id]);
    await application(A, f.environment.id, "AppB", "exited:unhealthy");
    await application(A, f.environment.id, "AppC", "exited:unhealthy");
    const page1 = await body("list_unhealthy_resources", { sample_only: false, per_page: 2, page: 1 });
    expect(page1.data.summary.applications).toBe(3);
    expect(page1.data.summary.servers).toBe(0);
    expect(page1._pagination.total).toBe(3);
    expect(names(page1.data.unhealthy)).toEqual(["AppA", "AppB"]);
    const page2 = await body("list_unhealthy_resources", { sample_only: false, per_page: 2, page: 2 });
    expect(names(page2.data.unhealthy)).toEqual(["AppC"]);
  });

  it("list_unhealthy_resources full mode paginates services without dropping summary totals", async () => {
    for (const name of ["SvcA", "SvcB", "SvcC", "SvcD", "SvcE"]) await service(A, f.environment.id, name);
    const page1 = await body("list_unhealthy_resources", { sample_only: false, per_page: 2, page: 1 });
    expect(page1.data.summary.services).toBe(5);
    expect(page1.data.summary.total).toBe(5);
    expect(page1._pagination.total).toBe(5);
    expect(names(page1.data.unhealthy)).toEqual(["SvcA", "SvcB"]);
    expect([...new Set(page1.data.unhealthy.map((u: { type: string }) => u.type))]).toEqual(["service"]);
    const page3 = await body("list_unhealthy_resources", { sample_only: false, per_page: 2, page: 3 });
    expect(page3.data.summary.services).toBe(5);
    expect(names(page3.data.unhealthy)).toEqual(["SvcE"]);
  });

  it("an unreachable server is listed after the applications", async () => {
    await admin("UPDATE deploy.applications SET status = 'exited:unhealthy' WHERE id = $1", [f.application.id]);
    const down = await server(A, "down", false);
    const b = await body("list_unhealthy_resources");
    expect(b.data.unhealthy.map((u: { type: string; uuid: string }) => [u.type, u.uuid])).toEqual([
      ["application", f.application.uuid],
      ["server", down.uuid],
    ]);
  });
});
