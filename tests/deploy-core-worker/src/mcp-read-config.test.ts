// freeploy-mcp-server MC2 (mc2-config, parts A and B): list_env_keys, list_shared_env_keys, list_storages,
// list_scheduled_tasks and list_scheduled_task_executions against a real
// Postgres with the deploy schema — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/McpReadToolsTest.php for
// these tools, through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool} and respond().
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
const STANDALONE = "App\\Models\\StandaloneDocker";
const APP = "App\\Models\\Application";

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

async function world(org: string) {
  const srv = await one("INSERT INTO deploy.servers (uuid, name, ip, private_key_id, org_id) VALUES ($1, 'localhost', '10.0.0.1', 7, $2)", [uuid("srv"), org]);
  const dest = await one("INSERT INTO deploy.standalone_dockers (uuid, name, network, server_id, org_id) VALUES ($1, 'coolify', 'coolify', $2, $3)", [uuid("dst"), srv, org]);
  const projectUuid = uuid("prj");
  const projectId = await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, 'Project', $2)", [projectUuid, org]);
  const envUuid = uuid("env");
  const envId = await one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, 'production', $2, $3)", [envUuid, projectId, org]);
  const appUuid = uuid("app");
  const appId = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, destination_id, destination_type, org_id) VALUES ($1, 'app', 'r', 'main', 'nixpacks', $2, $3, $4, $5)",
    [appUuid, envId, dest, STANDALONE, org],
  );
  return { srv, dest, projectUuid, projectId, envUuid, envId, appUuid, appId };
}
async function variable(org: string, morph: string, id: string, key: string, o: { preview?: boolean; shownOnce?: boolean; runtime?: boolean; comment?: string } = {}) {
  const u = uuid("var");
  await one(
    "INSERT INTO deploy.environment_variables (uuid, key, value, resourceable_type, resourceable_id, is_preview, is_shown_once, is_runtime, comment, org_id) VALUES ($1, $2, 'ciphertext-of-postgres://secret', $3, $4, $5, $6, $7, $8, $9)",
    [u, key, morph, id, o.preview ?? false, o.shownOnce ?? false, o.runtime ?? true, o.comment ?? null, org],
  );
  return u;
}

let w: Awaited<ReturnType<typeof world>>;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.servers, deploy.standalone_dockers, deploy.environment_variables, deploy.shared_environment_variables, deploy.services, deploy.service_applications, deploy.service_databases, deploy.standalone_postgresqls, deploy.local_persistent_volumes, deploy.local_file_volumes, deploy.scheduled_tasks, deploy.scheduled_task_executions",
  );
  w = await world(A);
});

const env = { ENVIRONMENT: "test" } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

