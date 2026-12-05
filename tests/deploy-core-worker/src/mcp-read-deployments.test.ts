// freeploy-mcp-server MC2 (mc2-applications): list_deployments, get_deployment and the coolify://application/{uuid}
// resource's document against a real Postgres with the deploy schema — the cases of
// coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpReadToolsTest.php for these, through deploy-core's
// POST /v1/internal/mcp/{org}/tools/{tool} and BuildsResponse::respond().
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool, NATIVE_TOOLS } from "@deploy-core-worker/mcp/native";
import { buildLogSummary, phpInt } from "@deploy-core-worker/mcp/tools/deployments";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const STANDALONE = "App\\Models\\StandaloneDocker";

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
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.application_previews, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.additional_destinations, deploy.tags, deploy.taggables, deploy.application_deployment_queues",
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

async function deployment(appId: string, org: string, extra: { status?: string; logs?: string | null; created?: string; uuid?: string } = {}) {
  const u = extra.uuid ?? uuid("dep");
  await admin(
    "INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, status, application_name, server_name, commit, logs, created_at, updated_at, org_id) VALUES ($1, $2, $3, 'app', 'localhost', 'abc123', $4, $5, $5, $6)",
    [appId, u, extra.status ?? "in_progress", extra.logs ?? null, extra.created ?? "2026-05-01 10:00:00", org],
  );
  return u;
}
async function foreignApp() {
  const s = await server(B);
  const d = await destination(B, s.id);
  const e = await project(B);
  return application(B, e.id, d, "foreign");
}
const deploymentUuids = (b: Record<string, any>) => (b.data as Array<{ deployment_uuid: string }>).map((x) => x.deployment_uuid);

describe("list_deployments and get_deployment (McpReadToolsTest)", () => {
  it("registers the tools and the resource's document", () => {
    for (const t of ["list_deployments", "get_deployment", "application_resource"]) expect(NATIVE_TOOLS[t]).toBeDefined();
  });

  it("are team scoped and scrub logs", async () => {
    const dep = await deployment(app.id, A, { logs: JSON.stringify([{ name: "build", output: "SECRET_TOKEN=redactme01" }]) });
    const list = await body("list_deployments");
    expect(deploymentUuids(list)).toContain(dep);
    expect(JSON.stringify(list)).not.toContain("redactme01");
    expect(JSON.stringify(list)).not.toContain('"logs"');
    expect(list.data[0]).toEqual({
      deployment_uuid: dep,
      application_uuid: app.uuid,
      application_name: "app",
      server_name: "localhost",
      status: "in_progress",
      commit: "abc123",
      commit_message: null,
      pull_request_id: 0,
      force_rebuild: false,
      is_webhook: false,
      is_api: false,
      is_mcp: false,
      deployment_url: null,
      created_at: "2026-05-01T10:00:00.000000Z",
      updated_at: "2026-05-01T10:00:00.000000Z",
      finished_at: null,
    });

    const get = await body("get_deployment", { uuid: dep });
    expect(get.data.deployment_uuid).toBe(dep);
    expect(get.data.application_uuid).toBe(app.uuid);
    expect(Object.keys(get.data)).toEqual([
      "deployment_uuid", "application_uuid", "application_name", "server_name", "status", "commit", "commit_message", "pull_request_id", "force_rebuild",
      "is_webhook", "is_api", "is_mcp", "restart_only", "rollback", "git_type", "deployment_url", "docker_registry_image_tag", "created_at", "updated_at", "finished_at",
    ]);
    expect(JSON.stringify(get)).not.toContain("redactme01");
    expect((get._actions as Array<{ tool: string }>).map((a) => a.tool)).toContain("get_application");

    const other = await foreignApp();
    const otherDep = await deployment(other.id, B);
    expect(await errorOf("get_deployment", { uuid: otherDep })).toBe(`Deployment [${otherDep}] not found.`);
    expect(deploymentUuids(await body("list_deployments", { status: "all" }))).not.toContain(otherDep);
  });

  it("scope shared server deployments by application team", async () => {
    const mine = await deployment(app.id, A);
    // Another team's application on this team's destination: its queue row is the other team's.
    const e = await project(B);
    const theirs = await application(B, e.id, dest, "theirs");
    const theirDep = await deployment(theirs.id, B);
    const list = deploymentUuids(await body("list_deployments"));
    expect(list).toContain(mine);
    expect(list).not.toContain(theirDep);
  });

  it("filters by status, newest first, and lists an application's history", async () => {
    const queued = await deployment(app.id, A, { status: "queued", created: "2026-05-01 09:00:00" });
    const finished = await deployment(app.id, A, { status: "finished", created: "2026-05-01 11:00:00" });
    const failed = await deployment(app.id, A, { status: "failed", created: "2026-05-01 10:00:00" });
    expect(deploymentUuids(await body("list_deployments"))).toEqual([queued]);
    expect(deploymentUuids(await body("list_deployments", { status: "failed" }))).toEqual([failed]);
    const all = await body("list_deployments", { status: "all" });
    expect(deploymentUuids(all)).toEqual([failed, finished, queued]);
    expect(all._pagination.next).toBeUndefined();
    const history = await body("list_deployments", { application_uuid: app.uuid, per_page: 2 });
    expect(deploymentUuids(history)).toEqual([finished, failed]);
    expect(history._pagination).toMatchObject({ total: 3, next: { tool: "list_deployments", args: { page: 2, per_page: 2, application_uuid: app.uuid } } });
    expect(await errorOf("list_deployments", { application_uuid: "" })).toBe("application_uuid must be a non-empty string.");
    expect(await errorOf("list_deployments", { application_uuid: "nope" })).toBe("Application [nope] not found.");
    const other = await foreignApp();
    expect(await errorOf("list_deployments", { application_uuid: other.uuid })).toBe(`Application [${other.uuid}] not found.`);
  });

  it("get_deployment works for soft-deleted applications", async () => {
    const dep = await deployment(app.id, A);
    await admin("UPDATE deploy.applications SET deleted_at = now() WHERE id = $1", [app.id]);
    const get = await body("get_deployment", { uuid: dep });
    expect(get.data).toMatchObject({ deployment_uuid: dep, application_uuid: app.uuid });
    expect(deploymentUuids(await body("list_deployments"))).not.toContain(dep);
    expect(await errorOf("get_deployment", {})).toBe("uuid argument is required.");
    expect(await errorOf("get_deployment", { uuid: "nope" })).toBe("Deployment [nope] not found.");
  });

  it("get_deployment include_log_summary returns capped redacted text", async () => {
    const logs = JSON.stringify([
      { output: "step 1 ok", type: "stdout", hidden: false },
      { output: "password=redactme01", type: "stderr", hidden: false },
      { output: "hidden step", type: "stdout", hidden: true },
      { output: "done", type: "stdout", hidden: false },
    ]);
    const dep = await deployment(app.id, A, { status: "failed", logs });
    const b = await body("get_deployment", { uuid: dep, include_log_summary: true, log_lines: 10 }, { sensitive: true });
    const summary = b.data.log_summary;
    expect(summary.available).toBe(true);
    expect(summary.text).toContain("step 1 ok");
    expect(summary.text).not.toContain("redactme01");
    expect(summary.text).toContain("password=");
    expect(summary.text).not.toContain("hidden step");
    expect(summary).toMatchObject({ lines: 3, truncated: false });
    expect(summary.text.split("\n")[1]).toMatch(/^\[err\] password=/);
    expect(JSON.stringify(b)).not.toContain('"logs":');
  });

  it("get_deployment plain-text log summary respects the requested line limit", async () => {
    const dep = await deployment(app.id, A, { status: "failed", logs: "first line\nsecond line token=redactme01\nlast line" });
    const summary = (await body("get_deployment", { uuid: dep, include_log_summary: true, log_lines: 1 }, { sensitive: true })).data.log_summary;
    expect(summary).toEqual({ available: true, lines: 1, truncated: true, text: "last line" });
  });
});

