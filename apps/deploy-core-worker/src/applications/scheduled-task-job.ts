// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledTaskJob.php, app/Models/ScheduledTask.php
// (containerCommand, splitCommandArguments, recordFailure, recordSuccess, url), app/Models/EnvironmentVariable.php
// (logRedactionSecretsFor) and bootstrap/helpers/docker.php (getCurrentApplicationContainerStatus,
// selectServingContainer) (Apache-2.0), modified.
//
// DP-191: Coolify's ScheduledTaskJob — a scheduled task's command run in its application's or service's container —
// as an instance of the deployment Workflow (DEPLOYMENT_WORKFLOW, `scheduledTask` in its parameters). The cron
// (scheduled-task-schedule.ts) starts one for each enabled task that is due; "Execute now" in the console and the
// API's POST …/scheduled-tasks/{task}/execute start one at once. A run, step by step:
//
//   prepare   the task (nothing when it is gone), the execution's uuid and the task's timeout
//   run       handle(): the execution row; the containers (an application's running ones over SSH — the serving one
//             unless the task names a running container or the application is a Docker Compose one — or a service's
//             running parts by name); `docker exec` with Coolify's command, bounded to 5 MB of output, with the task's
//             timeout; the output, redacted with the resource's secrets, in the execution; TaskSuccess and, after a
//             failure streak, ScheduledJobRecovered — or, when it fails, failed(): the streak (recordFailure(), which
//             may disable the task) and TaskFailed (once a day while it keeps failing, always when it disabled it)
//   failed    only when `run` itself died (its step timed out): failed() with the execution still open
//
// Each step reads what it needs again; the server's key and the resource's variables are decrypted inside the step
// and never in what it answers. Commands are Coolify's, byte for byte (goldens: fixtures/scheduled-tasks).
import {
  claimNotificationThrottle,
  failUnfinishedScheduledTaskExecution,
  findEnvironmentVariableResource,
  findScheduledTaskForRun,
  insertScheduledTaskExecution,
  recordScheduledTaskFailure,
  releaseNotificationThrottle,
  resetScheduledTaskFailures,
  scheduledTaskServiceParts,
  updateScheduledTaskExecution,
  withOrg,
  type ScheduledTaskForRunRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { escapeshellarg } from "../deployments/php.js";
import { loadServerConnection } from "../deployments/sql.js";
import { REDACTED } from "../deployments/logs.js";
import { redactSensitiveText } from "../helpers/remote-process.js";
import { isNonRootUser } from "../helpers/sudo.js";
import { newPublicId } from "../helpers/names.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { resourceLogSecrets } from "../servers/container-logs.js";
import type { LogRedactionSecrets } from "../deployments/runtime-env.js";
import { buildNotification, type NotificationInput } from "../notifications/payloads.js";
import type { TaskData } from "../notifications/payloads-backups.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";
import { currentApplicationContainers } from "./stop.js";

// ── constants ───────────────────────────────────────────────────────────────

/** ScheduledTaskJob::MAX_OUTPUT_SIZE_BYTES */
export const MAX_OUTPUT_SIZE_BYTES = 5 * 1024 * 1024;
/** ScheduledTaskJob::WORKER_TIMEOUT_MARGIN_SECONDS: the run's step may last the task's timeout and this. */
export const WORKER_TIMEOUT_MARGIN_SECONDS = 120;
/** middleware(): the overlap lock expires after the task's timeout and this. */
export const OVERLAP_LOCK_MARGIN_SECONDS = 300;
/** ScheduledTask's timeout column default. */
const DEFAULT_TIMEOUT = 300;
/** NotificationThrottle::FAILURE_REMINDER_INTERVAL_MINUTES */
const FAILURE_REMINDER_INTERVAL_MINUTES = 24 * 60;
const TASK_MORPH_CLASS = "App\\Models\\ScheduledTask";
const TASK_FAILED = "App\\Notifications\\ScheduledTask\\TaskFailed";

export const SCHEDULED_TASK_JOB_MESSAGES = {
  noResource: "ScheduledTaskJob failed: No resource found.",
  skipped: "Skipped: the resource has no running container.",
  ambiguous: "ScheduledTaskJob failed: More than one container exists but no container name was provided.",
  noContainer: "ScheduledTaskJob failed: No valid container was found. Is the container name correct?",
  /** Freeploy's: the resource's destination has no server (Coolify fails on the null server). */
  noServer: "ScheduledTaskJob failed: The resource's server was not found.",
  permanentlyFailed: (message: string) => `Job permanently failed after 1 attempts: ${message}`,
  /** Init's message for an execution left running, for a run whose Workflow is gone. */
  interrupted: "Marked as failed - job was interrupted",
  /** Show::executeNow() */
  executed: "Scheduled task executed.",
  /** ScheduledTasksController::executeTask() */
  queued: "Scheduled task execution queued.",
} as const;

// ── commands (byte for byte Coolify's) ──────────────────────────────────────

/** PHP's ctype_space() of one character. */
const isSpace = (c: string): boolean => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\v" || c === "\f";

/** ScheduledTask::splitCommandArguments(): words like a POSIX shell splits them, nothing expanded. */
export function splitCommandArguments(command: string): string[] {
  const args: string[] = [];
  let word: string | null = null;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === "\\" && (next === '"' || next === "\\" || next === "$" || next === "`")) {
        word += next;
        i++;
      } else word += char;
      continue;
    }
    if (char === "\\" && next === "\n") {
      i++;
      continue;
    }
    if (isSpace(char)) {
      if (word !== null) {
        args.push(word);
        word = null;
      }
      continue;
    }
    word ??= "";
    if (char === "'" || char === '"') quote = char;
    else if (char === "\\" && next !== undefined) {
      word += next;
      i++;
    } else word += char;
  }
  if (quote !== null) throw new Error("The command has a quote that is not closed.");
  if (word !== null) args.push(word);
  return args;
}

