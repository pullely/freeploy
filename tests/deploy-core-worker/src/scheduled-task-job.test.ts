// DP-191: Coolify's ScheduledTaskJob (applications/scheduled-task-job.ts) replayed against Coolify's own runs of it
// (fixtures/scheduled-tasks/goldens.json, emitted by emit.php from Coolify's PHP): ScheduledTask::containerCommand(),
// the bounded `docker exec`, selectServingContainer(), then every case's run. Each case's world — the server's SSH
// user, application 1 (or service 1 and its parts) with the API fixture's uuid and variables, the task with its failure
// streak, a TaskFailed throttle — is made in the API fixture's database (PGlite, migrations at head), and the job runs
// over a fake SSH executor that answers what the case scripts: every SSH process, the execution, the task's streak, the
// notifications and their throttles must be Coolify's. Coolify's clock stands still at goldens.now; the database's
// clock is the case's transaction's, so the case's times are moved by the difference and the answers moved back. Then
// the run's steps, the failed step, and the cron's dispatch (once per task and occurrence, the skips and the deletes).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  boundedTaskCommand,
  containerCommand,
  handleScheduledTask,
  runScheduledTaskJob,
  scheduledTaskInstanceId,
  selectServingContainer,
  SCHEDULED_TASK_JOB_MESSAGES,
  type ScheduledTaskJobDeps,
  type ScheduledTaskJobParams,
} from "@deploy-core-worker/applications/scheduled-task-job";
import { dispatchScheduledTasks, taskRuntimeSkipReason } from "@deploy-core-worker/applications/scheduled-task-schedule";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { asPlatformAdmin, failStuckScheduledTaskExecutions, insertScheduledTask, insertScheduledTaskExecution, listScheduledTasksToRun, withOrg, type ScheduledTaskToRunRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "../fixtures/scheduled-tasks");
const GOLDENS = JSON.parse(readFileSync(resolve(FIXTURES, "goldens.json"), "utf8")) as Goldens;
const CASES = JSON.parse(readFileSync(resolve(FIXTURES, "cases.json"), "utf8")) as { defaults: Case; runs: Array<Partial<Case> & { id: string }>; serving: Array<{ id: string; containers: Array<Record<string, unknown>> }> };
const ORG = ORG_UUID[1]!;
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;
const TASK_UUID = "task0000000000000000000001";

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface Case {
  id: string;
  server: { user: string };
  resource: { kind: "application" | "service"; status: string; build_pack: string; parts: Array<{ type: "application" | "database"; name: string; status: string }> };
  task: { name: string; command: string; container: string | null; timeout: number; use_shell: boolean; enabled: boolean; consecutive_failures: number; failing_since: string | null };
  throttle: { sent_at: string } | null;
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
  executions: Array<{ status: string; message: string | null; finished: boolean; retry_count: number; error_details: string | null }>;
  task: { enabled: boolean; consecutive_failures: number; failing_since: string | null; disabled_reason: string | null };
  notifications: Array<{ class: string; output?: string; disabled?: boolean; title?: string }>;
  throttles: string[];
}
interface Goldens {
  now: string;
  commands: Array<{ command: string; use_shell: boolean; containerCommand?: string; bounded?: { root: string; nonroot: string }; error?: string }>;
  serving: Record<string, string | null>;
  runs: Record<string, GoldenRun>;
}

