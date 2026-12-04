// DP-309: the never-started duplicates that the New Resource page created before DP-296 (two create requests per
// click), found per environment and removed through the delete path of a resource that never ran — over the API
// goldens' fixture in PGlite (api-v1-database.ts), each case rolled back.
import type { Env } from "@deploy-core-worker/env";
import { duplicateContext, handleEnvironmentDuplicates } from "@deploy-core-worker/handlers/environment-duplicates";
import { createdAtMillis, DUPLICATE_MESSAGES, neverStartedDuplicates, type DuplicateEntry } from "@deploy-core-worker/projects/duplicates";
import { passwordConfirmedRoute } from "@deploy-core-worker/password-confirmation";
import { withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG_A = ORG_UUID[1]!;
const ORG_B = ORG_UUID[2]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const PROJECT = "p1alphaprojectuuid000001";
const PRODUCTION = "e1alphaproduction0000001";
const SERVICE = "f1parityservice000000001";
const POSTGRES = "b1paritypostgres00000001";
const DUP_SERVICE = "f9duplicateservice000009";
const DUP_POSTGRES = "b9duplicatepostgres00009";
const actor = { subjectId: "usr_" + "0".repeat(31) + "1", subjectType: "user" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function fetcher(handler: (req: Request) => Promise<Response> | Response): Fetcher {
  return { fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) } as unknown as Fetcher;
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;
type Answer = { status: number; body: { data?: Json; error?: { code: string; message: string; details?: Record<string, Json> } } };

function setup(db: TransactionalSqlExecutor, { write = true } = {}) {
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const body = (await req.json()) as { action: string };
      const allow = body.action === "deploy.resource.write" ? write : true;
      return json({ data: { decision: allow ? "allow" : "deny", allow } });
    }),
  } as unknown as Env;
  const send = async (method: string, body?: unknown, org = ORG_A): Promise<Answer> => {
    const init: RequestInit = { method, headers: { "content-type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    const url = `https://x/v1/organizations/${ORG_PUBLIC}/deploy/projects/${PROJECT}/environments/${PRODUCTION}/duplicates`;
    const res = await handleEnvironmentDuplicates(env, "req_1", actor, org, { projectUuid: PROJECT, environmentUuid: PRODUCTION }, new Request(url, init), (_e, o, fn) =>
      withOrg(db, o, (tx) => fn(duplicateContext(tx, o, TEST_KEK))),
    );
    return { status: res.status, body: (await res.json()) as Answer["body"] };
  };
  const query = (sql: string, params: unknown[] = [], org = ORG_A) =>
    withOrg(db, org, async (tx) => {
      await tx.execute("SET LOCAL search_path TO deploy");
      return (await tx.execute(sql, params)).rows as Array<Record<string, Json>>;
    });
  /** The fixture's service as a one-click template, never started, and a second copy `seconds` after it. */
  const duplicateService = async (seconds: number) => {
    await query("UPDATE services SET service_type = 'uptime-kuma' WHERE uuid = $1", [SERVICE]);
    await query("UPDATE service_applications SET status = 'exited', restart_count = 0, last_restart_at = NULL, last_online_at = created_at WHERE service_id = (SELECT id FROM services WHERE uuid = $1)", [SERVICE]);
    await query("UPDATE service_databases SET status = 'exited', is_public = false, last_online_at = created_at WHERE service_id = (SELECT id FROM services WHERE uuid = $1)", [SERVICE]);
    await query(
      `INSERT INTO services (uuid, name, environment_id, created_at, updated_at, server_id, docker_compose_raw, docker_compose, destination_id, destination_type, service_type, org_id)
       SELECT $2, name || '-copy', environment_id, created_at + make_interval(secs => $3), updated_at, server_id, docker_compose_raw, docker_compose, destination_id, destination_type, service_type, org_id
         FROM services WHERE uuid = $1`,
      [SERVICE, DUP_SERVICE, seconds],
    );
    await query(
      `INSERT INTO service_applications (uuid, name, service_id, status, created_at, updated_at, last_online_at, image, org_id)
       SELECT 'g9duplicateapplication09', a.name, (SELECT id FROM services WHERE uuid = $2), 'exited', s.created_at, s.created_at, s.created_at, a.image, a.org_id
         FROM service_applications a JOIN services s ON s.uuid = $2 WHERE a.service_id = (SELECT id FROM services WHERE uuid = $1)`,
      [SERVICE, DUP_SERVICE],
    );
  };
  /** A copy of the fixture's PostgreSQL `seconds` after it. */
  const duplicatePostgres = async (seconds: number) => {
    await query("UPDATE standalone_postgresqls SET status = 'exited', started_at = NULL, is_public = false WHERE uuid = $1", [POSTGRES]);
    await query("CREATE TEMP TABLE dup_pg AS SELECT * FROM standalone_postgresqls WHERE uuid = $1", [POSTGRES]);
    await query("UPDATE dup_pg SET id = 9009, uuid = $1, name = name || '-copy', created_at = created_at + make_interval(secs => $2)", [DUP_POSTGRES, seconds]);
    await query("INSERT INTO standalone_postgresqls SELECT * FROM dup_pg");
    await query("DROP TABLE dup_pg");
  };
  return { send, query, duplicateService, duplicatePostgres };
}

const inCase = <T>(fn: (db: TransactionalSqlExecutor) => Promise<T>) => fixture.inCase(fn);
const uuids = (r: Answer) => (r.body.data.candidates as Json[]).map((c) => c.uuid);

describe("neverStartedDuplicates()", () => {
  const e = (uuid: string, template: string | null, seconds: number | null, started = false, kind: "service" | "database" = "service"): DuplicateEntry => ({
    kind, uuid, name: uuid, template, createdAt: seconds === null ? null : Date.UTC(2026, 10, 1) + seconds * 1000, started, id: Number(uuid.replace(/\D/g, "")),
  });

  it("keeps the oldest of a group created within the window and lists the rest", () => {
    const found = neverStartedDuplicates([e("s1", "uptime-kuma", 0), e("s2", "uptime-kuma", 3), e("s3", "uptime-kuma", 120), e("s4", "n8n", 1)]);
    expect(found.map((c) => [c.uuid, c.duplicateOf.uuid])).toEqual([["s2", "s1"]]);
  });

  it("keeps the started one even when it is the newer, and never lists a started resource", () => {
    expect(neverStartedDuplicates([e("s1", "uptime-kuma", 0), e("s2", "uptime-kuma", 2, true)]).map((c) => [c.uuid, c.duplicateOf.uuid])).toEqual([["s1", "s2"]]);
    expect(neverStartedDuplicates([e("s1", "uptime-kuma", 0, true), e("s2", "uptime-kuma", 2, true)])).toEqual([]);
  });

  it("groups by kind and template; no template or no created_at groups with nothing", () => {
    expect(neverStartedDuplicates([e("s1", "postgresql", 0), e("d2", "postgresql", 1, false, "database")])).toEqual([]);
    expect(neverStartedDuplicates([e("s1", null, 0), e("s2", null, 1), e("s3", "x", null), e("s4", "x", null)])).toEqual([]);
  });

  it("reads a TIMESTAMP(0) as UTC", () => {
    expect(createdAtMillis("2026-11-01 10:00:05")).toBe(Date.UTC(2026, 10, 1, 10, 0, 5));
    expect(createdAtMillis(null)).toBeNull();
  });
});

describe("GET …/duplicates", () => {
  it("lists nothing in the fixture's environment", () =>
    inCase(async (db) => {
      const r = await setup(db).send("GET");
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ candidates: [], windowSeconds: 10, canDelete: true });
    }));

  it("lists the second copy of a service and of a database created seconds after the first", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      await s.duplicatePostgres(1);
      const r = await s.send("GET");
      expect(r.body.data.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "service", uuid: DUP_SERVICE, template: "uptime-kuma", duplicateOf: { uuid: SERVICE, name: "parity-service", started: false } }),
          expect.objectContaining({ kind: "database", uuid: DUP_POSTGRES, template: "postgresql", duplicateOf: expect.objectContaining({ uuid: POSTGRES }) }),
        ]),
      );
      expect(uuids(r)).toHaveLength(2);
    }));

  it("leaves out a copy made minutes later, and one that was ever started", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(300);
      expect(uuids(await s.send("GET"))).toEqual([]);
    }));

  it("a copy that was started (a stop expectation, a database's started_at) is kept, and the other copy is listed", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      await s.duplicatePostgres(1);
      await s.query(
        "INSERT INTO resource_stop_expectations (org_id, resource_type, resource_id, expires_at) SELECT org_id, 'App\\Models\\ServiceApplication', id, now() - interval '1 day' FROM service_applications WHERE uuid = 'g9duplicateapplication09'",
      );
      await s.query("UPDATE standalone_postgresqls SET started_at = created_at WHERE uuid = $1", [DUP_POSTGRES]);
      const r = await s.send("GET");
      expect(uuids(r).sort()).toEqual([POSTGRES, SERVICE].sort());
      // Both started: nothing.
      await s.query("UPDATE service_applications SET status = 'running:healthy' WHERE uuid = 'g1paritywebapplication01'");
      await s.query("UPDATE standalone_postgresqls SET status = 'running:healthy' WHERE uuid = $1", [POSTGRES]);
      expect(uuids(await s.send("GET"))).toEqual([]);
    }));

  it("is the org's only, and needs the read permission", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      expect((await s.send("GET", undefined, ORG_B)).status).toBe(404);
      expect((await setup(db, { write: false }).send("GET")).body.data.canDelete).toBe(false);
    }));
});

