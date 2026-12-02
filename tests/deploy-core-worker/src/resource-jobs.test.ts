// DP-140: /api/v1's databases and services over the SSH executor — create with instant_deploy, start, restart, stop,
// PATCH with instant_deploy and DELETE queue instances of the deployment Workflow (DEPLOYMENT_WORKFLOW) whose steps
// (runResourceJob) run over a fake SSH executor that plays a server with the resource's containers. The statuses the
// steps leave are what GET answers afterwards. Without the bindings every one of these routes keeps its 501
// (api-v1-databases.test.ts, api-v1-services.test.ts).
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import { runResourceJob, type ResourceJobParams } from "@deploy-core-worker/deployments/resource-jobs";
import type { DeploymentSteps } from "@deploy-core-worker/deployments/job";
import { serviceEnvironmentFile, serviceStartCommands, type ServiceStartInput, type ServiceStartVariable } from "@deploy-core-worker/services/start";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const PROJECT = "p1alphaprojectuuid000001";
const SERVER = "s1parityserveruuid000001";
const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const actor = { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" };

// ── the fake server ─────────────────────────────────────────────────────────

interface FakeServer {
  scripts: string[];
  /** Running containers by name. */
  running: Set<string>;
  failing?: { match: string; err: string };
}

const inspected = (name: string) => JSON.stringify({ Name: `/${name}`, State: { Status: "running", Running: true, Health: { Status: "healthy" } } });

function answerOf(server: FakeServer, script: string): { out?: string; err?: string; exit?: number } {
  if (server.failing && script.includes(server.failing.match)) return { err: server.failing.err, exit: 1 };
  // ResourceStatusRefresher: the database's container.
  const db = /^docker container inspect '([^']+)' --format/.exec(script);
  if (db) return server.running.has(db[1]!) ? { out: inspected(db[1]!) } : { out: "" };
  // The parts of a service, after its start.
  if (script.startsWith("docker inspect --format '{{json .}}' ")) {
    const names = [...script.matchAll(/'([^']+-[A-Za-z0-9]+)'/g)].map((m) => m[1]!);
    return { out: names.filter((n) => server.running.has(n)).map(inspected).join("\n") };
  }
  // StopDatabase / StopService
  const stop = /^docker stop --time=\d+ ([^\n]+)/.exec(script);
  if (stop) for (const name of stop[1]!.split(" ")) server.running.delete(name.replace(/'/g, ""));
  return {};
}

function fakeExecutor(server: FakeServer, onScript?: (script: string) => void): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    server.scripts.push(script);
    onScript?.(script);
    const answer = answerOf(server, script);
    const events: unknown[] = [{ t: "hostkey", key: KEY_A }];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

// ── the worker, over the fixture's database ─────────────────────────────────

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

function envOf(bound: boolean) {
  const created: Array<{ id: string; params: ResourceJobParams }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(bound ? { SSH_SESSION: {} as NonNullable<Env["SSH_SESSION"]>, DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) } as NonNullable<Env["DEPLOYMENT_WORKFLOW"]> } : {}),
  } as Env;
  return { env, created };
}