describe("GetDeployment::buildLogSummary()", () => {
  it("is unavailable without logs, or for a JSON scalar", () => {
    const none = { available: false, lines: 0, truncated: false, text: null };
    expect(buildLogSummary(null, 40)).toEqual(none);
    expect(buildLogSummary(" \n", 40)).toEqual(none);
    expect(buildLogSummary("5", 40)).toEqual(none);
  });

  it("keeps the last lines and the last 8000 bytes", () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({ output: `line ${i} ${"x".repeat(200)}` }));
    const s = buildLogSummary(JSON.stringify(entries), 50);
    expect(s.lines).toBe(50);
    expect(s.truncated).toBe(true);
    expect(new TextEncoder().encode(s.text!).length).toBe(8000);
    expect(s.text!.endsWith(`line 59 ${"x".repeat(200)}`)).toBe(true);
    const few = buildLogSummary(JSON.stringify([{ output: "a" }, { output: "  " }, { output: "b", type: "error" }, "x", { output: null }]), 40);
    expect(few).toEqual({ available: true, lines: 2, truncated: false, text: "a\n[err] b" });
  });

  it("casts log_lines as PHP does", () => {
    expect([phpInt("12abc"), phpInt(" 7"), phpInt("abc"), phpInt(3.9), phpInt(true), phpInt([1]), phpInt("1e2")]).toEqual([12, 7, 0, 3, 1, 1, 100]);
  });
});

describe("coolify://application/{uuid} (ApplicationResource)", () => {
  it("answers the team's application summary", async () => {
    await admin("UPDATE deploy.applications SET status = 'running:healthy' WHERE id = $1", [app.id]);
    const r = await run("application_resource", { uuid: app.uuid });
    expect(r).toEqual({
      ok: true,
      data: {
        uuid: app.uuid,
        name: "app",
        status: "running:healthy",
        fqdn: "https://app.example.com",
        git_repository: "r",
        git_branch: "main",
        build_pack: "nixpacks",
        project_uuid: env1.project,
        project_name: "Project",
        environment_uuid: env1.environment,
        environment_name: "production",
      },
    });
    const other = await foreignApp();
    expect(await run("application_resource", { uuid: other.uuid })).toEqual({ ok: false, error: `Application [${other.uuid}] not found.` });
  });
});