async function run(tool: string, args: Record<string, unknown>, abilities: string[] = ["read"]): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/${tool}`, { method: "POST", body: JSON.stringify({ args, can_read_sensitive: false, abilities }) });
  const res = await handleMcpTool(req, env, A, ORG_A, tool, runner as never);
  expect(res.status).toBe(200);
  return (await res.json()) as NativeToolResult;
}
async function body(tool: string, args: Record<string, unknown>, abilities?: string[]): Promise<Record<string, any>> {
  const r = await run(tool, args, abilities);
  if (!r.ok) throw new Error(`${tool}: ${r.error}`);
  return JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as Record<string, any>;
}
const data = async (tool: string, args: Record<string, unknown>, abilities?: string[]) => (await body(tool, args, abilities)).data as Record<string, any>;
const errorOf = async (tool: string, args: Record<string, unknown>) => {
  const r = await run(tool, args);
  return r.ok ? null : r.error;
};

describe("list_env_keys", () => {
  it("never returns values and is team scoped", async () => {
    const url = await variable(A, APP, w.appId, "DATABASE_URL", { shownOnce: true, comment: "primary" });
    const prev = await variable(A, APP, w.appId, "PREVIEW_ONLY", { preview: true, runtime: false });
    const d = await data("list_env_keys", { resource: "application", uuid: w.appUuid });
    expect(d).toEqual({
      resource: "application",
      uuid: w.appUuid,
      keys: [
        { uuid: url, key: "DATABASE_URL", is_preview: false, is_literal: false, is_multiline: false, is_runtime: true, is_buildtime: true, is_shown_once: true, comment: "primary" },
        { uuid: prev, key: "PREVIEW_ONLY", is_preview: true, is_literal: false, is_multiline: false, is_runtime: false, is_buildtime: true, is_shown_once: false, comment: null },
      ],
    });
    expect(JSON.stringify(d)).not.toContain("postgres://secret");
    expect(JSON.stringify(d)).not.toContain('"value"');

    const theirs = await world(B);
    expect(await errorOf("list_env_keys", { resource: "application", uuid: theirs.appUuid })).toBe(`Application [${theirs.appUuid}] not found.`);
  });

  it("lists a database's and a service's keys, and validates its arguments", async () => {
    const pg = uuid("pgs");
    const pgId = await one(
      "INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, environment_id, destination_id, destination_type, org_id) VALUES ($1, 'pg', 'x', $2, $3, $4, $5)",
      [pg, w.envId, w.dest, STANDALONE, A],
    );
    await variable(A, "App\\Models\\StandalonePostgresql", pgId, "PG_KEY");
    expect((await data("list_env_keys", { resource: "database", uuid: pg })).keys.map((k: { key: string }) => k.key)).toEqual(["PG_KEY"]);
    const svc = uuid("svc");
    const svcId = await one("INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ($1, 'svc', $2, $3, $4, $5, 'services: {}', $6)", [svc, w.envId, w.srv, w.dest, STANDALONE, A]);
    await variable(A, "App\\Models\\Service", svcId, "SVC_KEY");
    expect((await data("list_env_keys", { resource: "service", uuid: svc })).keys.map((k: { key: string }) => k.key)).toEqual(["SVC_KEY"]);
    expect(await errorOf("list_env_keys", { resource: "server", uuid: "x" })).toBe("resource must be one of: application, database, service.");
    expect(await errorOf("list_env_keys", { resource: "database" })).toBe("uuid argument is required.");
    expect(await errorOf("list_env_keys", { resource: "database", uuid: "nope" })).toBe("Database [nope] not found.");
  });
});

describe("list_shared_env_keys", () => {
  async function shared(org: string, type: string, col: string | null, id: string | null, key: string, shownOnce = false) {
    await one(`INSERT INTO deploy.shared_environment_variables (key, value, type, ${col ?? "project_id"}, is_shown_once, org_id) VALUES ($1, 'https://secret.example.com', $2, $3, $4, $5)`, [key, type, col ? id : null, shownOnce, org]);
  }

  it("returns a project's names without values and is team scoped", async () => {
    await shared(A, "project", "project_id", w.projectId, "SHARED_API_URL", true);
    await shared(A, "project", "project_id", w.projectId, "ALPHA");
    await shared(A, "environment", "environment_id", w.envId, "ENV_ONLY");
    const d = await data("list_shared_env_keys", { scope: "project", uuid: w.projectUuid });
    expect(d.scope).toBe("project");
    expect(d.keys).toEqual([
      { key: "ALPHA", is_literal: false, is_multiline: false, is_shown_once: false, comment: null, type: "project" },
      { key: "SHARED_API_URL", is_literal: false, is_multiline: false, is_shown_once: true, comment: null, type: "project" },
    ]);
    expect(JSON.stringify(d)).not.toContain("secret.example.com");
    const theirs = await world(B);
    expect(await errorOf("list_shared_env_keys", { scope: "project", uuid: theirs.projectUuid })).toBe(`Project [${theirs.projectUuid}] not found.`);
  });

  it("resolves an environment by uuid, or by name under project_uuid, and answers its uuid", async () => {
    await shared(A, "environment", "environment_id", w.envId, "ENV_ONLY");
    expect((await data("list_shared_env_keys", { scope: "environment", uuid: w.envUuid })).keys.map((k: { key: string }) => k.key)).toEqual(["ENV_ONLY"]);
    const byName = await data("list_shared_env_keys", { scope: "environment", uuid: "production", project_uuid: w.projectUuid });
    expect(byName.uuid).toBe(w.envUuid);
    expect(byName.keys.map((k: { key: string }) => k.key)).toEqual(["ENV_ONLY"]);
    expect(await errorOf("list_shared_env_keys", { scope: "environment", uuid: "production" })).toBe("Environment [production] not found.");
    expect(await errorOf("list_shared_env_keys", { scope: "team", uuid: "x" })).toBe("scope must be project or environment.");
    expect(await errorOf("list_shared_env_keys", { scope: "project" })).toBe("uuid argument is required.");
  });
});

describe("list_storages", () => {
  it("lists an application's persistent and file storages, never the file contents", async () => {
    await one("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, host_path, resource_type, resource_id, org_id) VALUES ('pv1', 'data', '/data', '/srv/data', $1, $2, $3)", [APP, w.appId, A]);
    await one("INSERT INTO deploy.local_file_volumes (uuid, fs_path, mount_path, content, is_directory, resource_type, resource_id, org_id) VALUES ('fv1', '/srv/app.conf', '/etc/app.conf', 'secret-file-content', false, $1, $2, $3)", [APP, w.appId, A]);
    const d = await data("list_storages", { resource: "application", uuid: w.appUuid });
    expect(d).toEqual({
      resource: "application",
      uuid: w.appUuid,
      persistent_storages: [{ uuid: "pv1", name: "data", mount_path: "/data", host_path: "/srv/data", is_directory: null }],
      file_storages: [{ uuid: "fv1", name: null, mount_path: "/etc/app.conf", is_directory: false }],
    });
    expect(JSON.stringify(d)).not.toContain("secret-file-content");
  });

  it("aggregates a service's parts' persistent storages with their owner", async () => {
    const svc = uuid("svc");
    const svcId = await one("INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ($1, 'svc', $2, $3, $4, $5, 'services: {}', $6)", [svc, w.envId, w.srv, w.dest, STANDALONE, A]);
    const web = uuid("sap");
    const webId = await one("INSERT INTO deploy.service_applications (uuid, name, service_id, org_id) VALUES ($1, 'web', $2, $3)", [web, svcId, A]);
    const sdb = uuid("sdb");
    const sdbId = await one("INSERT INTO deploy.service_databases (uuid, name, service_id, org_id) VALUES ($1, 'db', $2, $3)", [sdb, svcId, A]);
    await one("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, host_path, resource_type, resource_id, org_id) VALUES ('pvd', 'pgdata', '/var/lib/postgresql', NULL, 'App\\Models\\ServiceDatabase', $1, $2)", [sdbId, A]);
    await one("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, host_path, resource_type, resource_id, org_id) VALUES ('pvw', 'web-data', '/data', NULL, 'App\\Models\\ServiceApplication', $1, $2)", [webId, A]);
    const d = await data("list_storages", { resource: "service", uuid: svc });
    expect(d.persistent_storages).toEqual([
      { uuid: "pvw", name: "web-data", mount_path: "/data", host_path: null, owner: `service_application:${web}` },
      { uuid: "pvd", name: "pgdata", mount_path: "/var/lib/postgresql", host_path: null, owner: `service_database:${sdb}` },
    ]);
    expect(d.file_storages).toEqual([]);
    const theirs = await world(B);
    expect(await errorOf("list_storages", { resource: "application", uuid: theirs.appUuid })).toBe(`Application [${theirs.appUuid}] not found.`);
  });
});

describe("list_scheduled_tasks", () => {
  async function task(org: string, col: "application_id" | "service_id", id: string, name: string, command: string) {
    const u = uuid("tsk");
    await one(`INSERT INTO deploy.scheduled_tasks (uuid, name, command, frequency, enabled, timeout, ${col}, org_id) VALUES ($1, $2, $3, '0 2 * * *', true, 3600, $4, $5)`, [u, name, command, id, org]);
    return u;
  }

  it("omits command without sensitive read ability", async () => {
    const t = await task(A, "application_id", w.appId, "nightly-backup", "pg_dump --flag=redactme01");
    const readOnly = await data("list_scheduled_tasks", { resource: "application", uuid: w.appUuid });
    expect(readOnly).toEqual({
      resource: "application",
      uuid: w.appUuid,
      tasks: [{ uuid: t, name: "nightly-backup", enabled: true, frequency: "0 2 * * *", container: null, timeout: 3600, use_shell: true, command_included: false }],
      command_included: false,
    });
    expect(JSON.stringify(readOnly)).not.toContain("redactme01");

    const sensitive = await data("list_scheduled_tasks", { resource: "application", uuid: w.appUuid }, ["read", "read:sensitive"]);
    expect(sensitive.command_included).toBe(true);
    expect(sensitive.tasks[0].command_included).toBe(true);
    expect(sensitive.tasks[0].command).toContain("pg_dump");
    expect((await data("list_scheduled_tasks", { resource: "application", uuid: w.appUuid }, ["root"])).command_included).toBe(true);
  });

  it("lists a service's tasks, validates its arguments and is team scoped", async () => {
    const svc = uuid("svc");
    const svcId = await one("INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ($1, 'svc', $2, $3, $4, $5, 'services: {}', $6)", [svc, w.envId, w.srv, w.dest, STANDALONE, A]);
    await task(A, "service_id", svcId, "cleanup", "rm -rf /tmp/x");
    await task(A, "application_id", w.appId, "other", "echo");
    expect((await data("list_scheduled_tasks", { resource: "service", uuid: svc })).tasks.map((t: { name: string }) => t.name)).toEqual(["cleanup"]);
    expect(await errorOf("list_scheduled_tasks", { resource: "database", uuid: svc })).toBe("resource must be one of: application, service.");
    expect(await errorOf("list_scheduled_tasks", { resource: "service" })).toBe("uuid argument is required.");
    const theirs = await world(B);
    await task(B, "application_id", theirs.appId, "theirs", "echo");
    expect(await errorOf("list_scheduled_tasks", { resource: "application", uuid: theirs.appUuid })).toBe(`Application [${theirs.appUuid}] not found.`);
  });
});

describe("list_scheduled_task_executions", () => {
  async function task(org: string, appId: string) {
    const u = uuid("tsk");
    const id = await one("INSERT INTO deploy.scheduled_tasks (uuid, name, command, frequency, enabled, timeout, application_id, org_id) VALUES ($1, 'exec-history', 'echo ok', '0 1 * * *', true, 60, $2, $3)", [u, appId, org]);
    return { u, id };
  }
  const execution = (taskId: string, status: string, message: string, createdAt: string) =>
    one("INSERT INTO deploy.scheduled_task_executions (uuid, status, message, scheduled_task_id, created_at, updated_at, org_id) VALUES ($1, $2, $3, $4, $5, $5, $6)", [uuid("exe"), status, message, taskId, createdAt, A]);

  it("returns newest first across pages", async () => {
    const t = await task(A, w.appId);
    await execution(t.id, "success", "older-run", "2026-01-01 10:00:00");
    await execution(t.id, "failed", "newer-run", "2026-01-01 11:00:00");
    const args = { resource: "application", uuid: w.appUuid, task_uuid: t.u, per_page: 1 };

    const page1 = await body("list_scheduled_task_executions", { ...args, page: 1 });
    expect(page1.data.message_included).toBe(false);
    expect(page1.data.executions).toHaveLength(1);
    expect(page1.data.executions[0]).toEqual({ uuid: expect.any(String), status: "failed", message_included: false, created_at: "2026-01-01T11:00:00.000000Z", updated_at: "2026-01-01T11:00:00.000000Z" });
    expect(page1._pagination.total).toBe(2);
    expect(page1._pagination.next).toEqual({ tool: "list_scheduled_task_executions", args: { resource: "application", uuid: w.appUuid, task_uuid: t.u, page: 2, per_page: 1 } });

    const page2 = await body("list_scheduled_task_executions", { ...args, page: 2 });
    expect(page2.data.executions[0].status).toBe("success");
    expect(page2.data.executions[0]).not.toHaveProperty("message");

    const sensitive = await data("list_scheduled_task_executions", { ...args, page: 1 }, ["read", "read:sensitive"]);
    expect(sensitive.message_included).toBe(true);
    expect(sensitive.executions[0].message).toBe("newer-run");
  });

  it("redacts secret-like values in messages with sensitive read", async () => {
    const t = await task(A, w.appId);
    await execution(t.id, "failed", "backup failed password=redactme01\n", "2026-01-01 10:00:00");
    const d = await data("list_scheduled_task_executions", { resource: "application", uuid: w.appUuid, task_uuid: t.u }, ["read", "read:sensitive"]);
    expect(d.message_included).toBe(true);
    expect(d.executions[0].message).not.toContain("redactme01");
    expect(d.executions[0].message).toContain("password=");
    expect(d.executions[0].message).toContain("<REDACTED>");
  });

  it("validates its arguments in order and finds the task only under its resource", async () => {
    const t = await task(A, w.appId);
    expect(await errorOf("list_scheduled_task_executions", { resource: "application", uuid: "missing" })).toBe("task_uuid argument is required.");
    expect(await errorOf("list_scheduled_task_executions", { resource: "application", uuid: "missing", task_uuid: t.u })).toBe("Application [missing] not found.");
    const svc = uuid("svc");
    await one("INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ($1, 'svc', $2, $3, $4, $5, 'services: {}', $6)", [svc, w.envId, w.srv, w.dest, STANDALONE, A]);
    expect(await errorOf("list_scheduled_task_executions", { resource: "service", uuid: svc, task_uuid: t.u })).toBe(`Scheduled task [${t.u}] not found.`);
  });
});
