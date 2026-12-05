// freeploy-mcp-server MC2 (mc2-databases-services): get_logs against a real Postgres with the deploy schema and a stub
// of the server's SSH remote — the cases of coollabsio/coolify@91b7e3e:tests/Feature/Mcp/{McpReadToolsTest,
// McpImproveTest,McpLogRedactionTest}.php for this tool, through deploy-core's POST /v1/internal/mcp/{org}/tools/{tool}.
// The token's ability (read:sensitive) and the tool's registration are the edge's (tests/api-edge/src/mcp.test.ts).
import type { PGlite } from "@electric-sql/pglite";
import { asPlatformAdmin, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fromWire, respond, type NativeToolResult } from "@saas/contracts/coolify-mcp";
import { handleMcpTool } from "@deploy-core-worker/mcp/native";
import { normalizeMcpLogLines } from "@deploy-core-worker/mcp/tools/logs";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import { serverSettingsContextOf } from "@deploy-core-worker/handlers/server-settings";
import type { Env } from "@deploy-core-worker/env";
import { deployDatabase, executor } from "./pglite-deploy.js";

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const ORG_A = "org_0000000000004000800000000000000a";
const STANDALONE = "App\\Models\\StandaloneDocker";
/** The 32-byte key the API tests encrypt with (api-v1-database.ts). */
const KEK = Buffer.from(new Uint8Array(32).fill(7)).toString("base64");
const CANARY = "coolify-canary-mcp-env-value";
/** SensitiveDataRedactor::REDACTED */
const REDACTED = "<REDACTED>";
/** The read tools a read + read:sensitive token sees (control is a deploy tool). */
const VISIBLE = ["list_unhealthy_resources", "list_deployments", "get_deployment", "get_application", "get_database", "get_service", "get_logs"];

let db: PGlite;
let ex: TransactionalSqlExecutor;
const admin = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []) => asPlatformAdmin(ex, async (tx) => (await tx.execute<T>(sql, params)).rows);
const one = async (sql: string, params: unknown[] = []) => String((await admin<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id);

let n = 0;
const uuid = (prefix: string) => `${prefix}${String(++n).padStart(24 - prefix.length, "0")}`;

async function server(org: string, reachable = true) {
  const u = uuid("srv");
  const id = await one("INSERT INTO deploy.servers (uuid, name, ip, private_key_id, org_id) VALUES ($1, 'localhost', '10.0.0.1', 7, $2)", [u, org]);
  await admin("INSERT INTO deploy.server_settings (server_id, is_reachable, is_usable, org_id) VALUES ($1, $2, true, $3)", [id, reachable, org]);
  const dest = await one("INSERT INTO deploy.standalone_dockers (uuid, name, network, server_id, org_id) VALUES ($1, 'coolify', 'coolify', $2, $3)", [uuid("dst"), id, org]);
  return { id, uuid: u, dest };
}
async function environment(org: string) {
  const p = await one("INSERT INTO deploy.projects (uuid, name, org_id) VALUES ($1, 'Project', $2)", [uuid("prj"), org]);
  return one("INSERT INTO deploy.environments (uuid, name, project_id, org_id) VALUES ($1, 'production', $2, $3)", [uuid("env"), p, org]);
}
async function application(org: string, envId: string, destId: string, status: string) {
  const u = uuid("app");
  const id = await one(
    "INSERT INTO deploy.applications (uuid, name, git_repository, git_branch, build_pack, environment_id, destination_id, destination_type, status, org_id) VALUES ($1, 'app', 'r', 'main', 'nixpacks', $2, $3, $4, $5, $6)",
    [u, envId, destId, STANDALONE, status, org],
  );
  return { id, uuid: u };
}
async function variable(org: string, morph: string, resourceId: string, value: string) {
  await withOrg(ex, org, async (tx) => {
    const stored = await columnCipher(tx, org, KEK, "environment_variables.value").encrypt(value);
    await tx.execute("INSERT INTO deploy.environment_variables (uuid, key, value, resourceable_type, resourceable_id, is_preview, org_id) VALUES ($5, 'MCP_CANARY', $1, $2, $3, false, $4)", [stored, morph, resourceId, org, uuid("var")]);
  });
}

let srv: Awaited<ReturnType<typeof server>>;
let env1: string;
let app: Awaited<ReturnType<typeof application>>;

beforeAll(async () => {
  db = await deployDatabase();
  ex = executor(db);
}, 120_000);
afterAll(async () => db?.close());
beforeEach(async () => {
  await ex.execute(
    "TRUNCATE deploy.projects, deploy.environments, deploy.applications, deploy.additional_destinations, deploy.servers, deploy.server_settings, deploy.standalone_dockers, deploy.swarm_dockers, deploy.environment_variables, deploy.services, deploy.service_applications, deploy.service_databases, deploy.standalone_postgresqls",
  );
  srv = await server(A);
  env1 = await environment(A);
  app = await application(A, env1, srv.dest, "running:healthy");
  await variable(A, "App\\Models\\Application", app.id, CANARY);
  sshCalls = [];
  answer = defaultAnswer();
  hasRemote = true;
});

const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: KEK } as Env;
const runner = <T>(_env: Env, orgId: string, fn: (tx: never) => Promise<T>) => withOrg(ex, orgId, fn as never);

