// freeploy-mcp-server MC2 (mc2-applications): list_applications, get_application and list_application_previews against a
// real Postgres with the deploy schema — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpReadToolsTest.php
// for these tools, through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and BuildsResponse::respond().
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool, NATIVE_TOOLS } from "@deploy-core-worker/mcp/native";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const STANDALONE = "App\\Models\\StandaloneDocker";
const SWARM = "App\\Models\\SwarmDocker";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

async function server(org: string, name = "localhost") {
  const u = uuid("srv");
  const id = await one("INSERT INTO deploy.servers (uuid, name, ip, private_key_id, org_id) VALUES ($1, $2, '10.0.0.1', 7, $3)", [u, name, org]);
  await admin("INSERT INTO deploy.server_settings (server_id, org_id) VALUES ($1, $2)", [id, org]);
  return { id, uuid: u };
}
async function destination(org: string, serverId: string, table: "standalone_dockers" | "swarm_dockers" = "standalone_dockers", id?: string) {
  const u = uuid("dst");
  const cols = id ? "(id, uuid, name, network, server_id, org_id) VALUES ($4, $1, 'coolify', 'coolify', $2, $3)" : "(uuid, name, network, server_id, org_id) VALUES ($1, 'coolify', 'coolify', $2, $3)";
  return one(`INSERT INTO deploy.${table} ${cols}`, id ? [u, serverId, org, id] : [u, serverId, org]);
}
async function project(org: string, name = "Project") {
  const pu = uuid("prj");
  const p = await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, $2, $3)", [pu, name, org]);
  const eu = uuid("env");
  return { project: pu, environment: eu, id: await one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, 'production', $2, $3)", [eu, p, org]) };
}
async function application(org: string, envId: string, destId: string, name: string, extra: { type?: string; status?: string } = {}) {
  const u = uuid("app");
  const id = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, destination_id, destination_type, fqdn, status, org_id, created_at, updated_at) VALUES ($1, $2, 'r', 'main', 'nixpacks', $3, $4, $5, 'https://app.example.com', $6, $7, '2026-05-01 10:00:00', '2026-05-02 11:30:00')",
    [u, name, envId, destId, extra.type ?? STANDALONE, extra.status ?? "exited", org],
  );
  return { id, uuid: u, name };
}

let srv: Awaited<ReturnType<typeof server>>;
let dest: string;
let env1: Awaited<ReturnType<typeof project>>;
let app: Awaited<ReturnType<typeof application>>;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.application_previews, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.additional_destinations, deploy.tags, deploy.taggables",
  );
  srv = await server(A);
  dest = await destination(A, srv.id);
  env1 = await project(A);
  app = await application(A, env1.id, dest, "app");
});

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

