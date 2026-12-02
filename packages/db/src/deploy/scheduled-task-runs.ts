// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScheduledJobManager.php (scheduledTaskQuery, dueScheduledTasks,
// getTaskCriticalSkipReason, getTaskRuntimeSkipReason), app/Jobs/ScheduledTaskJob.php (the execution it writes,
// failed()), app/Models/ScheduledTask.php (recordFailure, recordSuccess, server(), AUTO_DISABLE_AFTER_*) and
// app/Console/Commands/Init.php (the stuck executions) (Apache-2.0), modified.
//
// DP-191: what a run of a scheduled task reads and writes — the task with its resource and server, the execution
// (scheduled_task_executions), the task's failure streak — and what the cron reads to find the tasks that are due.
// listScheduledTasksToRun(), deleteOrphanScheduledTask() and failStuckScheduledTaskExecutions() are read as the
// platform operator (asPlatformAdmin); every other function takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";

const NOW = "date_trunc('second', timezone('UTC', now()))";
const STANDALONE = "App\\\\Models\\\\StandaloneDocker";
const SWARM = "App\\\\Models\\\\SwarmDocker";
const PLACEHOLDER_IP = "1.2.3.4";

/** ScheduledTask::AUTO_DISABLE_AFTER_FAILURES and AUTO_DISABLE_AFTER_HOURS. */
export const AUTO_DISABLE_AFTER_FAILURES = 10;
export const AUTO_DISABLE_AFTER_HOURS = 24;

type Id = string | number;

/** A service part's status, as Service::containerStatus() reads it. */
export interface ScheduledTaskPartStatus {
  status: string;
  exclude_from_status: boolean;
  is_removed_from_compose: boolean;
}

/** A task the cron may run: what the due check and the skips need, nothing secret. */
export interface ScheduledTaskToRunRow extends SqlRow {
  id: string;
  uuid: string;
  org_id: string;
  frequency: string;
  /** The task's resource; null when it is gone (getTaskCriticalSkipReason(): resource_deleted). */
  owner_kind: "application" | "service" | null;
  /** The application's status column. */
  application_status: string | null;
  /** The service's parts, for Service::status. */
  service_parts: ScheduledTaskPartStatus[] | null;
  /** The resource's server; null when it is gone (server_deleted). */
  server_id: string | null;
  server_timezone: string | null;
  /** Server::isFunctional() */
  server_functional: boolean;
}

/** The resource's destination server: a StandaloneDocker's or a SwarmDocker's. */
const destinationServer = (alias: string) =>
  `(SELECT COALESCE(sd.server_id, sw.server_id) FROM (SELECT 1) one
      LEFT JOIN deploy.standalone_dockers sd ON ${alias}.destination_type = E'${STANDALONE}' AND sd.id = ${alias}.destination_id
      LEFT JOIN deploy.swarm_dockers sw ON ${alias}.destination_type = E'${SWARM}' AND sw.id = ${alias}.destination_id)`;

/**
 * ScheduledJobManager::scheduledTaskQuery(): the enabled tasks, oldest first, each with its live (not deleted)
 * application or service and that resource's server, as $task->server() finds it. Read as the platform operator.
 */
export async function listScheduledTasksToRun(tx: SqlExecutor): Promise<ScheduledTaskToRunRow[]> {
  const r = await tx.execute<ScheduledTaskToRunRow>(
    `SELECT t.id::text AS id, t.uuid, t.org_id::text AS org_id, t.frequency,
            CASE WHEN a.id IS NOT NULL THEN 'application' WHEN sv.id IS NOT NULL THEN 'service' END AS owner_kind,
            a.status AS application_status,
            CASE WHEN sv.id IS NULL THEN NULL ELSE (
              SELECT COALESCE(json_agg(json_build_object('status', p.status, 'exclude_from_status', p.exclude_from_status, 'is_removed_from_compose', p.is_removed_from_compose)), '[]'::json)
                FROM (SELECT status, exclude_from_status, is_removed_from_compose FROM deploy.service_applications WHERE service_id = sv.id AND deleted_at IS NULL
                      UNION ALL SELECT status, exclude_from_status, is_removed_from_compose FROM deploy.service_databases WHERE service_id = sv.id AND deleted_at IS NULL) p
            ) END AS service_parts,
            s.id::text AS server_id, ss.server_timezone,
            COALESCE(ss.is_reachable AND ss.is_usable AND NOT ss.force_disabled AND s.ip <> '' AND s.ip <> '${PLACEHOLDER_IP}', false) AS server_functional
       FROM deploy.scheduled_tasks t
       LEFT JOIN deploy.applications a ON a.id = t.application_id AND a.deleted_at IS NULL
       LEFT JOIN deploy.services sv ON sv.id = t.service_id AND sv.deleted_at IS NULL AND a.id IS NULL
       LEFT JOIN deploy.servers s ON s.deleted_at IS NULL AND s.id = CASE WHEN a.id IS NOT NULL THEN ${destinationServer("a")} WHEN sv.id IS NOT NULL THEN ${destinationServer("sv")} END
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE t.enabled
      ORDER BY t.id`,
  );
  return r.rows;
}