function apiOf(db: TransactionalSqlExecutor, env: Env) {
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: actor.subjectId, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    if (body !== undefined) headers.set("content-type", "application/json");
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleApiV1(req, env, "req_1", actor, ORG, ORG_PUBLIC, path.split("?")[0]!, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

function stepsOf() {
  const names: string[] = [];
  const steps: DeploymentSteps = {
    do: async (name, fn) => {
      names.push(name);
      // A step's answer is what the Workflow keeps: plain JSON.
      return JSON.parse(JSON.stringify(await fn())) as string;
    },
    sleep: async (name) => void names.push(`sleep ${name}`),
  };
  return { steps, names };
}

const jobDeps = (db: TransactionalSqlExecutor, server: FakeServer, onScript?: (script: string) => void) => ({
  db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
  executorFetch: (serverUuid: string) => {
    expect(serverUuid).toBe(SERVER);
    return fakeExecutor(server, onScript);
  },
  secret: TEST_KEK,
  dispatch: async () => undefined,
  sleep: async () => undefined,
});

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

async function validatedServer(db: TransactionalSqlExecutor) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await rows(db, "UPDATE deploy.servers SET proxy = $1::json, \"user\" = 'root' WHERE id = 1", [JSON.stringify({ type: "TRAEFIK", status: "running" })]);
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const POSTGRES = { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, name: "pg-dp140" };

describe("databases", () => {
  it("POST /databases/postgresql with instant_deploy queues StartDatabase; its steps start the container and the status follows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const made = await api("POST", "/databases/postgresql", { ...POSTGRES, instant_deploy: true });
      expect(made.status).toBe(201);
      const uuid = made.body.uuid as string;
      expect(made.body.internal_db_url).toEqual(expect.stringContaining(`@${uuid}:5432/`));
      expect(created).toEqual([{ id: expect.stringMatching(new RegExp(`^database-start-${uuid}-[0-9a-z]+$`)), params: { orgId: ORG, resource: "database", job: "start", uuid, dockerCleanup: true } }]);
      // Nothing has run yet.
      expect((await api("GET", `/databases/${uuid}`)).body).toMatchObject({ status: "exited:unhealthy" });

      const server: FakeServer = { scripts: [], running: new Set() };
      const s = stepsOf();
      // `docker compose up` brings the container up.
      const result = await runResourceJob(s.steps, jobDeps(db, server, (script) => script.includes(`docker compose -f /data/coolify/databases/${uuid}/docker-compose.yml`) && server.running.add(uuid)), created[0]!.params);
      expect(result).toEqual({ error: null, status: "running:healthy" });
      // DP-196: the request's reservation renewed first, released last.
      expect(s.names).toEqual(["database start reservation", "database start 1", "database start 2", "database start 3", "database start 4", "database start release"]);
      const batch = server.scripts.find((x) => x.includes("docker compose"))!;
      expect(batch).toContain(`mkdir -p /data/coolify/databases/${uuid}`);
      expect(batch).toContain(`docker compose -f /data/coolify/databases/${uuid}/docker-compose.yml up -d`);
      expect((await api("GET", `/databases/${uuid}`)).body).toMatchObject({ status: "running:healthy" });
      expect((await rows(db, "SELECT started_at IS NOT NULL AS started FROM deploy.standalone_postgresqls WHERE uuid = $1", [uuid]))[0]).toEqual({ started: true });
    });
  });

  it("every engine's create takes instant_deploy and queues its start", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      for (const engine of ["postgresql", "mysql", "mariadb", "mongodb", "redis", "keydb", "dragonfly", "clickhouse"]) {
        const made = await api("POST", `/databases/${engine}`, { ...POSTGRES, name: `db-${engine}`, instant_deploy: true });
        expect([engine, made.status]).toEqual([engine, 201]);
        expect(created.at(-1)!.params).toMatchObject({ resource: "database", job: "start", uuid: made.body.uuid });
      }
      expect(created).toHaveLength(8);
    });
  });

  it("start, restart and stop are queued with Coolify's answers; stop's steps stop the container", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/databases/postgresql", POSTGRES)).body.uuid as string;
      expect(await api("POST", `/databases/${uuid}/start`)).toEqual({ status: 200, body: { message: "Database starting request queued." } });
      // DP-196: the queued start holds the database (DatabaseOperationReservation) until its run releases it.
      expect(await api("POST", `/databases/${uuid}/restart`)).toEqual({ status: 409, body: { message: "Another start, restart or import of this database is already in progress." } });
      await rows(db, "DELETE FROM deploy.database_operation_cache");
      expect(await api("POST", `/databases/${uuid}/restart`)).toEqual({ status: 200, body: { message: "Database restarting request queued." } });
      // An exited database is already stopped.
      expect(await api("POST", `/databases/${uuid}/stop`)).toEqual({ status: 400, body: { message: "Database is already stopped." } });
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy', started_at = now() WHERE uuid = $1", [uuid]);
      expect(await api("POST", `/databases/${uuid}/start`)).toEqual({ status: 400, body: { message: "Database is already running." } });
      expect(await api("POST", `/databases/${uuid}/stop?docker_cleanup=false`)).toEqual({ status: 200, body: { message: "Database stopping request queued." } });
      expect(created.map((c) => [c.params.job, c.params.dockerCleanup])).toEqual([
        ["start", true],
        ["restart", true],
        ["stop", false],
      ]);

      const server: FakeServer = { scripts: [], running: new Set([uuid]) };
      const s = stepsOf();
      expect(await runResourceJob(s.steps, jobDeps(db, server), created[2]!.params)).toEqual({ error: null, status: "exited:unhealthy" });
      expect(s.names).toEqual(["database stop"]);
      // DP-202: StopDatabase's expectStop($database).
      expect(await rows(db, "SELECT e.resource_type FROM deploy.resource_stop_expectations e JOIN deploy.standalone_postgresqls d ON d.id = e.resource_id WHERE d.uuid = $1 AND e.expires_at > now()", [uuid])).toEqual([
        { resource_type: "App\\Models\\StandalonePostgresql" },
      ]);
      expect(server.scripts).toContain(`docker stop --time=30 ${uuid}\ndocker rm -f ${uuid}`);
      expect((await api("GET", `/databases/${uuid}`)).body).toMatchObject({ status: "exited:unhealthy" });
    });
  });

  it("a restart runs RestartDatabase's checks, then the start", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/databases/postgresql", POSTGRES)).body.uuid as string;
      await api("POST", `/databases/${uuid}/restart`);
      const server: FakeServer = { scripts: [], running: new Set([uuid]) };
      const s = stepsOf();
      const result = await runResourceJob(s.steps, jobDeps(db, server), created[0]!.params);
      expect(result).toEqual({ error: null, status: "running:healthy" });
      expect(s.names[0]).toBe("database restart reservation");
      expect(s.names[1]).toBe("database restart 1");
      expect(s.names).toHaveLength(7);
      // DP-202: RestartDatabase's expectStop($database) before the start script stops the container.
      expect(await rows(db, "SELECT count(*)::int AS n FROM deploy.resource_stop_expectations WHERE resource_type = 'App\\Models\\StandalonePostgresql' AND expires_at > now()")).toEqual([{ n: 1 }]);
    });
  });

  it("a start refused by the server is the job's error, and nothing is stored as running", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      await rows(db, "UPDATE deploy.server_settings SET is_reachable = false WHERE server_id = 1");
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/databases/redis", { ...POSTGRES, instant_deploy: true })).body.uuid as string;
      const server: FakeServer = { scripts: [], running: new Set() };
      expect(await runResourceJob(stepsOf().steps, jobDeps(db, server), created[0]!.params)).toEqual({ error: "Server is not functional", status: null });
      expect(server.scripts).toEqual([]);
      expect((await api("GET", `/databases/${uuid}`)).body).toMatchObject({ status: "exited:unhealthy" });
    });
  });

  it("PATCH with instant_deploy saves, then queues RestartDatabase; making it public queues StartDatabaseProxy", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/databases/postgresql", POSTGRES)).body.uuid as string;
      expect(await api("PATCH", `/databases/${uuid}`, { description: "updated", instant_deploy: true, is_public: true, public_port: 15432 })).toEqual({ status: 200, body: { message: "Database updated." } });
      expect(created.map((c) => c.params.job)).toEqual(["proxy-start", "restart"]);
      expect((await rows(db, "SELECT description, is_public, public_port FROM deploy.standalone_postgresqls WHERE uuid = $1", [uuid]))[0]).toEqual({ description: "updated", is_public: true, public_port: 15432 });
    });
  });

  it("DELETE queues DeleteResourceJob: the container stopped, its directory and volumes removed, then the rows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/databases/postgresql", POSTGRES)).body.uuid as string;
      await rows(db, "UPDATE deploy.standalone_postgresqls SET status = 'running:healthy', started_at = now() WHERE uuid = $1", [uuid]);
      expect(await api("DELETE", `/databases/${uuid}?delete_volumes=true`)).toEqual({ status: 200, body: { message: "Database deletion request queued." } });
      expect(created[0]!.params).toEqual({ orgId: ORG, resource: "database", job: "delete", uuid, dockerCleanup: true, delete: { deleteVolumes: true, deleteConnectedNetworks: true, deleteConfigurations: true, dockerCleanup: true } });
      const volumes = (await rows(db, "SELECT v.name FROM deploy.local_persistent_volumes v JOIN deploy.standalone_postgresqls d ON v.resource_id = d.id AND v.resource_type = 'App\\Models\\StandalonePostgresql' WHERE d.uuid = $1", [uuid])).map((r) => r.name as string);
      expect(volumes.length).toBeGreaterThan(0);

      const server: FakeServer = { scripts: [], running: new Set([uuid]) };
      const s = stepsOf();
      expect(await runResourceJob(s.steps, jobDeps(db, server), created[0]!.params)).toEqual({ error: null });
      expect(s.names).toEqual(["database cleanup on server", "database delete rows"]);
      expect(server.scripts).toContain(`rm -rf /data/coolify/databases/${uuid}`);
      for (const name of volumes) expect(server.scripts).toContain(`docker volume rm -f '${name}'`);
      expect(await rows(db, "SELECT id FROM deploy.standalone_postgresqls WHERE uuid = $1", [uuid])).toEqual([]);
      expect((await api("GET", `/databases/${uuid}`)).status).toBe(404);
    });
  });

  it("without the bindings every route keeps its 501", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(false);
      const api = apiOf(db, env);
      expect((await api("POST", "/databases/postgresql", { ...POSTGRES, instant_deploy: true })).status).toBe(501);
      const uuid = (await api("POST", "/databases/postgresql", POSTGRES)).body.uuid as string;
      expect((await api("POST", `/databases/${uuid}/start`)).status).toBe(501);
      expect((await api("POST", `/databases/${uuid}/restart`)).status).toBe(501);
      expect((await api("PATCH", `/databases/${uuid}`, { instant_deploy: true })).status).toBe(501);
      expect(created).toEqual([]);
    });
  });
});