/** The commands each call asked the server's SSH remote to run; `answer` stands for the server. */
let sshCalls: string[] = [];
let hasRemote = true;
type Answer = (command: string, throwError: boolean) => string | null;
let answer: Answer;
const defaultAnswer =
  (logs: () => string = () => "booted"): Answer =>
  (command) => {
    if (command.includes("docker ps")) return JSON.stringify({ ID: "abc123", Names: "app", Labels: "", State: "running" });
    if (command.includes("docker inspect")) return JSON.stringify({ State: { Status: "running" } });
    if (command.includes("docker logs")) return logs();
    return "";
  };
const serverSettings = (tx: SqlExecutor, orgId: string, e: Env) => ({
  ...serverSettingsContextOf(tx, orgId, e),
  remote: hasRemote
    ? async () => ({
        run: async (commands: string[], throwError = true) => {
          sshCalls.push(commands.join("\n"));
          return answer(commands.join("\n"), throwError);
        },
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      })
    : null,
});

async function run(args: Record<string, unknown>, org = A): Promise<NativeToolResult> {
  const req = new Request(`https://deploy-core.internal/v1/internal/mcp/${ORG_A}/tools/get_logs`, {
    method: "POST",
    body: JSON.stringify({ args, can_read_sensitive: true, abilities: ["read", "read:sensitive"], visible_tools: VISIBLE }),
  });
  const res = await handleMcpTool(req, env, org, ORG_A, "get_logs", runner as never, { serverSettings: serverSettings as never });
  expect(res.status).toBe(200);
  return fromWire(await res.json()) as NativeToolResult;
}
async function data(args: Record<string, unknown>): Promise<Record<string, any>> {
  const r = await run(args);
  if (!r.ok) throw new Error(r.error);
  return (JSON.parse(respond(r.data, r.actions ?? [], r.pagination ?? null).text) as { data: Record<string, any> }).data;
}

