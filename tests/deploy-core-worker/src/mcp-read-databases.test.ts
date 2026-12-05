// freeploy-mcp-server MC2 (mc2-databases): list_databases, get_database, list_database_backups and list_backup_executions
// against a real Postgres with the deploy schema — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpReadToolsTest.php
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
const POSTGRES = "App\\Models\\StandalonePostgresql";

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

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.application_previews, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.additional_destinations, deploy.tags, deploy.taggables, deploy.standalone_postgresqls, deploy.standalone_redis, deploy.s3_storages, deploy.scheduled_database_backups, deploy.scheduled_database_backup_s3_storage, deploy.scheduled_database_backup_executions",
  );
  srv = await server(A);
  dest = await destination(A, srv.id);
  env1 = await project(A);
  await application(A, env1.id, dest, "app");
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

async function postgres(org: string, envId: string, destId: string, name: string, extra: { status?: string; type?: string; conf?: string; runOptions?: string } = {}) {
  const u = uuid("pgs");
  const id = await one(
    "INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, status, environment_id, destination_id, destination_type, postgres_conf, custom_docker_run_options, org_id, created_at, updated_at) VALUES ($1, $2, 'database-password', $3, $4, $5, $6, $7, $8, $9, '2026-05-01 10:00:00', '2026-05-01 10:00:00')",
    [u, name, extra.status ?? "exited", envId, destId, extra.type ?? STANDALONE, extra.conf ?? null, extra.runOptions ?? null, org],
  );
  return { id, uuid: u, name };
}
const names = (b: Record<string, any>) => (b.data as Array<{ name: string }>).map((x) => x.name);

describe("list_databases (McpReadToolsTest)", () => {
  it("registers the four native tools", () => {
    for (const t of ["list_databases", "get_database", "list_database_backups", "list_backup_executions"]) expect(NATIVE_TOOLS[t]).toBeDefined();
  });

  it("filters by project, name, status, and server and is team scoped", async () => {
    const matching = await postgres(A, env1.id, dest, "prod-postgres", { status: "running:healthy" });
    const otherName = await postgres(A, env1.id, dest, "dev-redis-like", { status: "exited:unhealthy" });
    const otherProject = await project(A, "Other");
    const otherProjectDb = await postgres(A, otherProject.id, dest, "other-project-db", { status: "running:healthy" });
    const s = await server(B);
    const d = await destination(B, s.id);
    const e = await project(B);
    const foreign = await postgres(B, e.id, d, "foreign-db", { status: "running:healthy" });

    const all = uuids(await body("list_databases"));
    expect(all).toEqual(expect.arrayContaining([matching.uuid, otherName.uuid, otherProjectDb.uuid]));
    expect(all).not.toContain(foreign.uuid);
    const byProject = uuids(await body("list_databases", { project_uuid: env1.project }));
    expect(byProject).toEqual([otherName.uuid, matching.uuid]);
    expect(uuids(await body("list_databases", { environment_uuid: otherProject.environment }))).toEqual([otherProjectDb.uuid]);
    expect(uuids(await body("list_databases", { name: "prod-" }))).toEqual([matching.uuid]);
    expect(uuids(await body("list_databases", { status: "exited" }))).toEqual([otherName.uuid]);
    expect(uuids(await body("list_databases", { server_uuid: srv.uuid }))).toEqual(expect.arrayContaining([matching.uuid, otherName.uuid]));
    expect((await body("list_databases", { server_uuid: s.uuid })).data).toEqual([]);
    expect((await body("list_databases", { project_uuid: e.project })).data).toEqual([]);
    expect((await body("list_databases", { environment_uuid: e.environment })).data).toEqual([]);
  });

  it("returns the summary shape, across engines", async () => {
    const pg = await postgres(A, env1.id, dest, "b-postgres", { status: "running:healthy" });
    const ru = uuid("red");
    await admin("INSERT INTO deploy.standalone_redis (uuid, name, status, environment_id, destination_id, destination_type, org_id) VALUES ($1, 'a-redis', 'exited', $2, $3, $4, $5)", [ru, env1.id, dest, STANDALONE, A]);
    const b = await body("list_databases");
    expect(b.data).toEqual([
      { uuid: ru, name: "a-redis", status: "exited", type: "standalone-redis", project_uuid: env1.project, project_name: "Project" },
      { uuid: pg.uuid, name: "b-postgres", status: "running:healthy", type: "standalone-postgresql", project_uuid: env1.project, project_name: "Project" },
    ]);
    expect(b._pagination).toMatchObject({ total: 2 });
  });

  it("server_uuid filters use destination type", async () => {
    const other = await server(A, "other");
    const otherStandalone = await destination(A, other.id);
    const swarm = await destination(A, srv.id, "swarm_dockers", otherStandalone);
    const swarmDb = await postgres(A, env1.id, swarm, "swarm-list-db", { type: SWARM });
    const otherDb = await postgres(A, env1.id, otherStandalone, "other-server-list-db");
    expect(uuids(await body("list_databases", { server_uuid: srv.uuid }))).toEqual([swarmDb.uuid]);
    expect(uuids(await body("list_databases", { server_uuid: other.uuid }))).toEqual([otherDb.uuid]);
  });

  it("paginates at the query layer", async () => {
    for (const name of ["gamma-db", "alpha-db", "beta-db"]) await postgres(A, env1.id, dest, name);
    const p1 = await body("list_databases", { per_page: 2, page: 1 });
    expect(p1._pagination.total).toBe(3);
    expect(names(p1)).toEqual(["alpha-db", "beta-db"]);
    expect(names(await body("list_databases", { per_page: 2, page: 2 }))).toEqual(["gamma-db"]);
  });

  it("skips deleted databases and validates its filters", async () => {
    const gone = await postgres(A, env1.id, dest, "gone");
    await admin("UPDATE deploy.standalone_postgresqls SET deleted_at = now() WHERE id = $1", [gone.id]);
    expect((await body("list_databases")).data).toEqual([]);
    expect(await errorOf("list_databases", { project_uuid: "" })).toBe("project_uuid must be a non-empty string.");
    expect(await errorOf("list_databases", { environment_uuid: 3 })).toBe("environment_uuid must be a non-empty string.");
    expect(await errorOf("list_databases", { server_uuid: "" })).toBe("server_uuid must be a non-empty string.");
    expect(await errorOf("list_databases", { status: " " })).toBe("status must be a non-empty string.");
    expect(await errorOf("list_databases", { name: "" })).toBe("name argument must be a non-empty string.");
  });
});

