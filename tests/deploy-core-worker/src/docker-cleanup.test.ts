// DP-146: Coolify's DockerCleanupJob and CleanupDocker (servers/docker-cleanup.ts) replayed against Coolify's own runs
// of them (fixtures/docker-cleanup/goldens.json, emitted by emit.php from Coolify's PHP). Each case's world — the
// server's settings, its applications with their images to keep, a deployment — is made in the API fixture's database
// (PGlite, migrations at head), and the cleanup runs over a fake SSH executor that answers what the case scripts: every
// SSH process, the execution, the notifications and their throttles must be Coolify's. Then the cron's dispatch (one
// cleanup per server and occurrence, not on a server that is not functional), the interrupted executions, Cleanup now
// and the cleanup after a stop.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applicationImagesToDelete, dockerCleanupInstanceId, dockerCleanupOnce, DOCKER_CLEANUP_MESSAGES, dispatchDockerCleanup, escapeEre, runDockerCleanupJob, type DockerCleanupDeps, type DockerCleanupParams } from "@deploy-core-worker/servers/docker-cleanup";
import { dispatchScheduledCleanups } from "@deploy-core-worker/servers/docker-cleanup-cron";
import { runDockerCleanup, type ServerSettingsContext } from "@deploy-core-worker/servers/settings";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { asPlatformAdmin, failInterruptedDockerCleanups, listServersToClean, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/docker-cleanup/goldens.json"), "utf8")) as { runs: Record<string, GoldenRun> };
const CASES = JSON.parse(readFileSync(resolve(here, "../fixtures/docker-cleanup/cases.json"), "utf8")) as { defaults: Case; runs: Array<Partial<Case> & { id: string }> };
const ORG = ORG_UUID[1]!;
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
  sequence?: Array<Omit<Rule, "match" | "sequence">>;
}
interface Case {
  id: string;
  server?: { user?: string };
  serverSettings: Record<string, unknown>;
  applications: Array<{ uuid: string; docker_registry_image_name?: string; docker_images_to_keep?: number }>;
  deployment: { deployment_uuid: string; status: string } | null;
  run: { kind: "job" | "after-stop"; manual?: boolean; deleteUnusedVolumes?: boolean; deleteUnusedNetworks?: boolean };
  responses: Rule[];
}
interface Process {
  script: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface GoldenRun {
  thrown: string | null;
  processes: Process[];
  log: Array<{ command: string; output: string }> | null;
  executions: Array<{ status: string; message: string | null; cleanup_log: unknown; finished: boolean }>;
  notifications: string[];
  throttles: string[];
}

const merged = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k]) ? merged(base[k] as Record<string, unknown>, v as Record<string, unknown>) : v;
  return out;
};
const caseOf = (id: string): Case => merged(CASES.defaults as unknown as Record<string, unknown>, CASES.runs.find((r) => r.id === id)! as Record<string, unknown>) as unknown as Case;

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = [], org = ORG) => withOrg(db, org, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The case's world on the fixture's server 1: its settings and name, the case's applications in place of the fixture's, a deployment. */
async function world(db: TransactionalSqlExecutor, c: Case): Promise<void> {
  // DP-162: the nonroot.* cases reach the server as `deploy`.
  await rows(db, `UPDATE deploy.servers SET name = 'srv', "user" = $1 WHERE id = 1`, [c.server?.user ?? "root"]);
  const settings = { is_reachable: true, is_usable: true, force_disabled: false, ...c.serverSettings };
  for (const [column, value] of Object.entries(settings)) await rows(db, `UPDATE deploy.server_settings SET ${column} = $1 WHERE server_id = 1`, [value]);
  await rows(db, "DELETE FROM deploy.additional_destinations");
  await rows(db, "UPDATE deploy.applications SET deleted_at = now() WHERE destination_id = 1");
  const fixtureApps = (await rows(db, "SELECT id FROM deploy.applications WHERE destination_id = 1 ORDER BY id")).map((r) => r.id);
  for (const [i, a] of c.applications.entries()) {
    const id = fixtureApps[i]!;
    await rows(db, "UPDATE deploy.applications SET deleted_at = NULL, uuid = $2, docker_registry_image_name = $3 WHERE id = $1", [id, a.uuid, a.docker_registry_image_name ?? null]);
    if (a.docker_images_to_keep !== undefined) await rows(db, "UPDATE deploy.application_settings SET docker_images_to_keep = $2 WHERE application_id = $1", [id, a.docker_images_to_keep]);
  }
  await rows(db, "DELETE FROM deploy.application_deployment_queues");
  // The API fixture's executions (DP-85, both orgs: their explicit ids are ahead of the sequence) are not this case's.
  await asPlatformAdmin(db, (tx) => tx.execute("DELETE FROM deploy.docker_cleanup_executions"));
  if (c.deployment) {
    await rows(db, `INSERT INTO deploy.application_deployment_queues (application_id, deployment_uuid, status, server_id, org_id, created_at, updated_at) VALUES ($1, $2, $3, 1, $4, now(), now())`, [
      String(fixtureApps[0]),
      c.deployment.deployment_uuid,
      c.deployment.status,
      ORG,
    ]);
  }
}

function fakeServer(responses: Rule[]) {
  const processes: Process[] = [];
  const matched = new Map<number, number>();
  const fetch: ExecutorFetch = async (_path, init) => {
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    let answer = { output: "", errorOutput: "", exitCode: 0 };
    for (const [i, rule] of responses.entries()) {
      if (!script.includes(rule.match)) continue;
      const n = (matched.get(i) ?? 0) + 1;
      matched.set(i, n);
      const given = rule.sequence ? (rule.sequence[n - 1] ?? rule.sequence[rule.sequence.length - 1]!) : rule;
      answer = { output: given.output ?? "", errorOutput: given.errorOutput ?? "", exitCode: given.exitCode ?? 0 };
      break;
    }
    const p: Process = { script };
    if (answer.output) p.output = answer.output;
    if (answer.errorOutput) p.errorOutput = answer.errorOutput;
    if (answer.exitCode) p.exitCode = answer.exitCode;
    processes.push(p);
    const events: unknown[] = [];
    if (answer.output) for (const line of answer.output.replace(/\n$/, "").split("\n")) events.push({ t: "out", line });
    if (answer.errorOutput) for (const line of answer.errorOutput.replace(/\n$/, "").split("\n")) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exitCode });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { fetch, processes };
}

