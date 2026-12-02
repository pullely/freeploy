// DP-196: DatabaseOperationReservation (databases/operation-reservation.ts over deploy.database_operation_cache, 820)
// and CleanupDatabaseImportUploads. The reservation's rules are replayed against Coolify's own
// (fixtures/database-operation-reservation/goldens.json, emitted by emit.php: the messages, the lengths and a trace of
// acquire/renew/release/isHeldByOther); then, over the API fixture's database (PGlite), what holds a database — the
// API's start and restart, an import, the console's start, a Workflow run — and what it refuses: a second operation
// (409, Coolify's message), a backup (a failed execution with Coolify's message, nothing run on the server). Last the
// hourly cleanup of staged uploads: an expired one deleted on its server, one whose database is held kept.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import {
  cleanupDatabaseImportUploads,
  holdForRun,
  importUploadCleanupCommands,
  IMPORT_OPERATION_SECONDS,
  IMPORT_UPLOAD_MAX_AGE_SECONDS,
  noteImportUpload,
  RESERVATION_MESSAGES,
  RESERVATION_TTL_SECONDS,
  sqlReservations,
  START_OPERATION_SECONDS,
  type OperationReservations,
} from "@deploy-core-worker/databases/operation-reservation";
import { performDatabaseAction, type DatabaseServerAccess } from "@deploy-core-worker/databases/operations";
import { runBackupJob, type BackupJobDeps } from "@deploy-core-worker/databases/backup-job";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import { apiRows, databaseOperationKey, insertDatabaseBackup, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { CASES, type FixtureToken } from "./api-v1-goldens.js";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/database-operation-reservation/goldens.json"), "utf8")) as {
  messages: { inProgress: string; expired: string };
  seconds: { reservation: number; start: number; import: number; uploadMaxAge: number };
  key: string;
  trace: Array<{ call: string; answer: string | boolean | null }>;
};
const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const DB = "b1paritypostgres00000001";
const tokenOf = (key: string): FixtureToken => CASES.fixture.tokens.find((t) => t.key === key)!;
const userPublic = (id: number) => `usr_${String(id).padStart(32, "0")}`;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const reservationsOf = (db: TransactionalSqlExecutor): OperationReservations => sqlReservations((fn) => withOrg(db, ORG, fn), ORG);
/** Time passes for the reservation: its row expires. */
const expire = (db: TransactionalSqlExecutor, key: string) => withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.database_operation_cache SET expires_at = now() - interval '1 second' WHERE key = $1", [key]));
const rows = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

describe("DatabaseOperationReservation, as Coolify's", () => {
  it("has Coolify's messages, lengths and key", () => {
    expect([RESERVATION_MESSAGES.inProgress, RESERVATION_MESSAGES.expired]).toEqual([GOLDENS.messages.inProgress, GOLDENS.messages.expired]);
    expect([RESERVATION_TTL_SECONDS, START_OPERATION_SECONDS, IMPORT_OPERATION_SECONDS, IMPORT_UPLOAD_MAX_AGE_SECONDS]).toEqual([GOLDENS.seconds.reservation, GOLDENS.seconds.start, GOLDENS.seconds.import, GOLDENS.seconds.uploadMaxAge]);
    expect(databaseOperationKey("db0000000000000000000001")).toBe(GOLDENS.key);
  });

  it("follows Coolify's trace of acquire, renew, release and isHeldByOther", async () => {
    await fixture.inCase(async (db) => {
      const r = reservationsOf(db);
      const uuid = "db0000000000000000000001";
      const got: Array<{ call: string; answer: string | boolean | null }> = [];
      const step = <T extends string | boolean | null>(call: string, answer: T): T => (got.push({ call, answer: typeof answer === "string" ? "token" : answer }), answer);
      const first = step("acquire", await r.acquire(uuid, RESERVATION_TTL_SECONDS))!;
      step("acquire again", await r.acquire(uuid, RESERVATION_TTL_SECONDS));
      step("renew by the holder", await r.renew(uuid, first, RESERVATION_TTL_SECONDS));
      step("renew by a stranger", await r.renew(uuid, "not-the-token", RESERVATION_TTL_SECONDS));
      await r.release(uuid, "not-the-token");
      step("isHeldByOther after a stranger's release", await r.heldByOther(uuid));
      step("isHeldByOther for the holder", await r.heldByOther(uuid, first));
      await r.release(uuid, first);
      step("isHeldByOther after the holder's release", await r.heldByOther(uuid));
      const second = step("acquire after the release", await r.acquire(uuid, RESERVATION_TTL_SECONDS))!;
      await expire(db, databaseOperationKey(uuid));
      step("renew after the TTL", await r.renew(uuid, second, RESERVATION_TTL_SECONDS));
      step("acquire after the TTL", (await r.acquire(uuid, RESERVATION_TTL_SECONDS)) !== null);
      expect(got).toEqual(GOLDENS.trace);
    });
  });

  it("a Workflow run renews the request's reservation, takes one when it had none, and stops when it expired or is taken", async () => {
    await fixture.inCase(async (db) => {
      const r = reservationsOf(db);
      const token = (await r.acquire(DB, RESERVATION_TTL_SECONDS))!;
      expect(await holdForRun(r, DB, token, START_OPERATION_SECONDS)).toEqual({ token });
      expect(await holdForRun(r, DB, undefined, START_OPERATION_SECONDS)).toEqual({ refused: RESERVATION_MESSAGES.inProgress });
      expect(await holdForRun(r, DB, "another", START_OPERATION_SECONDS)).toEqual({ refused: RESERVATION_MESSAGES.inProgress });
      await expire(db, databaseOperationKey(DB));
      expect(await holdForRun(r, DB, token, START_OPERATION_SECONDS)).toEqual({ refused: RESERVATION_MESSAGES.expired });
      const taken = await holdForRun(r, DB, undefined, START_OPERATION_SECONDS);
      expect("token" in taken).toBe(true);
    });
  });
});