async function run(tool: string, args: Record<string, unknown> = {}, opts: { org?: string; sensitive?: boolean } = {}): Promise<NativeToolResult> {
  const sensitive = opts.sensitive ?? false;
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, {
    method: "POST",
    body: JSON.stringify({ args, can_read_sensitive: sensitive, abilities: sensitive ? ["read", "read:sensitive"] : ["read"] }),
  });
  const res = await handleMcpTool(req, env, opts.org ?? A, ORG_A, tool, runner as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
async function body(tool: string, args: Record<string, unknown> = {}, opts: { org?: string; sensitive?: boolean } = {}): Promise<Record<string, any>> {
  const r = await run(tool, args, opts);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const errorOf = async (tool: string, args: Record<string, unknown>) => {
  const r = await run(tool, args);
  return r.ok ? null : r.error;
};
const uuids = (b: Record<string, any>) => (b.data as Array<{ uuid: string }>).map((x) => x.uuid);

describe("list_applications (McpReadToolsTest)", () => {
  it("registers the three native tools", () => {
    for (const t of ["list_applications", "get_application", "list_application_previews"]) expect(NATIVE_TOOLS[t]).toBeDefined();
  });

  it("returns the list shape with the status accessor", async () => {
    await admin("UPDATE deploy.applications SET status = 'running:healthy' WHERE id = $1", [app.id]);
    const b = await body("list_applications");
    expect(b.data).toEqual([
      { uuid: app.uuid, name: "app", status: "running:healthy", fqdn: "https://app.example.com", git_repository: "r", project_uuid: env1.project, project_name: "Project", environment_name: "production", environment_uuid: env1.environment },
    ]);
    expect(b._pagination).toMatchObject({ page: 1, total: 1 });
  });

  it("list_applications status and server_uuid filters work", async () => {
    await admin("UPDATE deploy.applications SET status = 'running:healthy' WHERE id = $1", [app.id]);
    expect(uuids(await body("list_applications", { status: "running" }))).toContain(app.uuid);
    expect(uuids(await body("list_applications", { status: "RUNNING" }))).toContain(app.uuid);
    expect(uuids(await body("list_applications", { status: "exited" }))).toEqual([]);
    expect(uuids(await body("list_applications", { server_uuid: srv.uuid }))).toContain(app.uuid);
    expect((await body("list_applications", { server_uuid: "no-such-server" })).data).toEqual([]);
  });

  it("server_uuid filters use destination type", async () => {
    const other = await server(A, "other");
    const otherStandalone = await destination(A, other.id);
    // A swarm docker on this server with the same numeric id as the other server's standalone docker.
    const swarm = await destination(A, srv.id, "swarm_dockers", otherStandalone);
    const swarmApp = await application(A, env1.id, swarm, "swarm-list-app", { type: SWARM });
    const otherApp = await application(A, env1.id, otherStandalone, "other-server-list-app");
    const here = uuids(await body("list_applications", { server_uuid: srv.uuid }));
    expect(here).toEqual(expect.arrayContaining([app.uuid, swarmApp.uuid]));
    expect(here).not.toContain(otherApp.uuid);
    const there = uuids(await body("list_applications", { server_uuid: other.uuid }));
    expect(there).toEqual([otherApp.uuid]);
  });

  it("project_uuid and environment_uuid filters are team scoped", async () => {
    const other = await project(A, "Other");
    await application(A, other.id, dest, "OtherProjectApp");
    const names = (b: Record<string, any>) => (b.data as Array<{ name: string }>).map((x) => x.name);
    expect(names(await body("list_applications", { project_uuid: env1.project }))).toEqual(["app"]);
    expect(names(await body("list_applications", { environment_uuid: other.environment }))).toEqual(["OtherProjectApp"]);
    expect((await body("list_applications", { project_uuid: "no-such-project" })).data).toEqual([]);
    // Another team's project matches nothing.
    const foreign = await project(B, "Foreign");
    expect((await body("list_applications", { project_uuid: foreign.project })).data).toEqual([]);
  });

  it("filters by tag and name", async () => {
    const tagged = await application(A, env1.id, dest, "Tagged-Web");
    const tag = await one("INSERT INTO deploy.tags (uuid, name, org_id) VALUES ($1, 'prod', $2)", [uuid("tag"), A]);
    await admin("INSERT INTO deploy.taggables (tag_id, taggable_id, taggable_type, org_id) VALUES ($1, $2, 'App\\Models\\Application', $3)", [tag, tagged.id, A]);
    expect(uuids(await body("list_applications", { tag: "prod" }))).toEqual([tagged.uuid]);
    expect(uuids(await body("list_applications", { tag: "staging" }))).toEqual([]);
    expect(uuids(await body("list_applications", { name: "web" }))).toEqual([tagged.uuid]);
    expect((await body("list_applications", { name: "web", tag: "prod" }))._pagination.next).toBeUndefined();
  });

  it("validates its filters", async () => {
    expect(await errorOf("list_applications", { tag: " " })).toBe("tag argument must be a non-empty string.");
    expect(await errorOf("list_applications", { project_uuid: "" })).toBe("project_uuid must be a non-empty string.");
    expect(await errorOf("list_applications", { environment_uuid: 1 })).toBe("environment_uuid must be a non-empty string.");
    expect(await errorOf("list_applications", { server_uuid: "" })).toBe("server_uuid must be a non-empty string.");
    expect(await errorOf("list_applications", { status: "" })).toBe("status must be a non-empty string.");
    expect(await errorOf("list_applications", { name: "  " })).toBe("name argument must be a non-empty string.");
  });

  it("paginates with stable name order and disjoint pages", async () => {
    await admin("UPDATE deploy.applications SET name = 'app-z-original' WHERE id = $1", [app.id]);
    for (const name of ["app-a", "app-b", "app-c"]) await application(A, env1.id, dest, name);
    const p1 = await body("list_applications", { page: 1, per_page: 2 });
    expect((p1.data as Array<{ name: string }>).map((x) => x.name)).toEqual(["app-a", "app-b"]);
    expect(p1._pagination.total).toBe(4);
    expect(p1._pagination.next.args.page).toBe(2);
    const p2 = await body("list_applications", { page: 2, per_page: 2 });
    expect((p2.data as Array<{ name: string }>).map((x) => x.name)).toEqual(["app-c", "app-z-original"]);
  });

  it("is team scoped and skips deleted applications", async () => {
    const s = await server(B);
    const d = await destination(B, s.id);
    const e = await project(B);
    const foreign = await application(B, e.id, d, "foreign");
    const gone = await application(A, env1.id, dest, "gone");
    await admin("UPDATE deploy.applications SET deleted_at = now() WHERE id = $1", [gone.id]);
    const list = uuids(await body("list_applications"));
    expect(list).toEqual([app.uuid]);
    expect(list).not.toContain(foreign.uuid);
  });
});

describe("get_application (McpReadToolsTest)", () => {
  it("omits free-form configuration that can contain secrets", async () => {
    await admin(
      "UPDATE deploy.applications SET git_full_url = 'https://oauth2:application-secret@example.com/repository.git', build_command = 'API_TOKEN=application-secret npm run build', custom_docker_run_options = '--env API_TOKEN=application-secret', custom_nginx_configuration = $2 WHERE id = $1",
      [app.id, btoa('proxy_set_header Authorization "Bearer application-secret";')],
    );
    const b = await body("get_application", { uuid: app.uuid });
    const raw = JSON.stringify(b);
    expect(b.data.uuid).toBe(app.uuid);
    for (const s of ["application-secret", "git_full_url", "build_command", "custom_docker_run_options", "custom_nginx_configuration"]) expect(raw).not.toContain(s);
  });

  it("returns commands and configuration to a read:sensitive token", async () => {
    await admin("UPDATE deploy.applications SET build_command = 'npm run build', post_deployment_command = 'php artisan migrate', custom_docker_run_options = '--cap-add SYS_ADMIN' WHERE id = $1", [app.id]);
    const b = await body("get_application", { uuid: app.uuid }, { sensitive: true });
    expect(b.data).toMatchObject({ build_command: "npm run build", post_deployment_command: "php artisan migrate", custom_docker_run_options: "--cap-add SYS_ADMIN" });
    expect(b.data).not.toHaveProperty("git_full_url");
  });

  it("suggests the application's actions", async () => {
    await admin("UPDATE deploy.applications SET status = 'running:healthy' WHERE id = $1", [app.id]);
    const tools = ((await body("get_application", { uuid: app.uuid }))._actions as Array<{ tool: string }>).map((a) => a.tool);
    expect(tools).toEqual(expect.arrayContaining(["get_application", "list_deployments", "get_logs"]));
  });

  it("rejects a missing, unknown or other team's uuid", async () => {
    expect(await errorOf("get_application", {})).toBe("uuid argument is required.");
    expect(await errorOf("get_application", { uuid: "nope" })).toBe("Application [nope] not found.");
    const s = await server(B);
    const d = await destination(B, s.id);
    const e = await project(B);
    const foreign = await application(B, e.id, d, "foreign");
    expect(await errorOf("get_application", { uuid: foreign.uuid })).toBe(`Application [${foreign.uuid}] not found.`);
  });
});

describe("list_application_previews (McpReadToolsTest)", () => {
  it("is team scoped", async () => {
    const pu = uuid("pre");
    await admin(
      "INSERT INTO deploy.application_previews (uuid, pull_request_id, pull_request_html_url, fqdn, status, application_id, created_at, updated_at, last_online_at, org_id) VALUES ($1, 42, 'https://github.com/org/repo/pull/42', 'https://pr-42.example.com', 'running:healthy', $2, '2026-05-01 10:00:00', '2026-05-01 10:00:00', '2026-05-03 09:15:00', $3)",
      [pu, app.id, A],
    );
    await admin(
      "INSERT INTO deploy.application_previews (uuid, pull_request_id, pull_request_html_url, application_id, deleted_at, org_id) VALUES ($1, 41, 'u', $2, now(), $3)",
      [uuid("pre"), app.id, A],
    );
    const b = await body("list_application_previews", { uuid: app.uuid });
    expect(b.data).toEqual({
      application_uuid: app.uuid,
      previews: [
        {
          uuid: pu,
          pull_request_id: 42,
          pull_request_html_url: "https://github.com/org/repo/pull/42",
          fqdn: "https://pr-42.example.com",
          status: "running:healthy",
          git_type: null,
          docker_registry_image_tag: null,
          last_online_at: "2026-05-03 09:15:00",
          created_at: "2026-05-01T10:00:00.000000Z",
          updated_at: "2026-05-01T10:00:00.000000Z",
        },
      ],
    });
    expect((b._actions as Array<{ tool: string }>).map((a) => a.tool)).toEqual(["get_application", "list_deployments"]);

    const s = await server(B);
    const d = await destination(B, s.id);
    const e = await project(B);
    const foreign = await application(B, e.id, d, "foreign");
    expect(await errorOf("list_application_previews", { uuid: foreign.uuid })).toBe(`Application [${foreign.uuid}] not found.`);
  });
});