describe("POST …/duplicates", () => {
  it("removes exactly the listed duplicates and keeps the originals", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      await s.duplicatePostgres(1);
      const r = await s.send("POST", { uuids: [DUP_SERVICE, DUP_POSTGRES] });
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({ deleted: [DUP_SERVICE, DUP_POSTGRES], message: DUPLICATE_MESSAGES.removed(2) });
      expect(await s.query("SELECT uuid FROM services WHERE uuid IN ($1, $2)", [SERVICE, DUP_SERVICE])).toEqual([{ uuid: SERVICE }]);
      expect(await s.query("SELECT uuid FROM standalone_postgresqls WHERE uuid IN ($1, $2)", [POSTGRES, DUP_POSTGRES])).toEqual([{ uuid: POSTGRES }]);
      expect(await s.query("SELECT uuid FROM service_applications WHERE uuid = 'g9duplicateapplication09'")).toEqual([]);
      expect(uuids(await s.send("GET"))).toEqual([]);
    }));

  it("refuses a uuid that is not a candidate (now), and removes nothing", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      await s.duplicatePostgres(1);
      const original = await s.send("POST", { uuids: [DUP_POSTGRES, SERVICE] });
      expect([original.status, original.body.error?.message]).toEqual([409, DUPLICATE_MESSAGES.notACandidate(SERVICE)]);
      // Started since the list was shown.
      await s.query("UPDATE standalone_postgresqls SET started_at = created_at, status = 'running:healthy' WHERE uuid = $1", [DUP_POSTGRES]);
      expect((await s.send("POST", { uuids: [DUP_SERVICE, DUP_POSTGRES] })).status).toBe(409);
      expect(await s.query("SELECT count(*)::int AS n FROM services WHERE uuid = $1", [DUP_SERVICE])).toEqual([{ n: 1 }]);
      expect(await s.query("SELECT count(*)::int AS n FROM standalone_postgresqls WHERE uuid = $1", [DUP_POSTGRES])).toEqual([{ n: 1 }]);
    }));

  it("validates the list, needs the write permission and asks for the password like a delete", () =>
    inCase(async (db) => {
      const s = setup(db);
      await s.duplicateService(2);
      expect((await s.send("POST", { uuids: [] })).status).toBe(422);
      expect((await s.send("POST", {})).status).toBe(422);
      expect((await setup(db, { write: false }).send("POST", { uuids: [DUP_SERVICE] })).status).toBe(404);
      expect((await s.send("POST", { uuids: [DUP_SERVICE] }, ORG_B)).status).toBe(404);
      expect(passwordConfirmedRoute("POST", `projects/${PROJECT}/environments/${PRODUCTION}/duplicates`)).not.toBeNull();
      expect(passwordConfirmedRoute("GET", `projects/${PROJECT}/environments/${PRODUCTION}/duplicates`)).toBeNull();
    }));
});