// ── what holds a database, and what it refuses ──────────────────────────────

function boundEnv(created: Array<{ id: string; params: Record<string, unknown> }>, scripts: string[] = []) {
  const fetch: ExecutorFetch = async (_path, init) => {
    const body = JSON.parse(init.body) as { commands?: string[] };
    const script = (body.commands ?? []).join("\n");
    scripts.push(script);
    const out = script.includes("stat -c %s") ? "2048" : script.includes("head -c 6") ? " 2d 2d 20 50 6f 73" : "";
    return new Response([...(out ? [{ t: "out", line: out }] : []), { t: "exit", code: 0 }].map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => fetch(new URL(req.url).pathname, { method: "POST", body, headers: {} })) }) },
    DEPLOYMENT_WORKFLOW: { create: async (o: { id: string; params: Record<string, unknown> }) => void created.push(o), get: async () => ({ status: async () => ({ status: "running" }) }) },
  } as unknown as Env;
}

function runners(db: TransactionalSqlExecutor): Partial<ApiV1Runners> {
  return {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
    s3: { resolve: async () => ["93.184.216.34"], http: async () => ({ status: 200, headers: new Headers({ "content-length": "1" }), body: "" }), sleep: async () => undefined },
  };
}

async function api(env: Env, db: TransactionalSqlExecutor, method: string, path: string, body?: string) {
  const t = tokenOf("root");
  const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: userPublic(t.user), [API_V1_HEADERS.abilities]: t.abilities.join(","), [API_V1_HEADERS.canReadSensitive]: "1" });
  if (body !== undefined) headers.set("content-type", "application/json");
  const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined && { body }) });
  const res = await handleApiV1(req, env, "req_test", { subjectId: userPublic(t.user), subjectType: "user" }, ORG, ORG_PUBLIC, path.split("?")[0]!, runners(db));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown> };
}

const prepare = (db: TransactionalSqlExecutor) =>
  rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1").then(() => rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'exited' WHERE uuid = $1", [DB]));

