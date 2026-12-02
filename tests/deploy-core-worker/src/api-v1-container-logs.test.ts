// DP-159: /api/v1's container logs over the SSH executor — an application's (and a preview's), a standalone database's,
// a service's and a service part's. The fixture's rows (api-v1-database.ts) with a fake SSH_SESSION binding whose
// server answers `docker ps`, `docker inspect` and `docker logs` as each case says; the batches it receives are the
// commands Coolify's helpers build. Without the binding the routes keep their 501 (the goldens' suites).
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { buildContainerLogsCommand, dockerLabels, normalizeLogLines, parseLogTimestampFlag, removeAnsiColors } from "@deploy-core-worker/servers/container-logs";
import { RESOURCE_LOGS_API_MESSAGES } from "@deploy-core-worker/api-v1/resource-logs";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const APP = "a1parityimageapp00000001";
const GIT_APP = "a2paritygitapp0000000002";
const POSTGRES = "b1paritypostgres00000001";
const SERVICE = "f1parityservice000000001";
const SERVICE_APP = "g1paritywebapplication01";
const SERVICE_DB = "h1paritydatabase00000001";

/** A server: what each command answers (by the first word that tells it apart), else exit 127. */
type Answers = (command: string) => { out?: string; err?: string; exit?: number } | undefined;

function fakeExecutor(answers: Answers, batches: string[]): ExecutorFetch {
  return async (path, init) => {
    expect(path).toBe("/exec");
    const req = JSON.parse(init.body) as { commands: string[]; timeout?: number };
    const command = req.commands.join("\n");
    batches.push(command);
    const answer = answers(command) ?? { err: "command not found", exit: 127 };
    const events: unknown[] = [{ t: "hostkey", key: "ssh-ed25519 AAAA" }];
    for (const line of (answer.out ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "out", line });
    for (const line of (answer.err ?? "").split("\n").filter((l) => l !== "")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exit ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n", { status: 200 });
  };
}

function binding(fetcher: ExecutorFetch): NonNullable<Env["SSH_SESSION"]> {
  return {
    idFromName: (name: string) => name,
    get: () => ({ fetch: async (request: Request) => fetcher(new URL(request.url).pathname, { method: "POST", body: await request.text(), headers: {} }) }),
  } as unknown as NonNullable<Env["SSH_SESSION"]>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answering = (body: unknown) => ({ fetch: async () => json(body) }) as unknown as Fetcher;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const set = (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows);

function apiOf(db: TransactionalSqlExecutor, answers: Answers | null) {
  const batches: string[] = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: answering({ data: { memberships: [] } }),
    POLICY_WORKER: answering({ data: { decision: "allow", allow: true } }),
    ...(answers ? { SSH_SESSION: binding(fakeExecutor(answers, batches)) } : {}),
  } as Env;
  const runners: Partial<ApiV1Runners> = {
    sql: (_e, _o, fn) => withOrg(db, ORG, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
  };
  const call = async (path: string, method = "GET"): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: `usr_${"1".padStart(32, "0")}`, [API_V1_HEADERS.abilities]: "root", [API_V1_HEADERS.canReadSensitive]: "1" });
    const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers });
    const res = await handleApiV1(req, env, "req_1", { subjectId: `usr_${"1".padStart(32, "0")}`, subjectType: "user" }, ORG, ORG_PUBLIC, path.split("?")[0]!, runners);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, batches };
}

const ps = (...containers: Array<Record<string, unknown>>) => containers.map((c) => JSON.stringify(c)).join("\n");
const isPs = (command: string, label: string) => command.startsWith("docker ps -a --filter 'label=" + label);
const logsOf = (command: string): RegExpExecArray | null => /^timeout -k 5s 30s docker logs -n (\S+)( --timestamps)? '([^']+)' 2>&1$/.exec(command);

