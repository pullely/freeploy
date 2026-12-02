// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledJobManager.php (processScheduledBackupsAndTasks'
// tasks, scheduledTaskQuery, dueScheduledTasks, processScheduledTask, getTaskCriticalSkipReason,
// getTaskRuntimeSkipReason, isDueCandidateBeforeExpensiveChecks, serverTimezone), app/Models/Service.php
// (getStatusAttribute) and app/Console/Commands/Init.php (the stuck executions) (Apache-2.0), modified.
//
// DP-191: the scheduled tasks, on deploy-core-worker's cron tick (the status check's, the backups' and the Docker
// cleanups'). Each tick first fails the executions whose run is gone (running longer than the task's timeout and the
// overlap lock's margin), then reads the enabled tasks as the platform operator — only their uuid, org, frequency,
// their resource's status and its server's timezone and state — and finds for each the last occurrence of its
// frequency in that timezone at or before the tick. When that occurrence is no older than the catch-up window, one
// ScheduledTaskJob is started: an instance of the deployment Workflow whose id names the task and the occurrence, so
// the ticks that see the same occurrence start it once. As in Coolify, a task whose server or resource is gone is
// deleted; one on a server that is not functional, or whose application or service is not running, is skipped.
import { asPlatformAdmin, deleteOrphanScheduledTask, failStuckScheduledTaskExecutions, listScheduledTasksToRun, type ScheduledTaskToRunRow } from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { serviceStatus } from "../services/configuration.js";
import { OVERLAP_LOCK_MARGIN_SECONDS, SCHEDULED_TASK_JOB_MESSAGES, scheduledTaskInstanceId, type ScheduledTaskJobParams } from "./scheduled-task-job.js";

const DISPATCH_CONCURRENCY = 10;

export interface TaskDispatchDeps {
  /** The enabled tasks, read as the platform operator. */
  tasks(): Promise<ScheduledTaskToRunRow[]>;
  /** getTaskCriticalSkipReason()'s $task->delete(). */
  deleteTask(id: string): Promise<void>;
  create(options: { id: string; params: ScheduledTaskJobParams }): Promise<unknown>;
}

export interface TaskDispatchSummary {
  due: number;
  dispatched: number;
  /** Not started: an instance with the occurrence's id exists (an earlier tick started it), or create failed. */
  failed: number;
  /** server_not_functional, application_not_running, service_not_running. */
  skipped: number;
  /** server_deleted, resource_deleted: the task was deleted. */
  deleted: number;
}

async function pooled<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]!);
  }));
}

/** getTaskRuntimeSkipReason(): the application's or the service's status must contain "running". */
export function taskRuntimeSkipReason(task: Pick<ScheduledTaskToRunRow, "owner_kind" | "application_status" | "service_parts">): string | null {
  if (task.owner_kind === "application" && !String(task.application_status ?? "").includes("running")) return "application_not_running";
  if (task.owner_kind === "service" && !serviceStatus((task.service_parts ?? []).map((p) => ({ status: String(p.status ?? ""), exclude_from_status: Boolean(p.exclude_from_status), is_removed_from_compose: Boolean(p.is_removed_from_compose) }))).includes("running")) return "service_not_running";
  return null;
}

/** ScheduledJobManager's tasks: one ScheduledTaskJob per task and occurrence. */
export async function dispatchScheduledTasks(deps: TaskDispatchDeps, at: Date): Promise<TaskDispatchSummary> {
  const summary: TaskDispatchSummary = { due: 0, dispatched: 0, failed: 0, skipped: 0, deleted: 0 };
  const due: Array<{ task: ScheduledTaskToRunRow; occurrence: Date }> = [];
  for (const task of await deps.tasks()) {
    // dueScheduledTasks(): a task without a server or a resource goes straight to its critical skip.
    if (task.server_id === null || task.owner_kind === null) {
      try {
        await deps.deleteTask(task.id);
        summary.deleted++;
      } catch {
        // Log::error('Error processing task')
      }
      continue;
    }
    const occurrence = dueCronOccurrence(task.frequency, at, task.server_timezone, CATCH_UP_WINDOW_MINUTES);
    if (!occurrence) continue;
    summary.due++;
    if (!task.server_functional || taskRuntimeSkipReason(task) !== null) {
      summary.skipped++;
      continue;
    }
    due.push({ task, occurrence });
  }
  await pooled(due, DISPATCH_CONCURRENCY, async ({ task, occurrence }) => {
    try {
      await deps.create({ id: scheduledTaskInstanceId(task.uuid, occurrence, "scheduled"), params: { orgId: task.org_id, scheduledTask: task.uuid, trigger: "scheduled" } });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  });
  return summary;
}

/** Freeploy's: the SSH executor, the deployment Workflow and the database are bound (stage, prod). */
export const canRunScheduledTasks = (env: Pick<Env, "SSH_SESSION" | "DEPLOYMENT_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** The scheduled() handler's tasks: nothing without the executor and the Workflow. */
export async function runScheduledTaskCron(env: Env, at: Date): Promise<TaskDispatchSummary | null> {
  if (!canRunScheduledTasks(env) || !env.PLATFORM_DB) return null;
  const workflow = env.DEPLOYMENT_WORKFLOW!;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    await asPlatformAdmin(db, (tx) => failStuckScheduledTaskExecutions(tx, OVERLAP_LOCK_MARGIN_SECONDS, SCHEDULED_TASK_JOB_MESSAGES.interrupted));
    return await dispatchScheduledTasks(
      {
        tasks: () => asPlatformAdmin(db, (tx) => listScheduledTasksToRun(tx)),
        deleteTask: (id) => asPlatformAdmin(db, (tx) => deleteOrphanScheduledTask(tx, id)),
        create: (options) => workflow.create(options),
      },
      at,
    );
  } finally {
    await db.dispose();
  }
}