/** ScheduledTask::containerCommand(): what follows `docker exec <container>`, quoted for the host's shell. */
export function containerCommand(command: string, useShell: boolean | null | undefined): string {
  if (useShell ?? true) return `sh -c ${escapeshellarg(command)}`;
  const args = splitCommandArguments(command);
  if (args.length === 0) throw new Error("The command is empty.");
  return args.map(escapeshellarg).join(" ");
}

/** ScheduledTaskJob::boundedTaskCommand(): at most 5 MB of the output; its exit status kept; a failure's output on stderr. */
export function boundedTaskCommand(command: string): string {
  const max = MAX_OUTPUT_SIZE_BYTES;
  const readLimit = max + 1;
  return `output_file=$(mktemp); trap 'rm -f "$output_file"' EXIT; set +e; set -o pipefail; ${command} 2>&1 | { head -c ${readLimit} > "$output_file"; cat > /dev/null; }; exit_code=\${PIPESTATUS[0]}; if [ "$(wc -c < "$output_file")" -gt ${max} ]; then truncate -s ${max} "$output_file"; printf '\n\n[... Output truncated at 5MB limit ...]' >> "$output_file"; fi; if [ "$exit_code" -eq 0 ]; then cat "$output_file"; else cat "$output_file" >&2; fi; exit $exit_code`;
}

/** handle()'s `docker exec` of the task in one container (`sudo docker` for an SSH user that is not root). */
export function taskExecCommand(containerName: string, nonRoot: boolean, command: string, useShell: boolean | null | undefined): string {
  return `${nonRoot ? "sudo docker" : "docker"} exec ${escapeshellarg(containerName)} ${containerCommand(command, useShell)}`;
}

/** A container as `docker ps --format '{{json .}}'` answers it. */
export type TaskContainer = Record<string, unknown>;

/** PHP's strtotime() of docker's CreatedAt ("2026-11-20 08:00:00 +0000 UTC"); 0 when it does not parse. */
function createdAtSeconds(value: unknown): number {
  const text = String(value ?? "").replace(/ [A-Z]{2,5}$/, "");
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?: ([+-]\d{2})(\d{2}))?$/.exec(text);
  const ms = m ? Date.parse(`${m[1]}T${m[2]}${m[3] ? `${m[3]}:${m[4]}` : "Z"}`) : Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/**
 * selectServingContainer(): the container the proxy routes to — running, ready (healthy or without a healthcheck)
 * over starting or unhealthy, and the newest among equals.
 */