describe("Coolify's helpers", () => {
  it("normalizeLogLines(), parseLogTimestampFlag()", () => {
    expect([null, "", "abc", "50", " 50 ", "007", "-1", "-2", "all", "20000", "0", "+5"].map((v) => normalizeLogLines(v))).toEqual([100, 100, 100, 50, 50, 100, "all", 100, "all", 10000, 0, 5]);
    expect([null, "1", "true", "On", "yes", "0", "no", "maybe"].map(parseLogTimestampFlag)).toEqual([false, true, true, true, true, false, false, false]);
  });

  it("buildContainerLogsCommand(), removeAnsiColors(), format_docker_labels_to_json()", () => {
    expect(buildContainerLogsCommand(false, "abc", 100, true)).toBe("timeout -k 5s 30s docker logs -n 100 --timestamps 'abc' 2>&1");
    expect(buildContainerLogsCommand(true, "it's", "all")).toBe("timeout -k 5s 30s docker service logs -n all 'it'\\''s' 2>&1");
    expect(removeAnsiColors("\x1b[32mgreen\x1b[0m \x1b[1;31mred")).toBe("green red");
    expect(Object.fromEntries(dockerLabels("coolify.name=web-x,com.docker.compose.service=web,broken,a=b=c"))).toEqual({ "coolify.name": "web-x", "com.docker.compose.service": "web", a: "b=c" });
  });
});

describe("an application's logs (ApplicationsController::logs_by_uuid)", () => {
  it("lists the containers, picks the running one and returns its logs with the secrets redacted", async () => {
    await fixture.inCase(async (db) => {
      const t = apiOf(db, (command) => {
        if (isPs(command, `coolify.applicationUuid=${APP}`)) {
          return { out: ps({ ID: "c-old", State: "exited", Labels: "coolify.applicationId=1" }, { ID: "c-run", State: "running", Labels: "coolify.applicationId=1" }, { ID: "c-pr", State: "running", Labels: "coolify.pullRequestId=3" }) };
        }
        const logs = logsOf(command);
        if (logs?.[3] === "c-run") return { out: `\x1b[32mlistening\x1b[0m lines=${logs[1]} ts=${logs[2] ? "yes" : "no"} token=s3cr3t-value foo=bar` };
        return undefined;
      });
      const r = await t.call(`/applications/${APP}/logs?lines=20&show_timestamps=true`);
      expect(r.status).toBe(200);
      // SECRET_TOKEN is locked, so always hidden; FOO's "bar" is a known value too short to match safely (the redactor's rule).
      expect(r.body).toEqual({ logs: "listening lines=20 ts=yes token=<REDACTED> foo=bar" });
      expect(t.batches).toHaveLength(2);
      expect(t.batches[0]!.split("\n")).toHaveLength(3);
    });
  });

  it("the container of a Compose service_name, or Coolify's 404; no container is 'Application is not running.'", async () => {
    await fixture.inCase(async (db) => {
      let containers = ps({ ID: "c-web", State: "exited", Labels: "com.docker.compose.service=web" }, { ID: "c-api", State: "running", Labels: "com.docker.compose.service=api" });
      const t = apiOf(db, (command) => (isPs(command, `coolify.applicationUuid=${APP}`) ? { out: containers } : logsOf(command) ? { out: `from ${logsOf(command)![3]}` } : undefined));
      expect((await t.call(`/applications/${APP}/logs?service_name=web`)).body).toEqual({ logs: "from c-web" });
      expect(await t.call(`/applications/${APP}/logs?service_name=db`)).toEqual({ status: 404, body: { message: "No container found for service_name 'db'." } });
      containers = "";
      expect(await t.call(`/applications/${APP}/logs`)).toEqual({ status: 400, body: { message: "Application is not running." } });
    });
  });

  it("a preview's logs read only that pull request's containers", async () => {
    await fixture.inCase(async (db) => {
      const t = apiOf(db, (command) =>
        isPs(command, `coolify.applicationUuid=${APP}`)
          ? { out: ps({ ID: "c-base", State: "running", Labels: "coolify.applicationId=1" }, { ID: "c-pr3", State: "running", Labels: "coolify.pullRequestId=3" }, { ID: "c-pr4", State: "running", Labels: "coolify.pullRequestId=4" }) }
          : logsOf(command)
            ? { out: `from ${logsOf(command)![3]}` }
            : undefined,
      );
      expect((await t.call(`/applications/${APP}/previews/3/logs`)).body).toEqual({ logs: "from c-pr3" });
      expect((await t.call(`/applications/${APP}/previews/9/logs`)).status).toBe(404);
    });
  });

  it("a command that fails is Coolify's uncaught exception: 500", async () => {
    await fixture.inCase(async (db) => {
      const t = apiOf(db, (command) => (isPs(command, `coolify.applicationUuid=${APP}`) ? { err: "Cannot connect to the Docker daemon", exit: 1 } : undefined));
      expect(await t.call(`/applications/${APP}/logs`)).toEqual({ status: 500, body: { message: "Server Error" } });
    });
  });

  it("a Swarm server has no containers: 400 without running anything", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_swarm_manager = true WHERE server_id = 1");
      const t = apiOf(db, () => ({ out: "" }));
      expect(await t.call(`/applications/${APP}/logs`)).toEqual({ status: 400, body: { message: "Application is not running." } });
      expect(t.batches).toEqual([]);
    });
  });

  it("without SSH_SESSION: the 501 it answered before", async () => {
    await fixture.inCase(async (db) => {
      expect((await apiOf(db, null).call(`/applications/${GIT_APP}/logs`)).status).toBe(501);
    });
  });
});