function depsOf(db: TransactionalSqlExecutor, fetch: ExecutorFetch) {
  const sent: Notification[] = [];
  const deps: DockerCleanupDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    ctx: freeployContext(env),
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => ["discord"] as never,
  };
  return { deps, sent };
}

const paramsOf = (c: Case): DockerCleanupParams => ({
  kind: "cleanup",
  orgId: ORG,
  serverId: "1",
  trigger: c.run.kind === "after-stop" ? "after-stop" : c.run.manual ? "manual" : "scheduled",
  deleteUnusedVolumes: c.run.deleteUnusedVolumes ?? false,
  deleteUnusedNetworks: c.run.deleteUnusedNetworks ?? false,
});

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("DockerCleanupJob and CleanupDocker, replayed against Coolify's", () => {
  it.each(Object.keys(GOLDENS.runs))("%s", async (id) => {
    const c = caseOf(id);
    const golden = GOLDENS.runs[id]!;
    await fixture.inCase(async (db) => {
      await world(db, c);
      const server = fakeServer(c.responses);
      const { deps, sent } = depsOf(db, server.fetch);
      const result = await dockerCleanupOnce(deps, paramsOf(c));
      expect(server.processes).toEqual(golden.processes);
      const executions = await rows(db, "SELECT status, message, cleanup_log, finished_at FROM deploy.docker_cleanup_executions WHERE server_id = 1 ORDER BY id");
      expect(executions.map((x) => ({ status: x.status, message: x.message, cleanup_log: typeof x.cleanup_log === "string" ? JSON.parse(x.cleanup_log) : (x.cleanup_log ?? null), finished: x.finished_at !== null }))).toEqual(golden.executions);
      expect(sent.map((n) => n.kind)).toEqual(golden.notifications);
      const throttles = await rows(db, "SELECT notification FROM deploy.notification_throttles WHERE notifiable_type = 'App\\Models\\Server' ORDER BY id");
      expect(throttles.map((t) => String(t.notification).split("\\").pop())).toEqual(golden.throttles);
      if (c.run.kind === "after-stop") expect(result.status === "skipped" ? null : result.status).toBe(golden.log === null ? null : "success");
    });
  });
});