export function selectServingContainer(containers: readonly TaskContainer[]): TaskContainer | null {
  const running = containers.filter((c) => c.State === "running");
  const ready = running.filter((c) => !["(health: starting)", "(unhealthy)"].some((s) => String(c.Status ?? "").includes(s)));
  const pool = ready.length === 0 ? running : ready;
  // sortByDesc() keeps the original order among equals (a stable sort).
  return [...pool].sort((a, b) => createdAtSeconds(b.CreatedAt) - createdAtSeconds(a.CreatedAt))[0] ?? null;
}

/** str_replace('/', '', $container['Names']) */
const nameOf = (c: TaskContainer): string => String(c.Names ?? "").split("/").join("");
/** PHP's empty() of the task's container. */
const emptyContainer = (v: string | null): boolean => v === null || v === "" || v === "0";
/** Laravel's filled(). */
const filled = (v: string | null): v is string => v !== null && v.trim() !== "";

// ── the job ─────────────────────────────────────────────────────────────────

/** The parameters of a scheduled task's run (an instance of the deployment Workflow). */
export interface ScheduledTaskJobParams {
  /** The org's uuid. */
  orgId: string;
  /** The task's uuid. */
  scheduledTask: string;
  /** "scheduled" (the cron), or "manual" (Execute now, the API's execute). */
  trigger: "scheduled" | "manual";
}

/** Whether a Workflow instance's parameters are a scheduled task's run. */
export const isScheduledTaskJob = (params: object): params is ScheduledTaskJobParams => "scheduledTask" in params && typeof (params as { scheduledTask?: unknown }).scheduledTask === "string";

/** The Workflow instance's id: per occurrence for the cron (so the ticks that see one start it once), per moment for a manual run. */
export function scheduledTaskInstanceId(taskUuid: string, at: Date, trigger: ScheduledTaskJobParams["trigger"]): string {
  return trigger === "scheduled" ? `scheduled-task-${taskUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}` : `scheduled-task-${taskUuid}-now-${at.getTime().toString(36)}`;
}

type WorkflowEnv = { DEPLOYMENT_WORKFLOW?: { create(options: { id: string; params: ScheduledTaskJobParams }): Promise<unknown> } };

/** ScheduledTaskJob::dispatch($task) now: an instance of the deployment Workflow. */
export async function dispatchScheduledTaskJob(env: WorkflowEnv, params: ScheduledTaskJobParams, at: Date = new Date()): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: scheduledTaskInstanceId(params.scheduledTask, at, params.trigger), params });
}

export interface ScheduledTaskSteps {
  /** One step; `timeoutSeconds` bounds it (the run's step: the task's timeout and the margin). */
  do(name: string, fn: () => Promise<string>, timeoutSeconds?: number): Promise<string>;
}

export interface ScheduledTaskJobDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  ctx: PayloadContext;
  /** Team::notify() for the org (notifyOrg). */
  notify(orgId: string, notification: Notification): Promise<void>;
  /** getEnabledChannels($event) of the org. */
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  now?: () => Date;
}

/** What prepare answers: nothing secret. */
interface Prepared {
  run: boolean;
  executionUuid?: string;
  timeout?: number;
}

export type ScheduledTaskRunStatus = "success" | "failed" | "skipped";

/** What a run answers. */
export interface ScheduledTaskJobResult {
  ran: boolean;
  status: ScheduledTaskRunStatus | null;
}

