// DP-198: the console's "Import backup" of a service's database — Coolify's ImportBackup modal on a service's Backups
// page (its compatible databases) and project.database.import with a ServiceDatabase (the container
// <name>-<service uuid> on the service's server). Over the API fixture's service (f1parityservice000000001) and its
// PostgreSQL database (h1paritydatabase00000001, "db") in PGlite, with a fake server and Workflow binding.
import { handleDatabaseImports, isServiceDatabaseImportRoute, type ImportOrgRunner } from "@deploy-core-worker/handlers/database-imports";
import { handleVolumeBackupPages, type VolumeBackupPagesRunner } from "@deploy-core-worker/handlers/volume-backup-pages";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { escapeshellarg } from "@deploy-core-worker/deployments/php";
import { RESERVATION_MESSAGES } from "@deploy-core-worker/databases/operation-reservation";
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const SERVICE = "f1parityservice000000001";
const DATABASE = "h1paritydatabase00000001";
const CONTAINER = `db-${SERVICE}`;
const actor = { subjectId: "usr_1", subjectType: "user" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response) => ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

function setup(db: TransactionalSqlExecutor) {
  const scripts: string[] = [];
  const created: Array<{ id: string; params: { databaseImport: { database: string; commands: string[]; reservation?: string } } }> = [];
  const server: ExecutorFetch = async (_path, init) => {
    const script = ((JSON.parse(init.body) as { commands?: string[] }).commands ?? []).join("\n");
    scripts.push(script);
    const out = script.startsWith("stat -c %s") ? "2048" : script.startsWith("head -c 6") ? " 2d 2d 20 50 6f 73" : "";
    return new Response([...(out ? [{ t: "out", line: out }] : []), { t: "exit", code: 0 }].map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })),
    SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => server(new URL(req.url).pathname, { method: "POST", body, headers: {} })) }) },
    DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) },
  } as unknown as Env;
  const inOrg: ImportOrgRunner = (_e, orgId, fn) => withOrg(db, orgId, fn);
  const call = async (method: string, path: string, body?: unknown) => {
    const segments = path.split("/");
    const res = await handleDatabaseImports(env, "req_1", actor, ORG, segments, new Request(`https://x/${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), undefined, inOrg);
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } } };
  };
  return { env, scripts, created, call };
}

const running = (db: TransactionalSqlExecutor) =>
  withOrg(db, ORG, async (tx) => {
    await tx.execute("UPDATE deploy.service_databases SET status = 'running:healthy' WHERE uuid = $1", [DATABASE]);
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  });

describe("a service database's import from the console", () => {
  it("routes …/services/{uuid}/databases/{stack_service_uuid}/import[/…] only", () => {
    expect(isServiceDatabaseImportRoute([SERVICE, "databases", DATABASE, "import"])).toBe(true);
    expect(isServiceDatabaseImportRoute([SERVICE, "databases", DATABASE, "import", "check"])).toBe(true);
    expect(isServiceDatabaseImportRoute([SERVICE, "databases", DATABASE])).toBe(false);
    expect(isServiceDatabaseImportRoute([SERVICE, "storage-backups"])).toBe(false);
  });

  it("shows ImportForm::mount() of the ServiceDatabase: supported, its status, standalone-postgresql", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const { call } = setup(db);
      const r = await call("GET", `${SERVICE}/databases/${DATABASE}/import`);
      expect(r.status).toBe(200);
      expect(r.body.data).toMatchObject({ supported: true, status: "running:healthy", running: true, resourceDbType: "standalone-postgresql", canRun: true, canUpdate: true });
      expect(String(r.body.data!.restoreCommandText)).toContain("<temp_backup_file>");
      // Another service's database, or one of another service, is not found.
      expect((await call("GET", `f2otherservice0000000002/databases/${DATABASE}/import`)).status).toBe(404);
    });
  });

  it("restores a file on the server into the container <name>-<service uuid>, holding the database until the run ends", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const { call, scripts, created } = setup(db);
      const r = await call("POST", `${SERVICE}/databases/${DATABASE}/import`, { source: "server", path: "/backups/dump.sql" });
      expect(r.status).toBe(202);
      expect(scripts).toEqual(["stat -c %s -- '/backups/dump.sql'", "head -c 6 -- '/backups/dump.sql' | od -An -tx1"]);
      const job = created[0]!.params.databaseImport;
      expect(job.database).toBe(DATABASE);
      const op = /\/tmp\/restore_([0-9a-f-]{36})/.exec(job.commands.join("\n"))![1]!;
      expect(job.commands[0]).toBe(`docker cp '/backups/dump.sql' ${escapeshellarg(`${CONTAINER}:/tmp/restore_${op}`)}`);
      expect(typeof job.reservation).toBe("string");
      // DP-196: a second import of the database waits for the first.
      expect(await call("POST", `${SERVICE}/databases/${DATABASE}/import`, { source: "server", path: "/backups/dump.sql" })).toEqual({ status: 409, body: expect.objectContaining({ error: expect.objectContaining({ message: RESERVATION_MESSAGES.inProgress }) }) });
    });
  });

  it("lists the service's compatible databases on its Backups page (ImportBackup::databases())", async () => {
    await fixture.inCase(async (db) => {
      const { env } = setup(db);
      await withOrg(db, ORG, (tx) => tx.execute("INSERT INTO deploy.service_databases (uuid, name, human_name, image, service_id, org_id) VALUES ('h9paritycache00000000009', 'cache', 'Cache', 'redis:7', 1, $1)", [ORG]));
      const runner: VolumeBackupPagesRunner = (_e, orgId, fn) => withOrg(db, orgId, fn);
      const res = await handleVolumeBackupPages(env, "req_1", actor, ORG, "service", [SERVICE, "storage-backups"], new Request(`https://x/${SERVICE}/storage-backups`), runner);
      const body = (await res.json()) as { data: { importDatabases: Array<{ uuid: string; name: string }> } };
      expect(res.status).toBe(200);
      expect(body.data.importDatabases).toEqual([{ uuid: DATABASE, name: "db" }]);
    });
  });
});