describe("the cleanup's own rules", () => {
  it("escapes grep -E's special characters as preg_replace does", () => {
    expect(escapeEre("ghcr.io/a+b(c)|d[e]^$*?{}\\")).toBe("ghcr\\.io/a\\+b\\(c\\)\\|d\\[e\\]\\^\\$\\*\\?\\{\\}\\\\");
  });

  it("keeps the images a container uses and the newest ones, per repository; an application with a deployment keeps all", () => {
    const app = { id: "1", uuid: "u1", docker_registry_image_name: null, docker_images_to_keep: 1 };
    const images = ["u1#a#2026-01-01", "u1#b#2026-01-02", "u1#c#2026-01-03", "u1#c-build#2026-01-03", "u1#a-build#2026-01-01"].join("\n");
    expect(applicationImagesToDelete([app], "x#u1:a\n", images, [], false)).toEqual(["u1:b"]);
    expect(applicationImagesToDelete([app], "", images, ["1"], false)).toEqual([]);
    expect(applicationImagesToDelete([app], "", images, [], true)).toEqual(["u1:c", "u1:b", "u1:a", "u1:c-build", "u1:a-build"]);
  });

  it("a failing cleanup fails its execution and tells the team once a day; the next success sends ScheduledJobRecovered", async () => {
    await fixture.inCase(async (db) => {
      await world(db, caseOf("job.forced"));
      const failing: ExecutorFetch = async () => {
        throw new Error("the executor is gone");
      };
      const { deps, sent } = depsOf(db, failing);
      const params = paramsOf(caseOf("job.forced"));
      expect((await dockerCleanupOnce(deps, params)).status).toBe("failed");
      expect((await dockerCleanupOnce(deps, params)).status).toBe("failed");
      expect(sent.map((n) => n.kind)).toEqual(["DockerCleanupFailed"]);
      const last = (await rows(db, "SELECT status, message FROM deploy.docker_cleanup_executions ORDER BY id DESC LIMIT 1"))[0]!;
      expect(last).toEqual({ status: "failed", message: "the executor is gone" });
      const ok = depsOf(db, fakeServer([{ match: "df /", output: "40\n" }]).fetch);
      await dockerCleanupOnce(ok.deps, params);
      expect(ok.sent.map((n) => n.kind)).toEqual(["DockerCleanupSuccess", "ScheduledJobRecovered"]);
    });
  });

  it("a stop's cleanup waits a minute, writes no execution, and is skipped after a recent cleanup", async () => {
    await fixture.inCase(async (db) => {
      await world(db, caseOf("after-stop.above-threshold"));
      const server = fakeServer(caseOf("after-stop.above-threshold").responses);
      const { deps } = depsOf(db, server.fetch);
      const names: string[] = [];
      await runDockerCleanupJob({ do: async (n, fn) => (names.push(n), fn()), sleep: async (n, s) => void names.push(`sleep ${n} ${s}`) }, deps, paramsOf(caseOf("after-stop.above-threshold")));
      expect(names).toEqual(["sleep queued delay 60", "docker cleanup"]);
      expect(await rows(db, "SELECT 1 FROM deploy.docker_cleanup_executions")).toEqual([]);
      await rows(db, "INSERT INTO deploy.docker_cleanup_executions (uuid, status, server_id, org_id, created_at, updated_at, finished_at) VALUES ('x1', 'success', 1, $1, now(), now(), now())", [ORG]);
      const again = fakeServer([]);
      expect((await dockerCleanupOnce(depsOf(db, again.fetch).deps, paramsOf(caseOf("after-stop.above-threshold")))).status).toBe("skipped");
      expect(again.processes).toEqual([]);
    });
  });

  it("Cleanup now: queued with the server's switches where the Workflow is bound, 501 elsewhere; a stop's cleanups of an hour are one", async () => {
    const settings = { delete_unused_volumes: true, delete_unused_networks: false };
    const ctx = { store: { findServer: async () => ({ id: 1, uuid: "s1" }), settings: async () => settings } } as unknown as ServerSettingsContext;
    expect(await runDockerCleanup(ctx, "s1", true)).toEqual({ message: DOCKER_CLEANUP_MESSAGES.started, queue: { serverId: "1", serverUuid: "s1", deleteUnusedVolumes: true, deleteUnusedNetworks: false } });
    await expect(runDockerCleanup(ctx, "s1", false)).rejects.toThrow("Running Docker cleanup needs the SSH executor");
    const created: string[] = [];
    const workflow = {
      create: async (o: { id: string }) => {
        if (created.includes(o.id)) throw new Error("exists");
        created.push(o.id);
      },
    };
    const stop: DockerCleanupParams = { kind: "cleanup", orgId: ORG, serverId: "1", trigger: "after-stop", deleteUnusedVolumes: false, deleteUnusedNetworks: false };
    expect(await dispatchDockerCleanup(workflow, "id1", stop, new Date("2026-11-20T10:05:00Z"))).toBe(true);
    expect(await dispatchDockerCleanup(workflow, "id1", stop, new Date("2026-11-20T10:55:00Z"))).toBe(false);
    expect(await dispatchDockerCleanup(undefined, "id1", stop)).toBe(false);
  });
});