describe("a database's and a service's logs", () => {
  it("a database: its first container; its password is a locked secret", async () => {
    await fixture.inCase(async (db) => {
      const t = apiOf(db, (command) => (isPs(command, `coolify.databaseUuid=${POSTGRES}`) ? { out: ps({ ID: "pg1", State: "running" }) } : logsOf(command)?.[3] === "pg1" ? { out: "auth pgSecretPass1 ok" } : undefined));
      expect(await t.call(`/databases/${POSTGRES}/logs`)).toEqual({ status: 200, body: { logs: "auth <REDACTED> ok" } });
      const none = apiOf(db, (command) => (isPs(command, "coolify.databaseUuid=") ? { out: "" } : undefined));
      expect(await none.call(`/databases/${POSTGRES}/logs`)).toEqual({ status: 400, body: { message: "Database is not running." } });
      expect((await apiOf(db, null).call(`/databases/${POSTGRES}/logs`)).body).toEqual({ message: RESOURCE_LOGS_API_MESSAGES.databaseLogsUnavailable });
    });
  });

  it("a service: the container named {sub_service_name}-{uuid}, or 'Container not found.'", async () => {
    await fixture.inCase(async (db) => {
      const t = apiOf(db, (command) =>
        isPs(command, `coolify.serviceUuid=${SERVICE}`)
          ? { out: ps({ ID: "s-db", Labels: `coolify.name=db-${SERVICE}` }, { ID: "s-web", Labels: `coolify.name=web-${SERVICE}` }) }
          : logsOf(command)
            ? { out: `from ${logsOf(command)![3]} pass=dbSecretPass1` }
            : undefined,
      );
      expect(await t.call(`/services/${SERVICE}/logs?sub_service_name=web`)).toEqual({ status: 200, body: { logs: "from s-web pass=<REDACTED>" } });
      expect(await t.call(`/services/${SERVICE}/logs?sub_service_name=cache`)).toEqual({ status: 404, body: { message: "Container not found." } });
    });
  });

  it("a service part: docker inspect of {name}-{service uuid}, then its logs (no timestamps)", async () => {
    await fixture.inCase(async (db) => {
      await set(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
      let running = true;
      const t = apiOf(db, (command) => {
        if (command === `timeout -k 5s 20s docker inspect --format '{{json .}}' 'web-${SERVICE}'`) return running ? { out: JSON.stringify({ State: { Status: "running" } }) } : { err: "No such object", exit: 1 };
        const logs = logsOf(command);
        return logs ? { out: `web ${logs[1]}${logs[2] ?? ""}` } : undefined;
      });
      expect(await t.call(`/services/${SERVICE}/applications/${SERVICE_APP}/logs?lines=5&show_timestamps=1`)).toEqual({ status: 200, body: { logs: "web 5" } });
      running = false;
      expect(await t.call(`/services/${SERVICE}/applications/${SERVICE_APP}/logs`)).toEqual({ status: 400, body: { message: "Service application container is not running." } });
      expect(await t.call(`/services/${SERVICE}/databases/${SERVICE_DB}/logs`)).toEqual({ status: 400, body: { message: "Service database container is not running." } });
    });
  });
});