describe("what holds a database", () => {
  it("the API's start reserves it: a second start, a restart and an import answer 409 until the run releases it", async () => {
    await fixture.inCase(async (db) => {
      await prepare(db);
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const env = boundEnv(created);
      expect((await api(env, db, "POST", `/databases/${DB}/start`)).status).toBe(200);
      const reservation = created[0]!.params.reservation as string;
      expect(typeof reservation).toBe("string");
      expect(await api(env, db, "POST", `/databases/${DB}/start`)).toEqual({ status: 409, json: { message: RESERVATION_MESSAGES.inProgress } });
      expect(await api(env, db, "POST", `/databases/${DB}/restart`)).toEqual({ status: 409, json: { message: RESERVATION_MESSAGES.inProgress } });
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [DB]);
      expect(await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }))).toEqual({ status: 409, json: { message: RESERVATION_MESSAGES.inProgress } });
      expect(created).toHaveLength(1);
      // The run renews the request's reservation, and releases it at its end.
      const r = reservationsOf(db);
      expect(await holdForRun(r, DB, reservation, START_OPERATION_SECONDS)).toEqual({ token: reservation });
      await r.release(DB, reservation);
      expect((await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }))).status).toBe(202);
    });
  });

  it("an import holds it until its Workflow released it", async () => {
    await fixture.inCase(async (db) => {
      await prepare(db);
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [DB]);
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const env = boundEnv(created);
      expect((await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }))).status).toBe(202);
      const job = (created[0]!.params as { databaseImport: { reservation?: string } }).databaseImport;
      expect(typeof job.reservation).toBe("string");
      expect(await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }))).toEqual({ status: 409, json: { message: RESERVATION_MESSAGES.inProgress } });
      expect(await api(env, db, "POST", `/databases/${DB}/restart`)).toEqual({ status: 409, json: { message: RESERVATION_MESSAGES.inProgress } });
      expect(await reservationsOf(db).heldByOther(DB)).toBe(true);
    });
  });

  it("an import that fails before it is queued gives the reservation back", async () => {
    await fixture.inCase(async (db) => {
      await prepare(db);
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [DB]);
      const created: Array<{ id: string; params: Record<string, unknown> }> = [];
      const env = boundEnv(created);
      (env as unknown as { DEPLOYMENT_WORKFLOW: { create: () => Promise<void> } }).DEPLOYMENT_WORKFLOW.create = async () => Promise.reject(new Error("queue down"));
      expect((await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }))).status).toBe(500);
      expect(await reservationsOf(db).heldByOther(DB)).toBe(false);
    });
  });

  it("the console's start answers Coolify's message while another operation holds the database, and runs nothing", async () => {
    const access = {
      context: async () => ({ database: { uuid: DB, status: "exited" }, server: { functional: false } }),
      executor: null,
      reservations: { acquire: async () => null, release: async () => undefined, renew: async () => false, heldByOther: async () => true },
    } as unknown as DatabaseServerAccess;
    const answer = await performDatabaseAction(access, "start");
    expect([answer.refused, answer.activity]).toEqual([RESERVATION_MESSAGES.inProgress, null]);
  });

  it("a backup while the database is held is skipped: a failed execution with Coolify's message, nothing on the server", async () => {
    await fixture.inCase(async (db) => {
      await prepare(db);
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [DB]);
      const b = await withOrg(db, ORG, async (tx) => {
        for (const table of ["database_backup_s3_replicas", "scheduled_database_backup_executions", "scheduled_database_backup_s3_storage", "scheduled_database_backups"]) await tx.execute(`DELETE FROM deploy.${table}`);
        const id = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.standalone_postgresqls WHERE uuid = $1", [DB])).rows[0]!.id;
        return insertDatabaseBackup(tx, { orgId: ORG, uuid: "bk-reserved", frequency: "0 0 * * *", databaseType: "App\\Models\\StandalonePostgresql", databaseId: id, databasesToBackup: "app" });
      });
      await reservationsOf(db).acquire(DB, IMPORT_OPERATION_SECONDS);
      const scripts: string[] = [];
      const deps: BackupJobDeps = {
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        executorFetch: () => async (_p, init) => (scripts.push(init.body), new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n")),
        secret: TEST_KEK,
        ctx: freeployContext({ ENVIRONMENT: "test" } as Env),
        notify: async () => undefined,
        enabledChannels: async () => [],
      };
      await runBackupJob({ do: async (_n, fn) => fn() }, deps, { orgId: ORG, backup: "bk-reserved", trigger: "manual" });
      expect(scripts).toEqual([]);
      const executions = await rows(db, "SELECT status, message, database_name, filename FROM deploy.scheduled_database_backup_executions WHERE scheduled_database_backup_id = $1", [b.id]);
      expect(executions).toEqual([{ status: "failed", message: RESERVATION_MESSAGES.backupSkipped, database_name: "app", filename: null }]);
    });
  });
});

describe("CleanupDatabaseImportUploads", () => {
  it("deletes an upload not imported within a day on its server, keeps one whose database is held, and forgets the deleted", async () => {
    await fixture.inCase(async (db) => {
      const run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => withOrg(db, ORG, fn);
      const upload = "0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11";
      await noteImportUpload(run, ORG, DB, upload, 1);
      await noteImportUpload(run, ORG, "db-held", upload, 1);
      await noteImportUpload(run, ORG, "db-fresh", upload, 1);
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.database_operation_cache SET expires_at = now() - interval '1 minute' WHERE key LIKE 'database-import-upload:%' AND key NOT LIKE '%db-fresh%'"));
      await reservationsOf(db).acquire("db-held", IMPORT_OPERATION_SECONDS);
      const scripts: string[] = [];
      const summary = await cleanupDatabaseImportUploads({
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        secret: TEST_KEK,
        executorFetch: () => async (_p, init) => (scripts.push((JSON.parse(init.body) as { commands: string[] }).commands.join("\n")), new Response(JSON.stringify({ t: "exit", code: 0 }) + "\n")),
      });
      expect(summary).toEqual({ deleted: 1, kept: 1 });
      expect(scripts).toEqual([importUploadCleanupCommands(DB, upload).join("\n")]);
      expect(scripts[0]).toBe(`rm -rf -- '/tmp/database-import-uploads/${DB}/${upload}'\nrmdir -- '/tmp/database-import-uploads/${DB}' 2>/dev/null || true`);
      const left = await rows(db, "SELECT key FROM deploy.database_operation_cache WHERE key LIKE 'database-import-upload:%' ORDER BY key");
      expect(left.map((r) => r.key)).toEqual([`database-import-upload:db-fresh/${upload}`, `database-import-upload:db-held/${upload}`]);
    });
  });
});
