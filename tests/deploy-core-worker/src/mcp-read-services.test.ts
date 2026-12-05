// freeploy-mcp-server MC2 (mc2-databases-services, part B): list_services, get_service, list_service_applications,
// get_service_application, list_service_databases, get_service_database and list_service_templates against a real
// Postgres with the deploy schema — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpReadToolsTest,
// McpDataToolsTest}.php for these tools, through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and respond().
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool } from "@deploy-core-worker/mcp/native";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import { serviceTemplates } from "@deploy-core-worker/services/catalogue";
import type { Env } from "@deploy-core-worker/env";
/** The 32-byte key the API tests encrypt with (api-v1-database.ts). */
const TEST_KEK = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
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

async function server(org: string, name = "localhost", ip = "10.0.0.1") {
  const u = uuid("srv");
  const id = await one("INSERT INTO deploy.servers (uuid, name, ip, private_key_id, org_id) VALUES ($1, $2, $3, 7, $4)", [u, name, ip, org]);
  await admin("INSERT INTO deploy.server_settings (server_id, org_id) VALUES ($1, $2)", [id, org]);
  return { id, uuid: u };
}
async function destination(org: string, serverId: string, table: "standalone_dockers" | "swarm_dockers" = "standalone_dockers") {
  return one(`INSERT INTO deploy.${table} (uuid, name, network, server_id, org_id) VALUES ($1, 'coolify', 'coolify', $2, $3)`, [uuid("dst"), serverId, org]);
}
async function project(org: string, name = "Project") {
  const pu = uuid("prj");
  const p = await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, $2, $3)", [pu, name, org]);
  const eu = uuid("env");
  return { project: pu, projectId: p, environment: eu, id: await one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, 'production', $2, $3)", [eu, p, org]) };
}
interface ServiceOpts {
  serverId?: string | null;
  destId?: string;
  type?: string;
  raw?: string;
  compose?: string | null;
  deleted?: boolean;
}
async function service(org: string, envId: string, name: string, o: ServiceOpts = {}) {
  const u = uuid("svc");
  const id = await one(
    `INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, docker_compose, org_id, created_at, updated_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '2026-05-01 10:00:00', '2026-05-02 11:30:00', $10)`,
    [u, name, envId, o.serverId === undefined ? srv.id : o.serverId, o.destId ?? dest, o.type ?? STANDALONE, o.raw ?? "services:\n  web:\n    image: nginx:alpine\n", o.compose ?? null, org, o.deleted ? "2026-05-03 00:00:00" : null],
  );
  return { id, uuid: u, name };
}
async function serviceApp(org: string, serviceId: string, name: string, o: { status?: string; deleted?: boolean; fqdn?: string | null } = {}) {
  const u = uuid("sap");
  await one(
    `INSERT INTO deploy.service_applications (uuid, name, human_name, description, service_id, image, fqdn, status, last_online_at, org_id, created_at, updated_at, deleted_at)
     VALUES ($1, $2, $3, 'Frontend container', $4, 'nginx:alpine', $5, $6, '2026-05-02 09:15:00', $7, '2026-05-01 10:00:00', '2026-05-02 11:30:00', $8)`,
    [u, name, name.toUpperCase(), serviceId, o.fqdn === undefined ? "https://web.example.com" : o.fqdn, o.status ?? "running:healthy", org, o.deleted ? "2026-05-03 00:00:00" : null],
  );
  return u;
}
async function serviceDb(org: string, serviceId: string, name: string, o: { status?: string; deleted?: boolean } = {}) {
  const u = uuid("sdb");
  await one(
    `INSERT INTO deploy.service_databases (uuid, name, human_name, description, service_id, image, status, public_port, is_public, custom_type, org_id, created_at, updated_at, deleted_at)
     VALUES ($1, $2, 'Database', 'Primary DB', $3, 'postgres:16', $4, 5433, true, 'postgresql', $5, '2026-05-01 10:00:00', '2026-05-02 11:30:00', $6)`,
    [u, name, serviceId, o.status ?? "running:healthy", org, o.deleted ? "2026-05-03 00:00:00" : null],
  );
  return u;
}

let srv: Awaited<ReturnType<typeof server>>;
let dest: string;
let env1: Awaited<ReturnType<typeof project>>;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.services, deploy.service_applications, deploy.service_databases, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.environment_variables, deploy.shared_environment_variables",
  );
  srv = await server(A);
  dest = await destination(A, srv.id);
  env1 = await project(A);
});

const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: TEST_KEK } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