describe("services", () => {
  const KUMA = { type: "uptime-kuma", project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER };

  it("POST /services with a one-click type and instant_deploy queues StartService; its steps write the files, run compose and read the status", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const made = await api("POST", "/services", { ...KUMA, instant_deploy: true });
      expect(made.status).toBe(201);
      const uuid = made.body.uuid as string;
      expect(made.body.domains).toEqual([expect.stringMatching(/^https?:\/\//)]);
      expect(created).toEqual([{ id: expect.stringMatching(new RegExp(`^service-start-${uuid}-`)), params: { orgId: ORG, resource: "service", job: "start", uuid, pullLatestImages: false, dockerCleanup: true } }]);

      const server: FakeServer = { scripts: [], running: new Set() };
      const s = stepsOf();
      const result = await runResourceJob(s.steps, jobDeps(db, server, (script) => script.includes(`--project-name ${uuid} up -d`) && server.running.add(`uptime-kuma-${uuid}`)), created[0]!.params);
      expect(result).toEqual({ error: null, status: "running:healthy" });
      expect(s.names).toEqual(["service start", "service status 1"]);
      const workdir = `/data/coolify/services/${uuid}`;
      expect(server.scripts[0]).toBe(`mkdir -p ${workdir}`);
      // The compose file and the .env travel on stdin (base64 in the batch), never as an argument.
      expect(server.scripts[1]).toMatch(new RegExp(`^echo '[A-Za-z0-9+/=]+' \\| base64 -d \\| tee '${workdir}/docker-compose.yml' > /dev/null$`));
      const compose = Buffer.from(/^echo '([^']+)'/.exec(server.scripts[1]!)![1]!, "base64").toString();
      expect(compose).toContain(`uptime-kuma-${uuid}`);
      const env2 = Buffer.from(/^echo '([^']+)'/.exec(server.scripts[2]!)![1]!, "base64").toString();
      expect(env2.split("\n")[0]).toBe("SERVICE_NAME_UPTIME_KUMA=uptime-kuma");
      expect(env2).toContain(`COOLIFY_RESOURCE_UUID=${uuid}`);
      expect(server.scripts[3]).toMatch(new RegExp(`^mv ${workdir}/[A-Za-z0-9]+\\.env\\.tmp ${workdir}/\\.env$`));
      const batch = server.scripts.find((x) => x.includes(" up -d "))!;
      expect(batch.split("\n")).toEqual(
        expect.arrayContaining([
          `echo 'Saved configuration files to ${workdir}.'`,
          `touch ${workdir}/.env`,
          `docker compose --project-directory ${workdir} -f ${workdir}/docker-compose.yml --project-name ${uuid} up -d --remove-orphans --force-recreate --build < /dev/null`,
          `docker network connect ${uuid} coolify-proxy >/dev/null 2>&1 || true`,
        ]),
      );
      // An instant deploy does not pull first (StartService::dispatch($service)).
      expect(batch).not.toContain(" pull < /dev/null");
      expect((await api("GET", `/services/${uuid}`)).body).toMatchObject({ status: "running:healthy" });
    });
  });

  it("a Compose file given as docker_compose_raw with instant_deploy is queued the same way", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const raw = Buffer.from("services:\n  web:\n    image: nginx:alpine\n").toString("base64");
      const made = await apiOf(db, env)("POST", "/services", { project_uuid: PROJECT, environment_name: "production", server_uuid: SERVER, docker_compose_raw: raw, instant_deploy: true });
      expect(made.status).toBe(201);
      expect(created[0]!.params).toMatchObject({ resource: "service", job: "start", uuid: made.body.uuid });
    });
  });

  it("start, restart and stop are queued with Coolify's answers; stop's steps stop the containers and the parts are exited", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/services", KUMA)).body.uuid as string;
      expect(await api("POST", `/services/${uuid}/start`)).toEqual({ status: 200, body: { message: "Service starting request queued." } });
      expect(await api("POST", `/services/${uuid}/restart?latest=true`)).toEqual({ status: 200, body: { message: "Service restarting request queued." } });
      expect(await api("POST", `/services/${uuid}/stop`)).toEqual({ status: 400, body: { message: "Service is already stopped." } });
      await rows(db, "UPDATE deploy.service_applications SET status = 'running:healthy' WHERE service_id = (SELECT id FROM deploy.services WHERE uuid = $1)", [uuid]);
      expect(await api("POST", `/services/${uuid}/stop`)).toEqual({ status: 200, body: { message: "Service stopping request queued." } });
      expect(created.map((c) => [c.params.job, (c.params as { pullLatestImages: boolean }).pullLatestImages])).toEqual([
        ["start", true],
        ["restart", true],
        ["stop", false],
      ]);

      // The API's start pulls first.
      const server: FakeServer = { scripts: [], running: new Set() };
      await runResourceJob(stepsOf().steps, jobDeps(db, server), created[0]!.params);
      expect(server.scripts.find((x) => x.includes(" up -d "))).toContain(`--project-name ${uuid} pull < /dev/null`);
      // DP-202: StartService's expectStop() of each part (Compose recreates the containers).
      const parts = "SELECT e.resource_type FROM deploy.resource_stop_expectations e JOIN deploy.service_applications p ON p.id = e.resource_id AND e.resource_type = 'App\\Models\\ServiceApplication' WHERE p.service_id = (SELECT id FROM deploy.services WHERE uuid = $1)";
      expect(await rows(db, parts, [uuid])).toEqual([{ resource_type: "App\\Models\\ServiceApplication" }]);
      await rows(db, "DELETE FROM deploy.resource_stop_expectations");

      const running: FakeServer = { scripts: [], running: new Set([`uptime-kuma-${uuid}`]) };
      const s = stepsOf();
      expect(await runResourceJob(s.steps, jobDeps(db, running), created[2]!.params)).toEqual({ error: null, status: "exited" });
      expect(running.scripts).toContain(`docker stop --time=30 'uptime-kuma-${uuid}'\ndocker rm -f 'uptime-kuma-${uuid}'`);
      expect((await api("GET", `/services/${uuid}`)).body).toMatchObject({ status: "exited" });
      // DP-202: StopService's expectStop() of each application and database.
      expect(await rows(db, parts, [uuid])).toEqual([{ resource_type: "App\\Models\\ServiceApplication" }]);
    });
  });

  it("a restart stops the containers only once every image is on the server", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/services", KUMA)).body.uuid as string;
      await api("POST", `/services/${uuid}/restart`);
      const server: FakeServer = { scripts: [], running: new Set() };
      await runResourceJob(stepsOf().steps, jobDeps(db, server), created[0]!.params);
      const batch = server.scripts.find((x) => x.includes(" up -d "))!.split("\n");
      const check = batch.indexOf(`docker compose --project-directory /data/coolify/services/${uuid} -f /data/coolify/services/${uuid}/docker-compose.yml --project-name ${uuid} up --no-start --no-recreate < /dev/null`);
      const stop = batch.indexOf(`docker stop --time=30 'uptime-kuma-${uuid}' || true`);
      expect(check).toBeGreaterThan(-1);
      expect(stop).toBeGreaterThan(check);
    });
  });

  it("DELETE queues DeleteResourceJob: stopped, containers, volumes, network and directory removed, then the rows", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(true);
      const api = apiOf(db, env);
      const uuid = (await api("POST", "/services", KUMA)).body.uuid as string;
      expect(await api("DELETE", `/services/${uuid}`)).toEqual({ status: 200, body: { message: "Service deletion request queued." } });
      const volumes = (await rows(db, "SELECT v.name FROM deploy.local_persistent_volumes v JOIN deploy.service_applications a ON v.resource_id = a.id AND v.resource_type = 'App\\Models\\ServiceApplication' JOIN deploy.services s ON s.id = a.service_id WHERE s.uuid = $1", [uuid])).map((r) => r.name as string);
      expect(volumes.length).toBeGreaterThan(0);
      const server: FakeServer = { scripts: [], running: new Set([`uptime-kuma-${uuid}`]) };
      const s = stepsOf();
      expect(await runResourceJob(s.steps, jobDeps(db, server), created[0]!.params)).toEqual({ error: null });
      expect(s.names).toEqual(["service stop", "service cleanup on server", "service delete rows"]);
      expect(server.scripts.some((x) => x.startsWith("sh -c ") && x.includes(uuid) && x.includes("docker rm -f $container_ids"))).toBe(true);
      for (const name of volumes) expect(server.scripts).toContain(`docker volume rm -f '${name}'`);
      expect(server.scripts).toEqual(expect.arrayContaining([`docker network disconnect ${uuid} coolify-proxy`, `docker network rm ${uuid}`, `rm -rf /data/coolify/services/${uuid}`]));
      expect(await rows(db, "SELECT id FROM deploy.services WHERE uuid = $1", [uuid])).toEqual([]);
    });
  });

  it("without the bindings every route keeps its 501", async () => {
    await fixture.inCase(async (db) => {
      await validatedServer(db);
      const { env, created } = envOf(false);
      const api = apiOf(db, env);
      expect((await api("POST", "/services", { ...KUMA, instant_deploy: true })).status).toBe(501);
      const uuid = (await api("POST", "/services", KUMA)).body.uuid as string;
      expect((await api("POST", `/services/${uuid}/start`)).status).toBe(501);
      expect((await api("POST", `/services/${uuid}/restart`)).status).toBe(501);
      expect((await api("PATCH", `/services/${uuid}`, { instant_deploy: true })).status).toBe(501);
      expect(created).toEqual([]);
    });
  });
});