async function inOrg<T>(deps: ScheduledTaskJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

const now = (deps: ScheduledTaskJobDeps) => deps.now?.() ?? new Date();
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const timeoutOf = (t: Pick<ScheduledTaskForRunRow, "timeout">): number => Number(t.timeout ?? DEFAULT_TIMEOUT) || DEFAULT_TIMEOUT;

/** EnvironmentVariable::logRedactionSecretsFor($resource): an application's HTTPS Git credential, then the variables. */
async function redactionSecrets(tx: SqlExecutor, deps: ScheduledTaskJobDeps, orgId: string, t: ScheduledTaskForRunRow): Promise<LogRedactionSecrets> {
  const locked: string[] = [];
  if (t.owner_kind === "application" && t.git_https_password) {
    const password = await columnCipher(tx, orgId, deps.secret, "applications.git_https_password").decrypt(t.git_https_password);
    if (password && password.trim() !== "") {
      // gitHttpsCredentialBasicToken()
      locked.push(password, btoa(String.fromCharCode(...new TextEncoder().encode(`${t.git_https_username ?? ""}:${password}`))));
    }
  }
  const kind = t.owner_kind!;
  const resource = await findEnvironmentVariableResource(tx, kind, t.resource_uuid!);
  return resource ? resourceLogSecrets(tx, orgId, deps.secret, kind, resource, false, locked) : { known: [], locked };
}

/** The notification data of the task ($task with its resource's environment and project). */
function taskData(t: ScheduledTaskForRunRow, streak?: { consecutive_failures: number; failing_since: string | null; disabled_reason: string | null }): TaskData {
  const owner = t.resource_uuid ? { uuid: t.resource_uuid, environment: t.environment_uuid ? { uuid: t.environment_uuid, project: t.project_uuid ? { uuid: t.project_uuid } : null } : null } : null;
  return {
    uuid: t.uuid,
    name: t.name,
    consecutive_failures: streak?.consecutive_failures ?? t.consecutive_failures,
    failing_since: streak ? streak.failing_since : t.failing_since,
    disabled_reason: streak ? streak.disabled_reason : t.disabled_reason,
    application: t.owner_kind === "application" ? owner : null,
    service: t.owner_kind === "service" ? owner : null,
  };
}

/** ScheduledTask::url() */
function taskUrl(ctx: PayloadContext, t: ScheduledTaskForRunRow): string | null {
  if (!t.owner_kind || !t.resource_uuid) return null;
  return `${ctx.baseUrl}/project/${t.project_uuid ?? ""}/environment/${t.environment_uuid ?? ""}/${t.owner_kind}/${t.resource_uuid}/tasks/${t.uuid}`;
}

/**
 * Team::notify(): nothing without a channel for the event; a throttled notification claims its row first and gives it
 * back when sending fails. A failure to notify never changes the run.
 */
async function teamNotify(deps: ScheduledTaskJobDeps, orgId: string, event: string, input: NotificationInput, throttleTaskId?: string): Promise<boolean> {
  try {
    if ((await deps.enabledChannels(orgId, event)).length === 0) return false;
    const subject = throttleTaskId ? { type: TASK_MORPH_CLASS, id: throttleTaskId } : null;
    if (subject && !(await inOrg(deps, orgId, (tx) => claimNotificationThrottle(tx, orgId, subject, TASK_FAILED, FAILURE_REMINDER_INTERVAL_MINUTES)))) return false;
    try {
      await deps.notify(orgId, buildNotification(deps.ctx, input));
      return true;
    } catch (e) {
      if (subject) await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, TASK_FAILED));
      throw e;
    }
  } catch {
    return false;
  }
}

/** failed(): the streak, then TaskFailed — throttled, unless this failure disabled the task. */
async function taskFailed(deps: ScheduledTaskJobDeps, orgId: string, t: ScheduledTaskForRunRow, safeError: string): Promise<void> {
  let streak: Awaited<ReturnType<typeof recordScheduledTaskFailure>> = null;
  try {
    streak = await inOrg(deps, orgId, (tx) => recordScheduledTaskFailure(tx, t.id));
  } catch {
    // Log::warning('Could not record the scheduled task failure'): not disabled.
  }
  const disabled = streak?.disabled === true;
  await teamNotify(deps, orgId, "scheduled_task_failure", { class: "TaskFailed", input: { task: taskData(t, streak ?? undefined), output: safeError, disabled } }, disabled ? undefined : t.id);
}