const merged = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k]) ? merged(base[k] as Record<string, unknown>, v as Record<string, unknown>) : v;
  return out;
};
const caseOf = (id: string): Case => merged(CASES.defaults as unknown as Record<string, unknown>, CASES.runs.find((r) => r.id === id)! as Record<string, unknown>) as unknown as Case;

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = [], org = ORG) => withOrg(db, org, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** Coolify's frozen clock ("Y-m-d H:i:s", UTC) moved to the database's by `shift` milliseconds, and back. */
const PHP_NOW = Date.parse(GOLDENS.now);
const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const toDb = (phpTime: string, shift: number) => fmt(Date.parse(phpTime.replace(" ", "T") + "Z") + shift);
const fromDb = (dbTime: string, shift: number) => fmt(Date.parse(dbTime.replace(" ", "T") + "Z") - shift);

/** The case's world; answers the shift of the clocks and the task's id. */
async function world(db: TransactionalSqlExecutor, c: Case): Promise<{ shift: number; taskId: string }> {
  // The API fixture's executions (both orgs) have explicit ids, ahead of the sequence (first, while the case is the database's owner).
  await db.execute("SELECT setval(pg_get_serial_sequence('deploy.scheduled_task_executions', 'id'), (SELECT max(id) FROM deploy.scheduled_task_executions))");
  const now = String((await rows(db, "SELECT to_char(date_trunc('second', timezone('UTC', now())), 'YYYY-MM-DD HH24:MI:SS') AS t"))[0]!.t);
  const shift = Date.parse(now.replace(" ", "T") + "Z") - PHP_NOW;
  await rows(db, `UPDATE deploy.servers SET "user" = $1 WHERE id = 1`, [c.server.user]);
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  let owner: { kind: "application" | "service"; id: number };
  if (c.resource.kind === "application") {
    await rows(db, "UPDATE deploy.applications SET status = $2, build_pack = $3 WHERE id = $1", [1, c.resource.status, c.resource.build_pack]);
    owner = { kind: "application", id: 1 };
  } else {
    // Service 1's parts are the fixture's `web` application and `db` database: the case's statuses, the others gone.
    for (const table of ["service_applications", "service_databases"] as const) {
      const type = table === "service_applications" ? "application" : "database";
      for (const part of await rows(db, `SELECT id, name FROM deploy.${table} WHERE service_id = 1`)) {
        const wanted = c.resource.parts.find((p) => p.type === type && p.name === part.name);
        await rows(db, `UPDATE deploy.${table} SET status = $2, deleted_at = $3 WHERE id = $1`, [part.id, wanted?.status ?? "exited", wanted ? null : new Date()]);
      }
    }
    owner = { kind: "service", id: 1 };
  }
  const t = c.task;
  const task = await withOrg(db, ORG, (tx) => insertScheduledTask(tx, { orgId: ORG, owner, uuid: TASK_UUID, name: t.name, command: t.command, frequency: "* * * * *", container: t.container, timeout: t.timeout, useShell: t.use_shell, enabled: t.enabled }));
  await rows(db, "UPDATE deploy.scheduled_tasks SET consecutive_failures = $2, failing_since = $3 WHERE id = $1", [task.id, t.consecutive_failures, t.failing_since === null ? null : toDb(t.failing_since, shift)]);
  if (c.throttle) {
    await rows(db, "INSERT INTO deploy.notification_throttles (notifiable_type, notifiable_id, notification, sent_at, org_id) VALUES ($1, $2, $3, $4::timestamp AT TIME ZONE 'UTC', $5)", [
      "App\\Models\\ScheduledTask",
      task.id,
      "App\\Notifications\\ScheduledTask\\TaskFailed",
      toDb(c.throttle.sent_at, shift),
      ORG,
    ]);
  }
  return { shift, taskId: String(task.id) };
}

function fakeServer(responses: Rule[]) {
  const processes: Process[] = [];
  const timeouts: Array<number | undefined> = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    const body = JSON.parse(init.body) as { commands: string[]; timeout?: number };
    const script = body.commands.join("\n");
    timeouts.push(body.timeout);
    let answer = { output: "", errorOutput: "", exitCode: 0 };
    for (const rule of responses) {
      if (!script.includes(rule.match)) continue;
      answer = { output: rule.output ?? "", errorOutput: rule.errorOutput ?? "", exitCode: rule.exitCode ?? 0 };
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
  return { fetch, processes, timeouts };
}

function depsOf(db: TransactionalSqlExecutor, fetch: ExecutorFetch) {
  const sent: Notification[] = [];
  const deps: ScheduledTaskJobDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    ctx: freeployContext(env),
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => ["discord"] as never,
  };
  return { deps, sent };
}

const params: ScheduledTaskJobParams = { orgId: ORG, scheduledTask: TASK_UUID, trigger: "manual" };

/** What a notification was made of, as the golden records it. */
function notificationOf(n: Notification): Record<string, unknown> {
  const hook = n.toWebhook() as Record<string, unknown>;
  if (n.kind === "TaskSuccess") return { class: n.kind, output: hook.output };
  if (n.kind === "TaskFailed") return { class: n.kind, output: hook.output, disabled: hook.event === "task_disabled" };
  return { class: n.kind, title: hook.message };
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("ScheduledTask's commands, as Coolify makes them", () => {
  it.each(GOLDENS.commands.map((c) => [JSON.stringify(c.command), c.use_shell, c] as const))("%s (shell: %s)", (_name, _shell, c) => {
    if (c.error) {
      expect(() => containerCommand(c.command, c.use_shell)).toThrow(c.error.replace(/^InvalidArgumentException: /, ""));
      return;
    }
    const command = containerCommand(c.command, c.use_shell);
    expect(command).toBe(c.containerCommand);
    expect(boundedTaskCommand(`docker exec 'app-1' ${command}`)).toBe(c.bounded!.root);
    expect(boundedTaskCommand(`sudo docker exec 'app-1' ${command}`)).toBe(c.bounded!.nonroot);
  });

  it.each(CASES.serving.map((s) => [s.id, s] as const))("selectServingContainer: %s", (id, s) => {
    expect((selectServingContainer(s.containers)?.Names as string | undefined) ?? null).toBe(GOLDENS.serving[id]);
  });
});

describe("ScheduledTaskJob, replayed against Coolify's", () => {
  it.each(Object.keys(GOLDENS.runs))("%s", async (id) => {
    const c = caseOf(id);
    const golden = GOLDENS.runs[id]!;
    await fixture.inCase(async (db) => {
      const { shift, taskId } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps, sent } = depsOf(db, server.fetch);
      const status = await handleScheduledTask(deps, params, "exec000000000000000000001");
      expect(server.processes).toEqual(golden.processes);
      // instant_remote_process(…, timeout: $task->timeout) for the task's command; the default for docker ps.
      expect(server.timeouts).toEqual(golden.processes.map((p) => (p.script.startsWith("output_file=") ? c.task.timeout : undefined)));
      const executions = await rows(db, "SELECT status, message, finished_at, retry_count, error_details FROM deploy.scheduled_task_executions WHERE scheduled_task_id = $1 ORDER BY id", [taskId]);
      expect(executions.map((x) => ({ status: x.status, message: x.message, finished: x.finished_at !== null, retry_count: Number(x.retry_count), error_details: x.error_details }))).toEqual(golden.executions);
      expect(status).toBe(golden.executions[0]?.status ?? "failed");
      const task = (await rows(db, "SELECT enabled, consecutive_failures, to_char(failing_since, 'YYYY-MM-DD HH24:MI:SS') AS failing_since, disabled_reason FROM deploy.scheduled_tasks WHERE id = $1", [taskId]))[0]!;
      const since = task.failing_since === null ? null : fromDb(String(task.failing_since), shift);
      const reason = task.disabled_reason === null ? null : String(task.disabled_reason).replace(/since (\S+ \S+) UTC/, (_m, at: string) => `since ${fromDb(at, shift)} UTC`);
      expect({ enabled: task.enabled, consecutive_failures: Number(task.consecutive_failures), failing_since: since, disabled_reason: reason }).toEqual(golden.task);
      expect(sent.map(notificationOf)).toEqual(golden.notifications);
      const throttles = await rows(db, "SELECT notification, to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS sent_at FROM deploy.notification_throttles WHERE notifiable_type = 'App\\Models\\ScheduledTask' ORDER BY id");
      // sent_at is a TIMESTAMPTZ(0): now() is rounded to the second, the frozen clock is not.
      const at = (dbTime: string, i: number) => {
        const expected = golden.throttles[i]?.split("@")[1] ?? "";
        const got = fromDb(dbTime, shift);
        return Math.abs(Date.parse(got.replace(" ", "T") + "Z") - Date.parse(expected.replace(" ", "T") + "Z")) <= 1000 ? expected : got;
      };
      expect(throttles.map((t, i) => `${String(t.notification).split("\\").pop()}@${at(String(t.sent_at), i)}`)).toEqual(golden.throttles);
    });
  });
});

describe("the run's steps", () => {
  it("prepare and run; a task that is gone runs nothing", async () => {
    await fixture.inCase(async (db) => {
      const c = caseOf("app.success");
      await world(db, c);
      const { deps } = depsOf(db, fakeServer(c.responses).fetch);
      const names: Array<[string, number | undefined]> = [];
      const steps = { do: async (n: string, fn: () => Promise<string>, timeout?: number) => (names.push([n, timeout]), fn()) };
      expect(await runScheduledTaskJob(steps, deps, params)).toEqual({ ran: true, status: "success" });
      expect(names).toEqual([["prepare", undefined], ["run", 300 + 120]]);
      expect(await runScheduledTaskJob(steps, deps, { ...params, scheduledTask: "gone" })).toEqual({ ran: false, status: null });
    });
  });

  it("a run whose step died fails its open execution, counts the failure and sends TaskFailed", async () => {
    await fixture.inCase(async (db) => {
      const c = caseOf("app.success");
      const { taskId } = await world(db, c);
      const { deps, sent } = depsOf(db, fakeServer([]).fetch);
      let uuid = "";
      const steps = {
        do: async (n: string, fn: () => Promise<string>) => {
          if (n === "prepare") {
            const out = await fn();
            uuid = (JSON.parse(out) as { executionUuid: string }).executionUuid;
            return out;
          }
          if (n !== "run") return fn();
          // The run opened its execution, then its step died.
          await withOrg(db, ORG, (tx) => insertScheduledTaskExecution(tx, { orgId: ORG, uuid, taskId }));
          throw new Error("Step run timed out after token=s3cr3t-value");
        },
      };
      expect(await runScheduledTaskJob(steps, deps, params)).toEqual({ ran: true, status: "failed" });
      const x = (await rows(db, "SELECT status, message, finished_at FROM deploy.scheduled_task_executions WHERE uuid = $1", [uuid]))[0]!;
      expect([x.status, x.message, x.finished_at !== null]).toEqual(["failed", SCHEDULED_TASK_JOB_MESSAGES.permanentlyFailed("Step run timed out after token=<REDACTED>"), true]);
      expect(sent.map(notificationOf)).toEqual([{ class: "TaskFailed", output: "Step run timed out after token=<REDACTED>", disabled: false }]);
      expect((await rows(db, "SELECT consecutive_failures FROM deploy.scheduled_tasks WHERE id = $1", [taskId]))[0]).toEqual({ consecutive_failures: 1 });
    });
  });

  it("a channel that is off sends nothing; the streak still counts", async () => {
    await fixture.inCase(async (db) => {
      const c = caseOf("app.failing-redacted");
      const { taskId } = await world(db, c);
      const { deps, sent } = depsOf(db, fakeServer(c.responses).fetch);
      deps.enabledChannels = async () => [];
      expect(await handleScheduledTask(deps, params, "exec000000000000000000002")).toBe("failed");
      expect(sent).toEqual([]);
      expect(await rows(db, "SELECT 1 FROM deploy.notification_throttles WHERE notifiable_id = $1 AND notifiable_type = 'App\\Models\\ScheduledTask'", [taskId])).toEqual([]);
      expect((await rows(db, "SELECT consecutive_failures FROM deploy.scheduled_tasks WHERE id = $1", [taskId]))[0]).toEqual({ consecutive_failures: 1 });
    });
  });
});

describe("the schedule", () => {
  const row = (over: Partial<ScheduledTaskToRunRow>): ScheduledTaskToRunRow =>
    ({ id: "1", uuid: "t1", org_id: ORG, frequency: "* * * * *", owner_kind: "application", application_status: "running:healthy", service_parts: null, server_id: "1", server_timezone: "UTC", server_functional: true, ...over }) as ScheduledTaskToRunRow;

  it("one run per task and occurrence, in the server's timezone; the skips; a task whose server or resource is gone is deleted", async () => {
    const created = new Set<string>();
    const deleted: string[] = [];
    const create = async (o: { id: string; params: ScheduledTaskJobParams }) => {
      if (created.has(o.id)) throw new Error("exists");
      created.add(o.id);
    };
    const tasks = async () => [
      row({ id: "1", uuid: "every-minute" }),
      row({ id: "2", uuid: "berlin", frequency: "0 11 * * *", server_timezone: "Europe/Berlin" }),
      row({ id: "3", uuid: "not-yet", frequency: "0 3 * * *" }),
      row({ id: "4", uuid: "stopped", application_status: "exited:unhealthy" }),
      row({ id: "5", uuid: "down", server_functional: false }),
      row({ id: "6", uuid: "svc", owner_kind: "service", application_status: null, service_parts: [{ status: "running:healthy", exclude_from_status: false, is_removed_from_compose: false }] }),
      row({ id: "7", uuid: "svc-stopped", owner_kind: "service", application_status: null, service_parts: [{ status: "exited", exclude_from_status: false, is_removed_from_compose: false }] }),
      row({ id: "8", uuid: "no-server", server_id: null }),
      row({ id: "9", uuid: "no-resource", owner_kind: null }),
      row({ id: "10", uuid: "hourly", frequency: "@hourly" }),
    ];
    const deps = { tasks, create, deleteTask: async (id: string) => void deleted.push(id) };
    const at = new Date("2026-11-20T10:00:00Z");
    expect(await dispatchScheduledTasks(deps, at)).toEqual({ due: 7, dispatched: 4, failed: 0, skipped: 3, deleted: 2 });
    expect([...created].sort()).toEqual(["every-minute", "berlin", "svc", "hourly"].map((u) => scheduledTaskInstanceId(u, at, "scheduled")).sort());
    expect(deleted).toEqual(["8", "9"]);
    // The next tick sees a new minute for the every-minute tasks only; the others' occurrence was started already.
    const next = await dispatchScheduledTasks(deps, new Date("2026-11-20T10:02:00Z"));
    expect([next.dispatched, next.failed]).toEqual([2, 2]);
  });

  it("the runtime skips: an application or a service that does not run", () => {
    expect(taskRuntimeSkipReason(row({}))).toBeNull();
    expect(taskRuntimeSkipReason(row({ application_status: "exited" }))).toBe("application_not_running");
    expect(taskRuntimeSkipReason(row({ owner_kind: "service", service_parts: [] }))).toBe("service_not_running");
  });

  it("the cron's tasks and the stuck executions, as the platform operator", async () => {
    await fixture.inCase(async (db) => {
      await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, server_timezone = 'Europe/Berlin' WHERE server_id = 1");
      await rows(db, "UPDATE deploy.applications SET status = 'running:healthy' WHERE id = 1");
      const listed = await asPlatformAdmin(db, (tx) => listScheduledTasksToRun(tx));
      // The fixture's enabled tasks: the backup task of application 1, the service's vacuum, team 2's task (the disabled one is not listed).
      expect(listed.map((t) => [t.uuid, t.owner_kind, t.server_id, t.server_timezone, t.server_functional])).toEqual([
        ["n1paritybackuptask000001", "application", "1", "Europe/Berlin", true],
        ["n3parityservicetask00003", "service", "1", "Europe/Berlin", true],
        ["n4otherteamtask000000004", "application", "2", expect.anything(), expect.any(Boolean)],
      ]);
      expect(listed[0]!.application_status).toBe("running:healthy");
      expect(listed[1]!.service_parts?.length).toBe(2);
      const taskId = String(listed[0]!.id);
      await rows(db, "INSERT INTO deploy.scheduled_task_executions (uuid, scheduled_task_id, status, started_at, org_id, created_at, updated_at) VALUES ('old1', $1, 'running', timezone('UTC', now()) - interval '700 seconds', $2, now(), now()), ('new1', $1, 'running', timezone('UTC', now()) - interval '10 seconds', $2, now(), now())", [taskId, ORG]);
      expect(await asPlatformAdmin(db, (tx) => failStuckScheduledTaskExecutions(tx, 300, SCHEDULED_TASK_JOB_MESSAGES.interrupted))).toBe(1);
      expect(await rows(db, "SELECT uuid, status, message FROM deploy.scheduled_task_executions WHERE uuid IN ('old1', 'new1') ORDER BY uuid")).toEqual([
        { uuid: "new1", status: "running", message: null },
        { uuid: "old1", status: "failed", message: SCHEDULED_TASK_JOB_MESSAGES.interrupted },
      ]);
    });
  });
});