describe("the schedule", () => {
  it("one cleanup per server and occurrence; a server that is not functional is skipped", async () => {
    const created = new Set<string>();
    const create = async (o: { id: string }) => {
      if (created.has(o.id)) throw new Error("exists");
      created.add(o.id);
    };
    const servers = async () => [
      { id: "1", uuid: "s1", org_id: ORG, docker_cleanup_frequency: "0 * * * *", server_timezone: "UTC", delete_unused_volumes: true, delete_unused_networks: false, server_functional: true },
      { id: "2", uuid: "s2", org_id: ORG, docker_cleanup_frequency: "0 * * * *", server_timezone: "UTC", delete_unused_volumes: false, delete_unused_networks: false, server_functional: false },
      { id: "3", uuid: "s3", org_id: ORG, docker_cleanup_frequency: null, server_timezone: null, delete_unused_volumes: false, delete_unused_networks: false, server_functional: true },
      { id: "4", uuid: "s4", org_id: ORG, docker_cleanup_frequency: "30 3 * * *", server_timezone: "UTC", delete_unused_volumes: false, delete_unused_networks: false, server_functional: true },
    ];
    const a = await dispatchScheduledCleanups({ servers, create }, new Date("2026-11-20T10:00:00Z"));
    const b = await dispatchScheduledCleanups({ servers, create }, new Date("2026-11-20T10:02:00Z"));
    expect(a).toEqual({ dispatched: 2, skipped: 1, failed: 0 });
    expect(b).toEqual({ dispatched: 0, skipped: 1, failed: 2 });
    expect([...created].sort()).toEqual([dockerCleanupInstanceId("s1", "scheduled", new Date("2026-11-20T10:00:00Z")), dockerCleanupInstanceId("s3", "scheduled", new Date("2026-11-20T10:00:00Z"))].sort());
  });

  it("the cron's servers and the interrupted executions, as the platform operator", async () => {
    await fixture.inCase(async (db) => {
      await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, docker_cleanup_frequency = '0 0 * * *', server_timezone = 'Europe/Berlin' WHERE server_id = 1");
      const list = await asPlatformAdmin(db, (tx) => listServersToClean(tx));
      expect(list.find((s) => s.uuid === "s1parityserveruuid000001")).toMatchObject({ org_id: ORG, docker_cleanup_frequency: "0 0 * * *", server_timezone: "Europe/Berlin", server_functional: true });
      await asPlatformAdmin(db, (tx) => tx.execute("DELETE FROM deploy.docker_cleanup_executions"));
      await rows(db, "INSERT INTO deploy.docker_cleanup_executions (uuid, status, server_id, org_id, created_at, updated_at) VALUES ('old', 'running', 1, $1, now() - interval '1 hour', now()), ('new', 'running', 1, $1, now(), now())", [ORG]);
      const failed = await asPlatformAdmin(db, (tx) => failInterruptedDockerCleanups(tx, 660, DOCKER_CLEANUP_MESSAGES.interrupted));
      expect(failed).toEqual([{ org_id: ORG, server_id: "1", server_uuid: "s1parityserveruuid000001", server_name: "parity-server" }]);
      expect(await rows(db, "SELECT uuid, status, message FROM deploy.docker_cleanup_executions ORDER BY uuid")).toEqual([
        { uuid: "new", status: "running", message: null },
        { uuid: "old", status: "failed", message: DOCKER_CLEANUP_MESSAGES.interrupted },
      ]);
    });
  });
});