describe("get_database (McpReadToolsTest)", () => {
  it("returns custom configuration to a read:sensitive token", async () => {
    const db = await postgres(A, env1.id, dest, "Configured database", { conf: "max_connections = 200", runOptions: "--shm-size 1g" });
    const b = await body("get_database", { uuid: db.uuid }, { sensitive: true });
    expect(b.data).toMatchObject({ postgres_conf: "max_connections = 200", custom_docker_run_options: "--shm-size 1g" });
    expect(b.data).not.toHaveProperty("postgres_password");
  });

  it("omits configuration blobs that can contain secrets", async () => {
    const db = await postgres(A, env1.id, dest, "Secret-bearing config", { conf: "primary_conninfo = 'password=database-config-secret'", runOptions: "--env API_TOKEN=database-config-secret" });
    const b = await body("get_database", { uuid: db.uuid });
    const raw = JSON.stringify(b);
    expect(b.data.uuid).toBe(db.uuid);
    for (const s of ["database-config-secret", "postgres_conf", "custom_docker_run_options", "database-password", "internal_db_url", "destination"]) expect(raw).not.toContain(s);
    expect(b.data).toMatchObject({ name: "Secret-bearing config", status: "exited:unhealthy", database_type: "standalone-postgresql", server_status: false });
    expect(Object.keys(b.data).slice(-2)).toEqual(["database_type", "server_status"]);
    expect((b._actions as Array<{ tool: string }>).map((a) => a.tool)).toContain("get_database");
  });

  it("rejects a missing, unknown or other team's uuid", async () => {
    expect(await errorOf("get_database", {})).toBe("uuid argument is required.");
    expect(await errorOf("get_database", { uuid: "nope" })).toBe("Database [nope] not found.");
    const s = await server(B);
    const d = await destination(B, s.id);
    const e = await project(B);
    const foreign = await postgres(B, e.id, d, "foreign");
    expect(await errorOf("get_database", { uuid: foreign.uuid })).toBe(`Database [${foreign.uuid}] not found.`);
  });
});