/** getTaskCriticalSkipReason(): $task->delete() of a task whose server or resource is gone (platform operator). */
export async function deleteOrphanScheduledTask(tx: SqlExecutor, id: Id): Promise<void> {
  await tx.execute("DELETE FROM deploy.scheduled_tasks WHERE id = $1", [id]);
}

/** A task as a run reads it, with its resource (nothing decrypted). */
export interface ScheduledTaskForRunRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  command: string;
  container: string | null;
  timeout: number;
  use_shell: boolean;
  enabled: boolean;
  consecutive_failures: number;
  /** toDateTimeString(): "Y-m-d H:i:s" (UTC). */
  failing_since: string | null;
  disabled_reason: string | null;
  owner_kind: "application" | "service" | null;
  resource_id: string | null;
  resource_uuid: string | null;
  /** The application's build pack (null for a service). */
  build_pack: string | null;
  /** The application's HTTPS Git credential, encrypted. */
  git_https_username: string | null;
  git_https_password: string | null;
  environment_uuid: string | null;
  project_uuid: string | null;
  server_id: string | null;
  /** Server::isSwarm() */
  server_is_swarm: boolean;
}

/** $task with application/service.destination.server.settings and their environment and project. */
export async function findScheduledTaskForRun(tx: SqlExecutor, uuid: string): Promise<ScheduledTaskForRunRow | null> {
  const r = await tx.execute<ScheduledTaskForRunRow>(
    `SELECT t.id::text AS id, t.uuid, t.name, t.command, t.container, t.timeout, t.use_shell, t.enabled, t.consecutive_failures,
            to_char(t.failing_since, 'YYYY-MM-DD HH24:MI:SS') AS failing_since, t.disabled_reason,
            CASE WHEN a.id IS NOT NULL THEN 'application' WHEN sv.id IS NOT NULL THEN 'service' END AS owner_kind,
            COALESCE(a.id, sv.id)::text AS resource_id, COALESCE(a.uuid, sv.uuid) AS resource_uuid, a.build_pack,
            a.git_https_username, a.git_https_password,
            e.uuid AS environment_uuid, p.uuid AS project_uuid,
            s.id::text AS server_id, COALESCE(ss.is_swarm_manager OR ss.is_swarm_worker, false) AS server_is_swarm
       FROM deploy.scheduled_tasks t
       LEFT JOIN deploy.applications a ON a.id = t.application_id AND a.deleted_at IS NULL
       LEFT JOIN deploy.services sv ON sv.id = t.service_id AND sv.deleted_at IS NULL AND a.id IS NULL
       LEFT JOIN deploy.environments e ON e.id = COALESCE(a.environment_id, sv.environment_id)
       LEFT JOIN deploy.projects p ON p.id = e.project_id
       LEFT JOIN deploy.servers s ON s.deleted_at IS NULL AND s.id = CASE WHEN a.id IS NOT NULL THEN ${destinationServer("a")} WHEN sv.id IS NOT NULL THEN ${destinationServer("sv")} END
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE t.uuid = $1`,
    [uuid],
  );
  return r.rows[0] ?? null;
}

/** A service's application or database, as the job lists them. */
export interface ScheduledTaskServicePartRow extends SqlRow {
  name: string;
  status: string;
}

/** $service->applications()->get() then $service->databases()->get(), each in id order. */
export async function scheduledTaskServiceParts(tx: SqlExecutor, serviceId: Id): Promise<{ applications: ScheduledTaskServicePartRow[]; databases: ScheduledTaskServicePartRow[] }> {
  const of = async (table: string) => (await tx.execute<ScheduledTaskServicePartRow>(`SELECT name, status FROM deploy.${table} WHERE service_id = $1 AND deleted_at IS NULL ORDER BY id`, [serviceId])).rows;
  return { applications: await of("service_applications"), databases: await of("service_databases") };
}