/** recordSuccess(), then ScheduledJobRecovered when a TaskFailed had been sent. */
async function taskRecovered(deps: ScheduledTaskJobDeps, orgId: string, t: ScheduledTaskForRunRow): Promise<void> {
  const released = await inOrg(deps, orgId, async (tx) => {
    if (t.consecutive_failures > 0 || t.failing_since !== null) await resetScheduledTaskFailures(tx, t.id);
    return releaseNotificationThrottle(tx, { type: TASK_MORPH_CLASS, id: t.id }, TASK_FAILED);
  });
  if (!released) return;
  await teamNotify(deps, orgId, "scheduled_task_failure", {
    class: "ScheduledJobRecovered",
    input: { failureEvent: "scheduled_task_failure", title: `Scheduled task (${t.name}) works again.`, webhookEvent: "task_recovered", url: taskUrl(deps.ctx, t), webhookData: { task_name: t.name, task_uuid: t.uuid } },
  });
}

/** prepare: the task; the run's execution uuid and its timeout. */
async function prepare(deps: ScheduledTaskJobDeps, params: ScheduledTaskJobParams): Promise<Prepared> {
  const t = await inOrg(deps, params.orgId, (tx) => findScheduledTaskForRun(tx, params.scheduledTask));
  return t ? { run: true, executionUuid: newPublicId(), timeout: timeoutOf(t) } : { run: false };
}

/** The server a run reaches: its connection (the key decrypted, never answered). */
interface Reach {
  serverUuid: string;
  conn: ExecutorConn;
}

/** handle(), with failed() for a run that threw. */
export async function handleScheduledTask(deps: ScheduledTaskJobDeps, params: ScheduledTaskJobParams, executionUuid: string): Promise<ScheduledTaskRunStatus | null> {
  const { orgId } = params;
  const t = await inOrg(deps, orgId, (tx) => findScheduledTaskForRun(tx, params.scheduledTask));
  if (!t) return null;
  const startedAt = now(deps).getTime();
  let created = false;
  let output: string | null = null;
  let secrets: LogRedactionSecrets | null = null;
  const redact = async (text: string): Promise<string> => {
    try {
      secrets ??= t.owner_kind ? await inOrg(deps, orgId, (tx) => redactionSecrets(tx, deps, orgId, t)) : { known: [], locked: [] };
    } catch {
      return REDACTED;
    }
    return redactSensitiveText(text, secrets.known, secrets.locked);
  };
  let failure: string | null = null;
  try {
    try {
      // initializeExecutionContext()
      if (!t.owner_kind || !t.resource_id || !t.resource_uuid) throw new Error(SCHEDULED_TASK_JOB_MESSAGES.noResource);
      await inOrg(deps, orgId, (tx) => insertScheduledTaskExecution(tx, { orgId, uuid: executionUuid, taskId: t.id }));
      created = true;
      const reach: Reach | null = t.server_id === null ? null : await inOrg(deps, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, t.server_id!));
      const containers: string[] = [];
      if (t.owner_kind === "application") {
        if (!reach) throw new Error(SCHEDULED_TASK_JOB_MESSAGES.noServer);
        // getCurrentApplicationContainerStatus() of a Swarm server: none. `docker ps -a` also lists stopped containers.
        const fetcher = deps.executorFetch(reach.serverUuid);
        const remote = async (commands: string[], throwError?: boolean) => (await instantRemoteProcess(fetcher, reach.conn, commands, { throwError: throwError !== false })).output;
        let running = t.server_is_swarm ? [] : (await currentApplicationContainers(remote, t.resource_uuid, false, 0)).filter((c) => (c as TaskContainer).State === "running") as TaskContainer[];
        const namesExactly = filled(t.container) && running.some((c) => nameOf(c) === t.container);
        // Any build pack but Docker Compose serves from one container, even while a rolling update keeps two running.
        if (t.build_pack !== "dockercompose" && !namesExactly) running = [selectServingContainer(running)].filter((c): c is TaskContainer => c !== null);
        for (const c of running) containers.push(nameOf(c));
      } else {
        const parts = await inOrg(deps, orgId, (tx) => scheduledTaskServiceParts(tx, t.resource_id!));
        for (const p of [...parts.applications, ...parts.databases]) if (String(p.status ?? "").includes("running")) containers.push(`${p.name}-${t.resource_uuid}`);
      }
      // A stopped resource is not a task failure: no notification, and it does not count toward auto-disable.
      if (containers.length === 0) {
        await inOrg(deps, orgId, (tx) => updateScheduledTaskExecution(tx, executionUuid, { status: "skipped", message: SCHEDULED_TASK_JOB_MESSAGES.skipped }));
        return "skipped";
      }
      if (containers.length > 1 && emptyContainer(t.container)) throw new Error(SCHEDULED_TASK_JOB_MESSAGES.ambiguous);
      for (const name of containers) {
        if (containers.length === 1 || name === t.container || name.startsWith(`${t.container ?? ""}-${t.resource_uuid}`)) {
          if (!reach) throw new Error(SCHEDULED_TASK_JOB_MESSAGES.noServer);
          const exec = taskExecCommand(name, isNonRootUser(reach.conn.user), t.command, t.use_shell);
          const r = await instantRemoteProcess(deps.executorFetch(reach.serverUuid), reach.conn, [boundedTaskCommand(exec)], { throwError: true, noSudo: true, timeout: timeoutOf(t) });
          output = await redact(r.output ?? "");
          await inOrg(deps, orgId, (tx) => updateScheduledTaskExecution(tx, executionUuid, { status: "success", message: output }));
          await teamNotify(deps, orgId, "scheduled_task_success", { class: "TaskSuccess", input: { task: taskData(t), output } });
          await taskRecovered(deps, orgId, t);
          return "success";
        }
      }
      throw new Error(SCHEDULED_TASK_JOB_MESSAGES.noContainer);
    } catch (e) {
      failure = await redact(message(e));
      if (created) await inOrg(deps, orgId, (tx) => updateScheduledTaskExecution(tx, executionUuid, { status: "failed", message: output ?? failure }));
    } finally {
      if (created) {
        const duration = Math.round((now(deps).getTime() - startedAt) / 10) / 100;
        await inOrg(deps, orgId, (tx) => updateScheduledTaskExecution(tx, executionUuid, { durationSeconds: duration }));
      }
    }
  } catch {
    // Writing the execution failed: failed() below still records the failure.
    failure ??= REDACTED;
  }
  // failed(): the queue calls it for the job that threw (maxExceptions = 1); the execution is finished already.
  await taskFailed(deps, orgId, t, failure ?? "Unknown error");
  return "failed";
}