describe("StartService's files and commands", () => {
  const variable = (key: string, value: string | null, over: Partial<ServiceStartVariable> = {}): ServiceStartVariable => ({
    key,
    value,
    realValue: value,
    is_literal: false,
    is_multiline: false,
    is_runtime: true,
    is_buildtime: false,
    is_shown_once: false,
    referencesLockedSharedVariable: false,
    preserve_compose_null: false,
    ...over,
  });
  const input = (over: Partial<ServiceStartInput> = {}): ServiceStartInput => ({
    uuid: "svc1",
    docker_compose: "services:\n  my-app:\n    image: nginx\n    environment:\n      - PASSTHROUGH\nnetworks:\n  svc1:\n    external: true\n",
    docker_compose_raw: "services:\n  my-app:\n    image: nginx\n    environment:\n      - PASSTHROUGH\n",
    connect_to_docker_network: false,
    destinationNetwork: "coolify",
    partNames: ["my-app"],
    storageNames: [],
    variables: [],
    dockerVersion: null,
    ...over,
  });

  it("writes SERVICE_NAME_*, COOLIFY_RESOURCE_UUID, then SERVICE_* first, references to them next, unset pass-throughs left out", () => {
    const file = serviceEnvironmentFile(
      input({
        variables: [
          variable("PLAIN", "a$b"),
          variable("REF", "${SERVICE_PASSWORD_X}"),
          variable("SERVICE_PASSWORD_X", "secret"),
          variable("PASSTHROUGH", null),
          variable("LITERAL", "x$y", { is_literal: true }),
          variable("EMPTY", null, { preserve_compose_null: true }),
        ],
      }),
    );
    expect(file.split("\n")).toEqual(["SERVICE_NAME_MY_APP=my-app", "COOLIFY_RESOURCE_UUID=svc1", 'SERVICE_PASSWORD_X="secret"', 'REF="${SERVICE_PASSWORD_X}"', 'PLAIN="a$b"', 'LITERAL="x\\$y"', "EMPTY="]);
  });

  it("creates the network, connects the predefined network before the start, and joins the proxy", () => {
    const commands = serviceStartCommands(input({ connect_to_docker_network: true }), { pullLatestImages: false, stopBeforeStart: false, contentFileEchoes: [], projectMounts: "" });
    expect(commands).toEqual([
      "echo 'Saved configuration files to /data/coolify/services/svc1.'",
      "touch /data/coolify/services/svc1/.env",
      "echo 'Creating Docker network.'",
      "docker network inspect svc1 >/dev/null 2>&1 || docker network create --attachable svc1",
      "echo Starting service.",
      "docker compose --project-directory /data/coolify/services/svc1 -f /data/coolify/services/svc1/docker-compose.yml --project-name svc1 up -d --remove-orphans --force-recreate --build --no-start < /dev/null",
      "docker container inspect --format '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}' 'my-app-svc1' | grep -qxF 'coolify' || docker network connect --alias 'my-app-svc1' 'coolify' 'my-app-svc1' || echo 'Warning: Could not connect my-app to the coolify network.'",
      "docker compose --project-directory /data/coolify/services/svc1 -f /data/coolify/services/svc1/docker-compose.yml --project-name svc1 start < /dev/null",
      "docker network connect svc1 coolify-proxy >/dev/null 2>&1 || true",
    ]);
  });
});
