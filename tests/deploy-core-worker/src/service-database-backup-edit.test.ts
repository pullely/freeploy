// DP-221: BackupEdit of a service database's schedule from the service's Backups page (VolumeBackup\Index's schedule
// modal, <livewire:project.database.backup-edit :backup="$selectedDatabaseBackup">). Over the API fixture's service
// (f1parityservice000000001) and its PostgreSQL database (h1paritydatabase00000001, "db") in PGlite: the page lists the
// schedule with its database's uuid, the schedule opens with $isServiceSqlDatabase's selection, saves, toggles, queues
// Back up now and deletes — and a schedule of another service, or a standalone database's, is not found here.
import { handleDatabaseBackups, isServiceDatabaseBackupRoute, sqlStore, type DatabaseBackupRunner } from "@deploy-core-worker/handlers/database-backups";
import { handleVolumeBackupPages, type VolumeBackupPagesRunner } from "@deploy-core-worker/handlers/volume-backup-pages";
import { BACKUP_MESSAGES } from "@deploy-core-worker/databases/backups";
import type { Env } from "@deploy-core-worker/env";
import { insertDatabaseBackup, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const SERVICE = "f1parityservice000000001";
const DATABASE = "h1paritydatabase00000001";
const BACKUP = "sdbbackup000000000000001";
const actor = { subjectId: "usr_1", subjectType: "user" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response) => ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

async function setup(db: TransactionalSqlExecutor) {
  await withOrg(db, ORG, async (tx) => {
    await tx.execute("UPDATE deploy.service_databases SET status = 'running:healthy' WHERE uuid = $1", [DATABASE]);
    await tx.execute("UPDATE deploy.server_settings SET server_timezone = 'Europe/Berlin' WHERE server_id = 1");
    const id = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.service_databases WHERE uuid = $1", [DATABASE])).rows[0]!.id;
    await insertDatabaseBackup(tx, { orgId: ORG, uuid: BACKUP, frequency: "0 0 * * *", databaseType: "App\\Models\\ServiceDatabase", databaseId: id, databasesToBackup: null });
  });
  const created: Array<{ id: string; params: Record<string, unknown> }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })),
    SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: () => Promise.resolve(new Response("")) }) },
    DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) },
  } as unknown as Env;
  const runner: DatabaseBackupRunner = (_e, orgId, fn, serviceUuid) => withOrg(db, orgId, (tx) => fn(sqlStore(tx, orgId, serviceUuid)));
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handleDatabaseBackups(env, "req_1", actor, ORG, path.split("?")[0]!.split("/"), new Request(`https://x/${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), runner);
    return { status: res.status, body: (await res.json()) as { data?: Record<string, unknown> & { backup?: Record<string, unknown> }; error?: { message: string } } };
  };
  const pages: VolumeBackupPagesRunner = (_e, orgId, fn) => withOrg(db, orgId, fn);
  const index = async () => {
    const res = await handleVolumeBackupPages(env, "req_1", actor, ORG, "service", [SERVICE, "storage-backups"], new Request("https://x/", { method: "GET" }), pages);
    return ((await res.json()) as { data: { databaseBackups: Array<Record<string, unknown>> } }).data;
  };
  return { call, created, index };
}

const path = (backup = BACKUP, service = SERVICE, database = DATABASE) => `${service}/databases/${database}/backups/${backup}`;

describe("a service database's backup schedule, edited from the console", () => {
  it("routes …/services/{uuid}/databases/{stack_service_uuid}/backups[/{backup}] only", () => {
    expect(isServiceDatabaseBackupRoute([SERVICE, "databases", DATABASE, "backups", BACKUP])).toBe(true);
    // DP-314: a new schedule.
    expect(isServiceDatabaseBackupRoute([SERVICE, "databases", DATABASE, "backups"])).toBe(true);
    expect(isServiceDatabaseBackupRoute([SERVICE, "databases", DATABASE, "import"])).toBe(false);
  });

  // DP-314: Coolify's service Backups page adds a database schedule (CreateScheduledBackup with :service); the console
  // had no way to create one, and this route answered 404.
  it("creates a schedule of one of the service's databases from its Backups page, which offers the databases it can dump", async () => {
    await fixture.inCase(async (db) => {
      const { call, index } = await setup(db);
      expect((await index()) as unknown as { databaseTargets: unknown }).toMatchObject({ databaseTargets: [{ uuid: DATABASE, name: "db" }] });
      const bad = await call("POST", `${SERVICE}/databases/${DATABASE}/backups`, { frequency: "not a cron" });
      expect(bad).toMatchObject({ status: 422, body: { error: { message: BACKUP_MESSAGES.invalidCronCreate } } });
      const missing = await call("POST", `${SERVICE}/databases/${DATABASE}/backups`, {});
      expect(missing).toMatchObject({ status: 422, body: { error: { message: "The frequency field is required." } } });
      const other = await call("POST", `f2otherservice0000000002/databases/${DATABASE}/backups`, { frequency: "daily" });
      expect(other).toMatchObject({ status: 422, body: { error: { message: BACKUP_MESSAGES.selectServiceDatabase } } });
      const created = await call("POST", `${SERVICE}/databases/${DATABASE}/backups`, { frequency: "daily" });
      expect(created.status).toBe(201);
      const uuid = String(created.body.data!.uuid);
      const shown = await call("GET", path(uuid));
      expect(shown.body.data!.backup).toMatchObject({ uuid, frequency: "daily", backupEnabled: true, saveS3: false, dumpAll: false, databasesToBackup: null, serviceDatabase: true });
      expect((await index()).databaseBackups.map((b) => b.uuid).sort()).toEqual([BACKUP, uuid].sort());
    });
  });

  it("an Odoo service's new schedule dumps all databases", async () => {
    await fixture.inCase(async (db) => {
      const { call } = await setup(db);
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.services SET service_type = 'odoo' WHERE uuid = $1", [SERVICE]));
      const created = await call("POST", `${SERVICE}/databases/${DATABASE}/backups`, { frequency: "daily" });
      expect((await call("GET", path(String(created.body.data!.uuid)))).body.data!.backup).toMatchObject({ dumpAll: true });
    });
  });

  it("the Backups page lists the schedule with its database's uuid", async () => {
    await fixture.inCase(async (db) => {
      const { index } = await setup(db);
      expect((await index()).databaseBackups).toEqual([expect.objectContaining({ uuid: BACKUP, databaseUuid: DATABASE, targetType: "Database", frequency: "0 0 * * *", databaseRunning: true })]);
    });
  });

  it("opens BackupEdit with the service's timezone and the SQL database selection", async () => {
    await fixture.inCase(async (db) => {
      const { call } = await setup(db);
      const r = await call("GET", path());
      expect(r.status).toBe(200);
      expect(r.body.data!.backup).toMatchObject({ uuid: BACKUP, frequency: "0 0 * * *", backupEnabled: true, timezone: "Europe/Berlin", status: "running:healthy", databaseName: "db", selection: "dump-all", serviceDatabase: true, dumpAll: false, databasesToBackup: null });
      expect(r.body.data).toMatchObject({ canManageBackups: true, canDelete: true });
    });
  });

  it("saves the form (customValidate() and the rules), toggles the schedule and queues Back up now", async () => {
    await fixture.inCase(async (db) => {
      const { call, created } = await setup(db);
      const bad = await call("PATCH", path(), { frequency: "not a cron" });
      expect(bad).toMatchObject({ status: 422, body: { error: { message: BACKUP_MESSAGES.invalidCron } } });
      const saved = await call("PATCH", path(), { frequency: "30 3 * * *", databasesToBackup: "app,analytics", timeout: 7200, databaseBackupRetentionAmountLocally: 3 });
      expect(saved.status).toBe(200);
      expect(saved.body.data).toMatchObject({ message: BACKUP_MESSAGES.updated, backup: { frequency: "30 3 * * *", databasesToBackup: "app,analytics", timeout: 7200, databaseBackupRetentionAmountLocally: 3 } });
      expect((await call("PATCH", path(), { databasesToBackup: "app;rm -rf /" })).status).toBe(422);
      expect((await call("PATCH", path(), { action: "toggleEnabled" })).body.data).toEqual({ enabled: false, message: BACKUP_MESSAGES.disabled });
      const now = await call("POST", path(), {});
      expect(now.body.data).toEqual({ message: BACKUP_MESSAGES.queued });
      expect(created.map((c) => c.params)).toEqual([{ orgId: ORG, backup: BACKUP, trigger: "manual" }]);
    });
  });

  it("deletes the schedule; another service's database, or a standalone database's route, does not find it", async () => {
    await fixture.inCase(async (db) => {
      const { call } = await setup(db);
      expect((await call("GET", path(BACKUP, "f2otherservice0000000002"))).status).toBe(404);
      expect((await call("GET", path(BACKUP, SERVICE, "b1paritypostgres00000001"))).status).toBe(404);
      expect((await call("GET", `${DATABASE}/backups/${BACKUP}`)).status).toBe(404);
      expect((await call("DELETE", path())).body.data).toEqual({ deleted: true, message: BACKUP_MESSAGES.deleted });
      expect((await call("GET", path())).status).toBe(404);
    });
  });
});
