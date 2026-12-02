// The runtime Logs page (DP-172): Coolify's Logs and GetLogs components. The choice of deployment, service and sources
// and the merge of a service's containers are held to Coolify's own PHP (fixtures/runtime-logs/goldens.json); the
// commands the viewer runs, its bounds and refusals, and the redaction of what is copied or downloaded are checked
// against the API fixture's database (api-v1-database.ts) over an SSH executor that answers what each test scripts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withOrg } from "@saas/db/deploy";
import type { Env } from "@deploy-core-worker/env";
import type { ServerRemote, ServerRemoteOf } from "@deploy-core-worker/servers/remote";
import { selectLogTargets, type LogServer } from "@deploy-core-worker/runtime-logs/targets";
import { getLogs, joinMergedLines, stripDockerTimestamp, type LogRequest, type LogServerRef } from "@deploy-core-worker/runtime-logs/get-logs";
import { readRuntimeLogs, saveShowTimeStamps, showRuntimeLogs, RUNTIME_LOGS_MESSAGES, type RuntimeLogsContext } from "@deploy-core-worker/runtime-logs/page";
import { handleRuntimeLogs, isRuntimeLogsRoute, type RuntimeLogsRunner } from "@deploy-core-worker/handlers/runtime-logs";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const fixtureFile = (name: string) => JSON.parse(readFileSync(join(process.cwd(), "fixtures", "runtime-logs", name), "utf8"));
const CASES = fixtureFile("cases.json") as {
  select: Array<{ id: string; servers: LogServer[]; deployment: string; service: string; groupDeployments: boolean }>;
  merge: Array<{ id: string; groups: Array<{ label: string; logs: string }> }>;
  sort: Array<{ id: string; logs: string }>;
};
const GOLDENS = fixtureFile("goldens.json") as {
  select: Record<string, unknown>;
  merge: Record<string, Record<string, string>>;
  strip: Array<{ line: string; stripped: string }>;
  sort: Record<string, string>;
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response): Fetcher =>
  ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;
/** The worker's env: policy-worker allows reading, and writing when `write`; the SSH executor bound when `ssh`. */
function env(write: boolean, ssh = true): Env {
  return {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    ...(ssh ? { SSH_SESSION: {} as Env["SSH_SESSION"] } : {}),
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(async (req) => {
      const { action } = (await req.json()) as { action: string };
      const allow = action === "deploy.resource.write" ? write : true;
      return json({ data: { decision: allow ? "allow" : "deny", allow } });
    }),
  } as Env;
}
const actor = { subjectId: "usr_1", subjectType: "user" };

describe("RuntimeLogTargets::select() (Coolify's PHP)", () => {
  it.each(CASES.select.map((c) => [c.id, c] as const))("%s", (id, c) => {
    expect(selectLogTargets(c.servers, c.deployment, c.service, c.groupDeployments)).toEqual(GOLDENS.select[id]);
  });
});

describe("GetLogs: merged lines, timestamps, sort (Coolify's PHP)", () => {
  it.each(CASES.merge.map((c) => [c.id, c] as const))("%s", (id, c) => {
    const golden = GOLDENS.merge[id]!;
    expect(joinMergedLines(c.groups, false, false)).toBe(golden["keep-show"]);
    expect(joinMergedLines(c.groups, true, false)).toBe(golden["strip-show"]);
    expect(joinMergedLines(c.groups, false, true)).toBe(golden["keep-export"]);
    expect(joinMergedLines(c.groups, true, true)).toBe(golden["strip-export"]);
  });
  it("stripDockerTimestamp()", () => {
    for (const { line, stripped } of GOLDENS.strip) expect(stripDockerTimestamp(line)).toBe(stripped);
  });
  it.each(CASES.sort.map((c) => [c.id, c] as const))("runLogCommand()'s sort: %s", async (id, c) => {
    const server: LogServerRef = { uuid: "s1", name: "main", functional: true, swarm: false };
    const out = await getLogs(async () => c.logs, { server: "s1", container: "web", sources: [], lines: 100, showTimeStamps: true }, [server]);
    expect(out).toBe(GOLDENS.sort[id]);
  });
});