describe("list_database_backups and list_backup_executions (McpReadToolsTest)", () => {
  async function backup(dbId: string, extra: { s3?: string | null } = {}) {
    const u = uuid("bkp");
    const id = await one(
      "INSERT INTO deploy.scheduled_database_backups (uuid, frequency, save_s3, s3_storage_id, database_id, database_type, org_id, created_at, updated_at) VALUES ($1, '0 0 * * *', $2, $3, $4, $5, $6, '2026-05-01 10:00:00', '2026-05-01 10:00:00')",
      [u, extra.s3 ? true : false, extra.s3 ?? null, dbId, POSTGRES, A],
    );
    return { id, uuid: u };
  }

  it("list_database_backups returns every S3 destination primary first", async () => {
    const db = await postgres(A, env1.id, dest, "multi-s3-db");
    const storage = async (name: string) => {
      const u = uuid("s3s");
      return { uuid: u, id: await one("INSERT INTO deploy.s3_storages (uuid, name, region, key, secret, bucket, endpoint, org_id) VALUES ($1, $2, 'us-east-1', 'key', 'secret', $3, 'https://s3.example.com', $4)", [u, name, name, A]) };
    };
    const first = await storage("first");
    const second = await storage("second");
    const b = await backup(db.id, { s3: second.id });
    for (const s of [first, second]) await admin("INSERT INTO deploy.scheduled_database_backup_s3_storage (scheduled_database_backup_id, s3_storage_id, org_id) VALUES ($1, $2, $3)", [b.id, s.id, A]);
    const listed = (await body("list_database_backups", { uuid: db.uuid })).data;
    expect(listed).toEqual({
      database_uuid: db.uuid,
      backups: [
        {
          uuid: b.uuid,
          enabled: true,
          frequency: "0 0 * * *",
          database_backup_retention_amount_locally: 0,
          save_s3: true,
          s3_storage_uuid: second.uuid,
          s3_storage_uuids: [second.uuid, first.uuid],
          created_at: "2026-05-01T10:00:00.000000Z",
          updated_at: "2026-05-01T10:00:00.000000Z",
        },
      ],
    });
    expect(await errorOf("list_database_backups", { uuid: "nope" })).toBe("Database [nope] not found.");
  });

  it("list_backup_executions omits messages without sensitive read and redacts when included", async () => {
    const db = await postgres(A, env1.id, dest, "backup-msg-db");
    const b = await backup(db.id);
    const exec = (u: string, status: string, message: string, size: string, filename: string, at: string) =>
      admin("INSERT INTO deploy.scheduled_database_backup_executions (uuid, scheduled_database_backup_id, status, message, size, filename, created_at, updated_at, org_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)", [u, b.id, status, message, size, filename, at, A]);
    await exec("ex-older", "success", "older backup ok", "100", "old.sql.gz", "2026-05-01 08:00:00");
    await exec("ex-newer", "failed", "backup failed password=redactme01\n", "0", "new.sql.gz", "2026-05-01 09:00:00");

    const read = await body("list_backup_executions", { database_uuid: db.uuid, scheduled_backup_uuid: b.uuid, page: 1, per_page: 1 });
    expect(read.data.message_included).toBe(false);
    expect(read.data.executions).toEqual([{ uuid: "ex-newer", status: "failed", message_included: false, size: 0, filename: "new.sql.gz", created_at: "2026-05-01T09:00:00.000000Z", updated_at: "2026-05-01T09:00:00.000000Z" }]);
    expect(read._pagination.total).toBe(2);
    expect(read._pagination.next.args).toEqual({ page: 2, per_page: 1, database_uuid: db.uuid, scheduled_backup_uuid: b.uuid });

    const sensitive = await body("list_backup_executions", { database_uuid: db.uuid, scheduled_backup_uuid: b.uuid }, { sensitive: true });
    expect(sensitive.data.message_included).toBe(true);
    const [newer, older] = sensitive.data.executions;
    expect(newer.message).toContain("backup failed");
    expect(newer.message).not.toContain("redactme01");
    expect(older).toMatchObject({ uuid: "ex-older", message: "older backup ok", size: 100 });

    expect(await errorOf("list_backup_executions", { database_uuid: db.uuid })).toBe("scheduled_backup_uuid argument is required.");
    expect(await errorOf("list_backup_executions", { scheduled_backup_uuid: b.uuid })).toBe("database_uuid argument is required.");
    expect(await errorOf("list_backup_executions", { database_uuid: db.uuid, scheduled_backup_uuid: "nope" })).toBe("Backup schedule [nope] not found.");
    const otherDb = await postgres(A, env1.id, dest, "other-db");
    expect(await errorOf("list_backup_executions", { database_uuid: otherDb.uuid, scheduled_backup_uuid: b.uuid })).toBe(`Backup schedule [${b.uuid}] not found.`);
  });
});