/** ScheduledTaskExecution::forceCreate(): running, started now, the first attempt. */
export async function insertScheduledTaskExecution(tx: SqlExecutor, e: { orgId: string; uuid: string; taskId: Id }): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.scheduled_task_executions (uuid, scheduled_task_id, started_at, retry_count, status, org_id, created_at, updated_at)
     VALUES ($1, $2, ${NOW}, 0, 'running', $3, ${NOW}, ${NOW})`,
    [e.uuid, e.taskId, e.orgId],
  );
}

/** $this->task_log->update([...]) and, in finally, finished_at and duration. */
export async function updateScheduledTaskExecution(tx: SqlExecutor, uuid: string, changes: { status?: string; message?: string | null; durationSeconds?: number }): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [uuid];
  if (changes.status !== undefined) sets.push(`status = $${params.push(changes.status)}`);
  if (changes.message !== undefined) sets.push(`message = $${params.push(changes.message)}`);
  if (changes.durationSeconds !== undefined) sets.push(`finished_at = ${NOW}`, `duration = $${params.push(changes.durationSeconds)}`);
  if (!sets.length) return;
  await tx.execute(`UPDATE deploy.scheduled_task_executions SET ${[...sets, `updated_at = ${NOW}`].join(", ")} WHERE uuid = $1`, params);
}

/** failed(): the run's execution, when it is not finished (the worker died in handle()). True when one was failed. */
export async function failUnfinishedScheduledTaskExecution(tx: SqlExecutor, uuid: string, message: string, errorDetails: string | null): Promise<boolean> {
  const r = await tx.execute(
    `UPDATE deploy.scheduled_task_executions SET status = 'failed', message = $2, error_details = $3, finished_at = ${NOW}, updated_at = ${NOW} WHERE uuid = $1 AND finished_at IS NULL RETURNING id`,
    [uuid, message, errorDetails],
  );
  return r.rows.length > 0;
}

/** A task's failure streak after recordFailure(). */
export interface ScheduledTaskStreakRow extends SqlRow {
  enabled: boolean;
  consecutive_failures: number;
  failing_since: string | null;
  disabled_reason: string | null;
  /** True when this failure disabled the task. */
  disabled: boolean;
}

/**
 * ScheduledTask::recordFailure(): one more failure; the task is disabled when it is enabled, failed at least
 * AUTO_DISABLE_AFTER_FAILURES times in a row and its first failure is at least AUTO_DISABLE_AFTER_HOURS old.
 */
export async function recordScheduledTaskFailure(tx: SqlExecutor, id: Id): Promise<ScheduledTaskStreakRow | null> {
  const since = `COALESCE(t.failing_since, ${NOW})`;
  const disable = `(t.enabled AND t.consecutive_failures + 1 >= ${AUTO_DISABLE_AFTER_FAILURES} AND ${since} <= ${NOW} - interval '${AUTO_DISABLE_AFTER_HOURS} hours')`;
  const r = await tx.execute<ScheduledTaskStreakRow>(
    `WITH before AS (SELECT id, ${disable} AS disable FROM deploy.scheduled_tasks t WHERE t.id = $1 FOR UPDATE)
     UPDATE deploy.scheduled_tasks t SET
            consecutive_failures = t.consecutive_failures + 1,
            failing_since = ${since},
            enabled = CASE WHEN before.disable THEN false ELSE t.enabled END,
            disabled_reason = CASE WHEN before.disable THEN 'Disabled automatically after ' || (t.consecutive_failures + 1) || ' failed runs in a row since ' || to_char(${since}, 'YYYY-MM-DD HH24:MI:SS') || ' UTC.' ELSE t.disabled_reason END,
            updated_at = ${NOW}
       FROM before WHERE t.id = before.id
     RETURNING t.enabled, t.consecutive_failures, to_char(t.failing_since, 'YYYY-MM-DD HH24:MI:SS') AS failing_since, t.disabled_reason, before.disable AS disabled`,
    [id],
  );
  return r.rows[0] ?? null;
}

/** ScheduledTask::recordSuccess()'s reset: the streak ends (the throttle is released by the caller). */
export async function resetScheduledTaskFailures(tx: SqlExecutor, id: Id): Promise<void> {
  await tx.execute(`UPDATE deploy.scheduled_tasks SET consecutive_failures = 0, failing_since = NULL, updated_at = ${NOW} WHERE id = $1 AND (consecutive_failures > 0 OR failing_since IS NOT NULL)`, [id]);
}

/**
 * Init's cleanup of stuck executions, for a run whose Workflow is gone: an execution still running after its task's
 * timeout and the overlap lock's margin (`timeout + marginSeconds`) is failed. Read as the platform operator.
 */
export async function failStuckScheduledTaskExecutions(tx: SqlExecutor, marginSeconds: number, message: string): Promise<number> {
  const r = await tx.execute(
    `UPDATE deploy.scheduled_task_executions x SET status = 'failed', message = $2, finished_at = ${NOW}, updated_at = ${NOW}
       FROM deploy.scheduled_tasks t
      WHERE t.id = x.scheduled_task_id AND x.status = 'running' AND x.finished_at IS NULL
        AND COALESCE(x.started_at, x.created_at) < ${NOW} - make_interval(secs => (COALESCE(t.timeout, 300) + $1)::int)
      RETURNING x.id`,
    [marginSeconds, message],
  );
  return r.rows.length;
}