describe("GetLogs: commands and bounds", () => {
  const main: LogServerRef = { uuid: "s1", name: "main", functional: true, swarm: false };
  const swarm: LogServerRef = { uuid: "s2", name: "swarm", functional: true, swarm: true };
  const down: LogServerRef = { uuid: "s3", name: "down", functional: false, swarm: false };
  const servers = [main, swarm, down];
  function recorder(answer: (command: string) => string = () => "") {
    const commands: Array<[string, string]> = [];
    return { commands, run: async (s: LogServerRef, command: string) => (commands.push([s.uuid, command]), answer(command)) };
  }
  const single = (over: Partial<LogRequest> = {}): LogRequest => ({ server: "s1", container: "web-abc", sources: [], lines: 100, showTimeStamps: true, ...over });

  it("reads the tail with timestamps, bounded at 5 MB and one byte", async () => {
    const r = recorder();
    await getLogs(r.run, single(), servers);
    expect(r.commands).toEqual([["s1", "(timeout -k 5s 30s docker logs -n 100 -t web-abc) 2>&1 | head -c 5242881"]]);
  });
  it("resolves the line count: nothing or less than one is 1000, -1 is all, at most 50,000", async () => {
    const r = recorder();
    for (const lines of [null, 0, -1, 70000]) await getLogs(r.run, single({ lines }), servers);
    expect(r.commands.map(([, c]) => /-n (\S+)/.exec(c)![1])).toEqual(["1000", "1000", "all", "50000"]);
  });
  it("streams from a Docker timestamp with -n, and ignores anything else", async () => {
    const r = recorder();
    await getLogs(r.run, single({ since: "2026-11-20T10:00:01.123456789Z" }), servers);
    await getLogs(r.run, single({ since: "2026-11-20T10:00:01Z; rm -rf /" }), servers);
    expect(r.commands[0]![1]).toBe("(timeout -k 5s 30s docker logs --since 2026-11-20T10:00:01.123456789Z -n 50000 -t web-abc) 2>&1 | head -c 5242881");
    expect(r.commands[1]![1]).toContain("docker logs -n 100 -t web-abc");
  });
  it("uses docker service logs on Swarm", async () => {
    const r = recorder();
    await getLogs(r.run, single({ server: "s2", container: "db_db" }), servers);
    expect(r.commands[0]![1]).toContain("docker service logs -n 100 -t db_db");
  });
  it("refuses another server, an unsafe name, and reads nothing from a server that is not functional", async () => {
    const r = recorder();
    expect(await getLogs(r.run, single({ server: "elsewhere" }), servers)).toBe("Unauthorized.");
    expect(await getLogs(r.run, single({ container: "web;id" }), servers)).toBe("Invalid container name.");
    expect(await getLogs(r.run, single({ server: "s3" }), servers)).toBe("");
    expect(r.commands).toEqual([]);
  });
  it("marks output cut at the limit, and removes colours", async () => {
    const big = "x".repeat(5 * 1024 * 1024 + 1);
    expect(await getLogs(async () => big, single(), servers)).toBe(`${"x".repeat(5 * 1024 * 1024)}\n\n[... Output truncated at 5MB limit ...]`);
    expect(await getLogs(async () => "2026-11-20T10:00:01Z \x1b[31mred\x1b[0m\n", single(), servers)).toBe("2026-11-20T10:00:01Z red");
  });
  it("merges a service's sources, each from its own --since, and refuses the whole read for one bad source", async () => {
    const r = recorder((c) => (c.includes("web-1") ? "2026-11-20T10:00:02Z b" : "2026-11-20T10:00:01Z a"));
    const sources = [
      { server: "s1", container: "web-1", label: "web 1" },
      { server: "s1", container: "web-2", label: "web 2" },
      { server: "s3", container: "web-3", label: "web 3" },
    ];
    const out = await getLogs(r.run, single({ sources, since: { "web 1": "2026-11-20T10:00:00Z" } }), servers);
    expect(out).toBe("web 2\t2026-11-20T10:00:01Z a\nweb 1\t2026-11-20T10:00:02Z b");
    expect(r.commands.map(([, c]) => c)).toEqual([
      "(timeout -k 5s 30s docker logs --since 2026-11-20T10:00:00Z -n 50000 -t web-1) 2>&1 | head -c 5242881",
      "(timeout -k 5s 30s docker logs -n 100 -t web-2) 2>&1 | head -c 5242881",
    ]);
    for (const bad of [
      [...sources, { server: "elsewhere", container: "x", label: "x" }],
      [{ server: "s1", container: "web-1", label: "a" }, { server: "s1", container: "web-2", label: "a" }],
      [{ server: "s1", container: "web-1", label: "a\tb" }],
      [{ server: "s1", container: "$(id)", label: "a" }],
    ]) {
      expect(await getLogs(r.run, single({ sources: bad }), servers)).toBe("Unauthorized.");
    }
  });
});