async function run(tool: string, args: Record<string, unknown> = {}, opts: { sensitive?: boolean } = {}): Promise<NativeToolResult> {
  const sensitive = opts.sensitive ?? false;
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, {
    method: "POST",
    body: JSON.stringify({ args, can_read_sensitive: sensitive, abilities: sensitive ? ["read", "read:sensitive"] : ["read"] }),
  });
  const res = await handleMcpTool(req, env, A, ORG_A, tool, runner as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
async function body(tool: string, args: Record<string, unknown> = {}, opts: { sensitive?: boolean } = {}): Promise<Record<string, any>> {
  const r = await run(tool, args, opts);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const errorOf = async (tool: string, args: Record<string, unknown>) => {
  const r = await run(tool, args);
  return r.ok ? null : r.error;
};
const uuids = (b: Record<string, any>) => (b.data as Array<{ uuid: string }>).map((x) => x.uuid);

describe("list_services", () => {
  it("lists the org's services (not deleted) by name with their project and environment", async () => {
    const b2 = await service(A, env1.id, "beta");
    const a1 = await service(A, env1.id, "alpha");
    await serviceApp(A, a1.id, "web");
    await service(A, env1.id, "gone", { deleted: true });
    const other = await project(B);
    const bSrv = await server(B);
    await service(B, other.id, "theirs", { serverId: bSrv.id, destId: await destination(B, bSrv.id) });
    const b = await body("list_services");
    expect(uuids(b)).toEqual([a1.uuid, b2.uuid]);
    expect(b.data[0]).toEqual({ uuid: a1.uuid, name: "alpha", status: "running:healthy", project_uuid: env1.project, project_name: "Project", environment_name: "production", environment_uuid: env1.environment });
    expect(b._pagination.total).toBe(2);
  });

  it("filters by project, environment, server (its own, standalone and swarm destinations) and name", async () => {
    const env2 = await project(A, "Second");
    const s1 = await service(A, env1.id, "one");
    const s2 = await service(A, env2.id, "two-web");
    const other = await server(A, "other");
    const swarm = await destination(A, other.id, "swarm_dockers");
    const s3 = await service(A, env1.id, "three", { serverId: null, destId: swarm, type: SWARM });
    const s4 = await service(A, env1.id, "four", { serverId: other.id });
    expect(uuids(await body("list_services", { project_uuid: env2.project }))).toEqual([s2.uuid]);
    expect(uuids(await body("list_services", { environment_uuid: env1.environment }))).toEqual([s4.uuid, s1.uuid, s3.uuid]);
    expect(uuids(await body("list_services", { server_uuid: other.uuid }))).toEqual([s4.uuid, s3.uuid]);
    expect(uuids(await body("list_services", { name: "WEB" }))).toEqual([s2.uuid]);
    expect((await body("list_services", { project_uuid: "nope" })).data).toEqual([]);
    expect((await body("list_services", { server_uuid: "nope" })).data).toEqual([]);
    expect((await body("list_services", { name: "web" }))._pagination).toMatchObject({ total: 1 });
  });

  it("filters by its computed status before pagination", async () => {
    await service(A, env1.id, "Matching service");
    await service(A, env1.id, "Another service");
    const running = await service(A, env1.id, "Running service");
    await serviceApp(A, running.id, "web");
    const b = await body("list_services", { status: "unknown", per_page: 1 });
    expect(b._pagination.total).toBe(2);
    expect(b.data).toHaveLength(1);
    expect(b.data[0].status).toContain("unknown");
    expect(b.data[0].name).toBe("Another service");
    expect(uuids(await body("list_services", { status: "RUNNING" }))).toEqual([running.uuid]);
  });

  it("rejects a filter that is not a non-empty string", async () => {
    expect(await errorOf("list_services", { project_uuid: "" })).toBe("project_uuid must be a non-empty string.");
    expect(await errorOf("list_services", { environment_uuid: 1 })).toBe("environment_uuid must be a non-empty string.");
    expect(await errorOf("list_services", { server_uuid: "" })).toBe("server_uuid must be a non-empty string.");
    expect(await errorOf("list_services", { status: " " })).toBe("status must be a non-empty string.");
    expect(await errorOf("list_services", { name: "" })).toBe("name argument must be a non-empty string.");
  });
});

describe("get_service", () => {
  const compose = { raw: "services:\n  app:\n    image: nginx\n    environment:\n      - OBSOLETE=1\n", compose: "services:\n  app:\n    image: nginx\n" };

  it("does not return the server of the service, nor its ids", async () => {
    await admin("UPDATE deploy.servers SET ip = '203.0.113.77' WHERE id = $1", [srv.id]);
    const s = await service(A, env1.id, "stack", compose);
    const b = await body("get_service", { uuid: s.uuid });
    expect(b.data.uuid).toBe(s.uuid);
    expect(b.data).toHaveProperty("server_status", false);
    expect(b.data).not.toHaveProperty("server");
    expect(b.data).not.toHaveProperty("id");
    expect(b.data).not.toHaveProperty("environment_id");
    expect(b.data.created_at).toBe("2026-05-01T10:00:00.000000Z");
    expect(JSON.stringify(b.data)).not.toContain("203.0.113.77");
    expect(b.data).not.toHaveProperty("docker_compose_raw");
    expect(b.data).not.toHaveProperty("docker_compose");
    expect(b._actions.map((a: { tool: string }) => a.tool)).toContain("get_service");
  });

  it("returns the compose files to a read:sensitive token", async () => {
    const s = await service(A, env1.id, "stack", compose);
    const b = await body("get_service", { uuid: s.uuid }, { sensitive: true });
    expect(b.data).toMatchObject({ docker_compose_raw: compose.raw, docker_compose: compose.compose });
  });

  it("hides locked shared variable values in the generated compose", async () => {
    await withOrg(ex, A, async (tx) => {
      const value = await columnCipher(tx, A, TEST_KEK, "shared_environment_variables.value").encrypt("locked-team-secret-value");
      await tx.execute("INSERT INTO deploy.shared_environment_variables (key, value, type, is_shown_once, org_id) VALUES ('LOCKED_TEAM_SECRET', $1, 'team', true, $2)", [value, A]);
    });
    const s = await service(A, env1.id, "stack", {
      raw: "services:\n  app:\n    image: nginx\n    environment:\n      FOO: '{{team.LOCKED_TEAM_SECRET}}'\n",
      compose: "services:\n  app:\n    image: nginx\n    environment:\n      FOO: locked-team-secret-value\n",
    });
    const b = await body("get_service", { uuid: s.uuid }, { sensitive: true });
    expect(b.data.docker_compose).toContain("FOO: <locked>");
    expect(b.data.docker_compose_raw).toContain("{{team.LOCKED_TEAM_SECRET}}");
    expect(JSON.stringify(b.data)).not.toContain("locked-team-secret-value");
  });

  it("answers not found for an unknown, deleted or other org's service", async () => {
    const gone = await service(A, env1.id, "gone", { deleted: true });
    const other = await project(B);
    const bSrv = await server(B);
    const theirs = await service(B, other.id, "theirs", { serverId: bSrv.id, destId: await destination(B, bSrv.id) });
    for (const u of ["nope", gone.uuid, theirs.uuid]) {
      const r = await run("get_service", { uuid: u });
      expect(r).toEqual({ ok: false, error: `Service [${u}] not found.`, context: { resource_uuid: u } });
    }
    expect(await errorOf("get_service", {})).toBe("uuid argument is required.");
  });
});

describe("list_service_applications and list_service_databases", () => {
  it("lists the parts that are not deleted", async () => {
    const s = await service(A, env1.id, "stack");
    const web = await serviceApp(A, s.id, "web");
    await serviceApp(A, s.id, "old", { deleted: true });
    const pg = await serviceDb(A, s.id, "db");
    await serviceDb(A, s.id, "old-db", { deleted: true });
    const apps = await body("list_service_applications", { uuid: s.uuid });
    expect(apps.data).toEqual({ service_uuid: s.uuid, applications: [{ uuid: web, name: "web", human_name: "WEB", status: "running:healthy", fqdn: "https://web.example.com", image: "nginx:alpine" }] });
    const dbs = await body("list_service_databases", { uuid: s.uuid });
    expect(dbs.data).toEqual({ service_uuid: s.uuid, databases: [{ uuid: pg, name: "db", human_name: "Database", status: "running:healthy", image: "postgres:16" }] });
    expect(await errorOf("list_service_applications", { uuid: "nope" })).toBe("Service [nope] not found.");
    expect(await errorOf("list_service_databases", {})).toBe("uuid argument is required.");
  });
});

describe("get_service_application and get_service_database", () => {
  it("returns the application's field whitelist and is team scoped", async () => {
    const s = await service(A, env1.id, "stack");
    const web = await serviceApp(A, s.id, "web");
    const b = await body("get_service_application", { service_uuid: s.uuid, uuid: web });
    expect(Object.keys(b.data)).toEqual([
      "uuid", "service_uuid", "name", "human_name", "description", "status", "fqdn", "ports", "exposes", "image", "exclude_from_status",
      "required_fqdn", "is_log_drain_enabled", "is_include_timestamps", "is_gzip_enabled", "is_stripprefix_enabled", "last_online_at", "created_at", "updated_at",
    ]);
    expect(b.data).toMatchObject({ uuid: web, service_uuid: s.uuid, name: "web", human_name: "WEB", status: "running:healthy", fqdn: "https://web.example.com", image: "nginx:alpine", exclude_from_status: false, last_online_at: "2026-05-02 09:15:00", updated_at: "2026-05-02T11:30:00.000000Z" });
    expect(b._actions).toEqual([{ tool: "get_logs", args: { resource: "service_application", uuid: web, parent_uuid: s.uuid }, hint: "Container logs" }]);

    const other = await project(B);
    const bSrv = await server(B);
    const theirs = await service(B, other.id, "theirs", { serverId: bSrv.id, destId: await destination(B, bSrv.id) });
    const theirApp = await serviceApp(B, theirs.id, "theirs");
    expect(await errorOf("get_service_application", { service_uuid: theirs.uuid, uuid: theirApp })).toBe(`Service application [${theirApp}] not found.`);
    const another = await service(A, env1.id, "another");
    expect(await errorOf("get_service_application", { service_uuid: another.uuid, uuid: web })).toBe(`Service application [${web}] not found.`);
    expect(await errorOf("get_service_application", { uuid: web })).toBe("service_uuid argument is required.");
    expect(await errorOf("get_service_application", { service_uuid: s.uuid })).toBe("uuid argument is required.");
  });

  it("returns the database's field whitelist and is team scoped", async () => {
    const s = await service(A, env1.id, "stack");
    const pg = await serviceDb(A, s.id, "db");
    const b = await body("get_service_database", { service_uuid: s.uuid, uuid: pg });
    expect(Object.keys(b.data)).toEqual([
      "uuid", "service_uuid", "name", "human_name", "description", "status", "fqdn", "ports", "exposes", "image", "exclude_from_status", "public_port",
      "is_public", "is_log_drain_enabled", "is_include_timestamps", "is_gzip_enabled", "is_stripprefix_enabled", "custom_type", "last_online_at", "created_at", "updated_at",
    ]);
    expect(b.data).toMatchObject({ uuid: pg, service_uuid: s.uuid, name: "db", fqdn: null, public_port: 5433, is_public: true, custom_type: "postgresql", last_online_at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/) });
    expect(b._actions).toEqual([{ tool: "get_logs", args: { resource: "service_database", uuid: pg, parent_uuid: s.uuid }, hint: "Container logs" }]);
    const gone = await serviceDb(A, s.id, "gone", { deleted: true });
    expect(await errorOf("get_service_database", { service_uuid: s.uuid, uuid: gone })).toBe(`Service database [${gone}] not found.`);
  });
});

describe("list_service_templates", () => {
  const templates = serviceTemplates();
  const types = Object.keys(templates).sort();

  it("lists template metadata without Compose content", async () => {
    const type = Object.keys(templates)[0]!;
    const b = await body("list_service_templates", { search: type, per_page: 100 });
    expect(b.data.map((t: { type: string }) => t.type)).toContain(type);
    expect(Object.keys(b.data[0]).sort()).toEqual(["category", "documentation", "port", "slogan", "tags", "type"]);
    const raw = (templates[type] as { compose?: string }).compose;
    if (raw) expect(JSON.stringify(b)).not.toContain(raw);
    expect(b._pagination.next ?? null).toBeNull();
  });

  it("paginates in type order", async () => {
    const b = await body("list_service_templates", { per_page: 2 });
    expect(b.data.map((t: { type: string }) => t.type)).toEqual(types.slice(0, 2));
    expect(b._pagination.total).toBe(types.length);
    expect(b._pagination.next.args.page).toBe(2);
  });

  it("matches the search over name, slogan, category and tags, case-insensitively", async () => {
    const b = await body("list_service_templates", { search: "  POSTGRES ", per_page: 100 });
    expect(b.data.length).toBeGreaterThan(0);
    for (const t of b.data as Array<{ type: string; slogan: string | null; category: string | null; tags: string[] }>) {
      expect([t.type, t.slogan ?? "", t.category ?? "", t.tags.join(" ")].join(" ").toLowerCase()).toContain("postgres");
    }
    expect(b._pagination.next ?? null).toBeNull();
    expect((await body("list_service_templates", { search: "zz-no-such-template-zz" })).data).toEqual([]);
  });
});