describe("get_logs", () => {
  it("reads the running application's container logs, redacted with its variables", async () => {
    answer = defaultAnswer(() => `booted with ${CANARY}`);
    const r = await run({ resource: "application", uuid: app.uuid, lines: "20", show_timestamps: "yes" });
    expect(r).toMatchObject({ ok: true, context: { resource_uuid: app.uuid } });
    const d = await data({ resource: "application", uuid: app.uuid, lines: "20", show_timestamps: "yes" });
    expect(d).toEqual({ ok: true, resource: "application", uuid: app.uuid, lines: 20, logs: `booted with ${REDACTED}`, redacted: true });
    const logsCommand = sshCalls.find((c) => c.includes("docker logs"))!;
    expect(logsCommand).toContain("docker logs -n 20 --timestamps");
    expect(logsCommand).toContain("abc123");
    expect(sshCalls.some((c) => c.includes("docker inspect") && c.includes("app"))).toBe(true);
  });

  it("redacts the application's variables in the error of a failed read", async () => {
    answer = (command, throwError) => {
      if (command.includes("docker logs") && throwError) throw new Error(`logs failed near ${CANARY}`);
      return defaultAnswer()(command, throwError);
    };
    const r = await run({ resource: "application", uuid: app.uuid });
    expect(r).toMatchObject({ ok: true, context: { resource_uuid: app.uuid, outcome: "error" } });
    const d = await data({ resource: "application", uuid: app.uuid });
    expect(d.reason).toBe("log_fetch_failed");
    expect(d.message).toBe(`logs failed near ${REDACTED}`);
    expect(JSON.stringify(d)).not.toContain(CANARY);
  });

  it("answers structured next_tools, without the tools the token cannot see, when the application is not running", async () => {
    await admin("UPDATE deploy.applications SET status = 'exited:unhealthy' WHERE id = $1", [app.id]);
    const r = await run({ resource: "application", uuid: app.uuid });
    expect(r).toMatchObject({ ok: true, context: { resource_uuid: app.uuid, outcome: "unavailable" } });
    const d = await data({ resource: "application", uuid: app.uuid });
    expect(d).toEqual({
      ok: false,
      reason: "not_running",
      message: "Resource is not running; live container logs are unavailable.",
      resource: "application",
      uuid: app.uuid,
      status: "exited:unhealthy",
      server: { uuid: srv.uuid, name: "localhost", is_reachable: true },
      next_tools: [
        { tool: "list_unhealthy_resources", args: {}, hint: "See all unhealthy resources" },
        { tool: "list_deployments", args: { application_uuid: app.uuid }, hint: "Check deploy history" },
        { tool: "get_application", args: { uuid: app.uuid }, hint: "Refresh application status" },
        { tool: "get_deployment", args: { uuid: "{deployment_uuid}", include_log_summary: true }, hint: "If a failed deploy exists, use its UUID" },
      ],
    });
    expect(sshCalls).toEqual([]);
  });

  it("answers server_unreachable before reading anything", async () => {
    await admin("UPDATE deploy.server_settings SET is_reachable = false WHERE server_id = $1", [srv.id]);
    const d = await data({ resource: "application", uuid: app.uuid });
    expect(d).toMatchObject({ ok: false, reason: "server_unreachable", message: "Destination server is not reachable from Coolify; cannot fetch live logs.", server: { is_reachable: false } });
    expect(sshCalls).toEqual([]);
  });

  it("answers log_fetch_failed with Freeploy's message where the worker has no SSH executor", async () => {
    hasRemote = false;
    const d = await data({ resource: "application", uuid: app.uuid });
    expect(d).toMatchObject({ ok: false, reason: "log_fetch_failed", message: "Reading the container logs needs the SSH executor, which is not available yet." });
  });

  it("redacts a standalone database's password in its logs and errors", async () => {
    const pg = uuid("pgs");
    await withOrg(ex, A, async (tx) => {
      const password = await columnCipher(tx, A, KEK, "standalone_postgresqls.postgres_password").encrypt("xy");
      await tx.execute(
        "INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, status, environment_id, destination_id, destination_type, org_id) VALUES ($1, 'log-redaction-database', $2, 'running:healthy', $3, $4, $5, $6)",
        [pg, password, env1, srv.dest, STANDALONE, A],
      );
    });
    answer = defaultAnswer(() => "booted xy");
    expect((await data({ resource: "database", uuid: pg })).logs).toBe(`booted ${REDACTED}`);
    expect(sshCalls.some((c) => c.includes("docker inspect") && c.includes(pg))).toBe(true);
    answer = (command, throwError) => {
      if (command.includes("docker logs") && throwError) throw new Error("failed near xy");
      return defaultAnswer()(command, throwError);
    };
    expect((await data({ resource: "database", uuid: pg })).message).toBe(`failed near ${REDACTED}`);
  });

  it("answers structured choices when the service has multiple containers", async () => {
    const svc = uuid("svc");
    const svcId = await one(
      "INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ($1, 'multi-container-svc', $2, $3, $4, $5, 'services: {}', $6)",
      [svc, env1, srv.id, srv.dest, STANDALONE, A],
    );
    const web = uuid("sap");
    await one("INSERT INTO deploy.service_applications (uuid, name, service_id, status, image, org_id) VALUES ($1, 'web', $2, 'running:healthy', 'nginx:latest', $3)", [web, svcId, A]);
    const pg = uuid("sdb");
    await one("INSERT INTO deploy.service_databases (uuid, name, service_id, status, image, org_id) VALUES ($1, 'db', $2, 'running:healthy', 'postgres:16', $3)", [pg, svcId, A]);
    const r = await run({ resource: "service", uuid: svc });
    expect(r).toMatchObject({ ok: true, context: { resource_uuid: svc, outcome: "multiple_containers" } });
    const d = await data({ resource: "service", uuid: svc });
    expect(d).toMatchObject({ ok: false, reason: "multiple_containers", message: "Service has multiple containers. Call get_logs with resource=service_application or service_database and the child uuid." });
    expect(d.choices).toEqual([
      { resource: "service_application", uuid: web, name: "web" },
      { resource: "service_database", uuid: pg, name: "db" },
    ]);
    expect(d.next_tools.map((t: { tool: string }) => t.tool)).toEqual(["list_unhealthy_resources", "list_deployments", "get_service"]);

    // A part's logs: its container is `{name}-{service uuid}`.
    const part = await data({ resource: "service_application", uuid: web, parent_uuid: svc });
    expect(part).toMatchObject({ ok: true, resource: "service_application", uuid: web, logs: "booted" });
    expect(sshCalls.some((c) => c.includes(`docker logs -n 100 'web-${svc}'`) || c.includes(`web-${svc}`))).toBe(true);
    expect((await run({ resource: "service_application", uuid: web, parent_uuid: "other" })).ok).toBe(false);
  });

  it("rejects another org's application, an unknown resource type and a missing uuid", async () => {
    const bSrv = await server(B);
    const theirs = await application(B, await environment(B), bSrv.dest, "running:healthy");
    expect(await run({ resource: "application", uuid: theirs.uuid })).toEqual({ ok: false, error: `Application [${theirs.uuid}] not found.`, context: { resource_uuid: theirs.uuid } });
    expect(await run({ resource: "service_database", uuid: "nope" })).toEqual({ ok: false, error: "Service database [nope] not found.", context: { resource_uuid: "nope" } });
    expect(await run({ resource: "server", uuid: app.uuid })).toEqual({ ok: false, error: "resource must be one of: application, database, service, service_application, service_database." });
    expect(await run({ resource: "application" })).toEqual({ ok: false, error: "uuid argument is required." });
  });

  it("caps the lines at 500 and falls back to 100", () => {
    expect([normalizeMcpLogLines(undefined), normalizeMcpLogLines(50), normalizeMcpLogLines("9999"), normalizeMcpLogLines("all"), normalizeMcpLogLines(0), normalizeMcpLogLines(-1), normalizeMcpLogLines(2.5), normalizeMcpLogLines(true)]).toEqual([
      100, 50, 500, 100, 100, 100, 100, 1,
    ]);
  });
});