describe("the page over the fixture's database", () => {
  let fixture: FixtureDatabase;
  beforeAll(async () => {
    fixture = await fixtureDatabase();
  }, 120_000);
  afterAll(async () => fixture?.pg.close());

  const ORG = ORG_UUID[1]!;
  const APP = "a1parityimageapp00000001";
  const POSTGRES = "b1paritypostgres00000001";
  const SERVICE = "f1parityservice000000001";
  const SERVER = "s1parityserveruuid000001";

  type Script = { ps?: string | Error; logs?: string };
  function remote(script: Script, seen: string[][]): ServerRemoteOf {
    return async () =>
      ({
        run: async (commands: string[]) => {
          seen.push(commands);
          if (script.ps instanceof Error) throw script.ps;
          return script.ps ?? "";
        },
        exec: async (commands: string[]) => {
          seen.push(commands);
          return { stdout: (script.logs ?? "").split("\n"), stderr: [], exitCode: 0, hostKey: null, error: null };
        },
      }) satisfies ServerRemote;
  }
  async function withCtx<T>(script: Script | null, fn: (ctx: RuntimeLogsContext, seen: string[][]) => Promise<T>, functional = true): Promise<T> {
    return fixture.inCase(async (db) => {
      const seen: string[][] = [];
      return withOrg(db, ORG, async (tx) => {
        if (functional) await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true WHERE server_id = 1");
        return fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: script ? remote(script, seen) : null }, seen);
      });
    });
  }
  const ps = (...containers: object[]) => containers.map((c) => JSON.stringify(c)).join("\n");

  it("lists an application's containers by its owner labels and picks production", async () => {
    const page = await withCtx(
      { ps: ps({ ID: "c1", Names: `${APP}-101`, State: "running", Labels: "coolify.pullRequestId=0" }, { ID: "c1", Names: `${APP}-101`, State: "running" }, { ID: "c2", Names: `${APP}-pr-4-1`, State: "exited", Labels: "coolify.pullRequestId=4" }) },
      async (ctx, seen) => {
        const p = await showRuntimeLogs(ctx, "application", APP, { pullRequestId: "0", service: "" });
        expect(seen[0]).toEqual([
          `docker ps -a --filter 'label=coolify.applicationUuid=${APP}' --format '{{json .}}'`,
          `docker ps -a --filter 'label=coolify.applicationId' --filter 'label=com.docker.compose.project=${APP}' --format '{{json .}}'`,
          `docker ps -a --filter 'label=coolify.applicationId' --filter 'name=${APP}' --format '{{json .}}'`,
        ]);
        return p;
      },
    );
    expect(page!.totalContainers).toBe(2);
    expect(page!.targets.deployments.map((d) => d.label)).toEqual(["Production", "PR #4"]);
    expect(page!.primary).toEqual({ server: SERVER, container: `${APP}-101`, timezone: "UTC" });
    expect(page!.emptyMessage).toBeNull();
    expect(page!.showTimeStamps).toBe(false);
  });

  it("says why there are no logs: no functional server, no executor, a failed listing, no containers", async () => {
    expect((await withCtx({ ps: "" }, (ctx) => showRuntimeLogs(ctx, "database", POSTGRES, { pullRequestId: "0", service: "" }), false))!.emptyMessage).toBe(RUNTIME_LOGS_MESSAGES.noFunctionalServers);
    expect((await withCtx(null, (ctx) => showRuntimeLogs(ctx, "database", POSTGRES, { pullRequestId: "0", service: "" })))!.emptyMessage).toBe(RUNTIME_LOGS_MESSAGES.couldNotLoad(RUNTIME_LOGS_MESSAGES.unavailable));
    expect((await withCtx({ ps: new Error("permission denied") }, (ctx) => showRuntimeLogs(ctx, "service", SERVICE, { pullRequestId: "0", service: "" })))!.emptyMessage).toBe("Could not load containers: permission denied");
    expect((await withCtx({ ps: "" }, (ctx) => showRuntimeLogs(ctx, "service", SERVICE, { pullRequestId: "0", service: "" })))!.emptyMessage).toBe(RUNTIME_LOGS_MESSAGES.noContainers);
    expect(await withCtx({ ps: "" }, (ctx) => showRuntimeLogs(ctx, "application", "nosuchapplication", { pullRequestId: "0", service: "" }))).toBeNull();
  });

  it("shows the output as it is, and redacts what is copied with the resource's secrets", async () => {
    const logs = "2026-11-20T10:00:01Z token=s3cr3t-value\n2026-11-20T10:00:02Z FOO is bar";
    const body = { server: SERVER, container: `${APP}-101`, lines: 50, showTimeStamps: false };
    const shown = await withCtx({ logs }, (ctx) => readRuntimeLogs(ctx, "application", APP, { ...body, mode: "show" }));
    expect(shown!.logs).toBe(logs);
    const copied = await withCtx({ logs }, async (ctx, seen) => {
      const r = await readRuntimeLogs(ctx, "application", APP, { ...body, mode: "copy" });
      expect(seen).toEqual([[`(timeout -k 5s 30s docker logs -n 50 ${APP}-101) 2>&1 | head -c 5242881`], ]);
      return r;
    });
    expect(copied!.logs).not.toContain("s3cr3t-value");
    expect(copied!.logs).toContain("<REDACTED>");
    const pg = await withCtx({ logs: "2026-11-20T10:00:01Z connecting with pgSecretPass1" }, (ctx) => readRuntimeLogs(ctx, "database", POSTGRES, { server: SERVER, container: POSTGRES, mode: "all", showTimeStamps: true }));
    expect(pg!.logs).toBe("2026-11-20T10:00:01Z connecting with <REDACTED>");
  });

  it("GET answers the resource's frame with the page; a reader may not read the logs", async () => {
    for (const [kind, uuid, frameKey] of [["application", APP, "application"], ["database", POSTGRES, "database"], ["service", SERVICE, "service"]] as const) {
      const body = await fixture.inCase(async (db) => {
        const runner: RuntimeLogsRunner = (_e, _o, fn) => withOrg(db, ORG, (tx) => fn({ tx, orgId: ORG, env: { DEPLOY_ENCRYPTION_KEY: TEST_KEK }, remote: remote({ ps: "" }, []) }));
        const res = await handleRuntimeLogs(env(false), "req", actor, ORG, kind, [uuid, "logs"], new Request("https://x/logs?pull_request_id=0"), runner);
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: Record<string, unknown> }).data;
      });
      expect((body[frameKey] as { uuid: string }).uuid).toBe(uuid);
      expect(body.canReadLogs).toBe(false);
      expect((body.resource as { kind: string }).kind).toBe(kind);
    }
  });

  it("stores the timestamps switch of an application and of a service part, not of a database", async () => {
    await withCtx(null, async (ctx) => {
      await saveShowTimeStamps(ctx, "application", APP, { showTimeStamps: true });
      await saveShowTimeStamps(ctx, "service", SERVICE, { showTimeStamps: true, container: `db-${SERVICE}` });
      expect(await saveShowTimeStamps(ctx, "database", POSTGRES, { showTimeStamps: true })).toEqual({ showTimeStamps: true });
      expect((await showRuntimeLogs(ctx, "application", APP, { pullRequestId: "0", service: "" }))!.showTimeStamps).toBe(true);
      const rows = await ctx.tx.execute<{ t: string; v: boolean }>(
        "SELECT 'app' AS t, is_include_timestamps AS v FROM deploy.service_applications WHERE service_id = 1 UNION ALL SELECT 'db', is_include_timestamps FROM deploy.service_databases WHERE service_id = 1 UNION ALL SELECT 'pg', is_include_timestamps FROM deploy.standalone_postgresqls WHERE uuid = $1",
        [POSTGRES],
      );
      expect(rows.rows).toEqual([{ t: "app", v: false }, { t: "db", v: true }, { t: "pg", v: false }]);
    });
  });
});