/** failed() after the run's step died: the execution that is still open, the streak, TaskFailed. */
async function failRun(deps: ScheduledTaskJobDeps, params: ScheduledTaskJobParams, executionUuid: string, error: string): Promise<void> {
  const { orgId } = params;
  const t = await inOrg(deps, orgId, (tx) => findScheduledTaskForRun(tx, params.scheduledTask));
  if (!t) return;
  let safe: string;
  try {
    const secrets = t.owner_kind ? await inOrg(deps, orgId, (tx) => redactionSecrets(tx, deps, orgId, t)) : { known: [], locked: [] };
    safe = redactSensitiveText(error, secrets.known, secrets.locked);
  } catch {
    safe = REDACTED;
  }
  await inOrg(deps, orgId, (tx) => failUnfinishedScheduledTaskExecution(tx, executionUuid, SCHEDULED_TASK_JOB_MESSAGES.permanentlyFailed(safe), null));
  await taskFailed(deps, orgId, t, safe);
}

/** Runs one scheduled task, each part a step of the Workflow. */
export async function runScheduledTaskJob(steps: ScheduledTaskSteps, deps: ScheduledTaskJobDeps, params: ScheduledTaskJobParams): Promise<ScheduledTaskJobResult> {
  const prepared = JSON.parse(await steps.do("prepare", async () => JSON.stringify(await prepare(deps, params)))) as Prepared;
  if (!prepared.run || !prepared.executionUuid) return { ran: false, status: null };
  const executionUuid = prepared.executionUuid;
  try {
    const status = JSON.parse(await steps.do("run", async () => JSON.stringify(await handleScheduledTask(deps, params, executionUuid)), (prepared.timeout ?? DEFAULT_TIMEOUT) + WORKER_TIMEOUT_MARGIN_SECONDS)) as ScheduledTaskRunStatus | null;
    return { ran: status !== null, status };
  } catch (e) {
    await steps.do("failed", async () => JSON.stringify(await failRun(deps, params, executionUuid, message(e))));
    return { ran: true, status: "failed" };
  }
}