describe("the handler", () => {
  const runner: RuntimeLogsRunner = async (_e, _o, fn) =>
    fn({
      tx: { execute: async () => ({ rows: [], rowCount: 0 }) },
      orgId: "o",
      env: {},
      remote: null,
    } as unknown as RuntimeLogsContext);
  const call = (e: Env, method: string, body?: unknown) =>
    handleRuntimeLogs(e, "req", actor, "o", "application", ["abc", "logs"], new Request("https://x/logs", { method, ...(body ? { body: JSON.stringify(body) } : {}) }), runner);

  it("serves …/{uuid}/logs only", () => {
    expect(isRuntimeLogsRoute(["abc", "logs"])).toBe(true);
    expect(isRuntimeLogsRoute(["abc", "logs", "x"])).toBe(false);
    expect(isRuntimeLogsRoute(["a b", "logs"])).toBe(false);
  });
  it("reading the logs needs the update ability; without it, 404", async () => {
    expect((await call(env(false), "POST", { mode: "show" })).status).toBe(404);
    expect((await call(env(false), "PATCH", { showTimeStamps: true })).status).toBe(404);
  });
  it("without the SSH executor, reading answers 501", async () => {
    const res = await call(env(true, false), "POST", { mode: "show" });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe(RUNTIME_LOGS_MESSAGES.unavailable);
  });
  it("other methods are refused", async () => {
    expect((await call(env(true), "DELETE")).status).toBe(405);
  });
});
