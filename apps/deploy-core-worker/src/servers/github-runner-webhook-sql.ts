// Derived from coollabsio/coolify@91b7e3e:app/Models/GithubRunnerExecution.php (assignJob, createOrFirst, finish) and
// app/Http/Controllers/Webhook/Github.php (handleWorkflowJob's queries) (Apache-2.0), modified.
//
// DP-223: the rows the `workflow_job` demand reads and writes, in the delivery's org transaction (the App's rows only).
// assignJob() locks the runner's execution and the original job's, as DB::transaction() with lockForUpdate() does.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { newPublicId } from "../helpers/names.js";
import { matchesLabels } from "./github-runners.js";
import { PROVISION_MAX_ATTEMPTS } from "./github-runner-jobs.js";
import { CONFIG_COLUMNS, configRow, EXECUTION_COLUMNS, executionRow, finishExecution, RUNNER_NOW } from "./github-runners-sql.js";
import type { RunnerExecutionRow } from "./github-runners-page.js";
import type { WorkflowJobDetails, WorkflowJobStore } from "../sources/github-workflow-job.js";

const DETAIL_COLUMNS = ["workflow_job_id", "workflow_job_html_url", "workflow_name", "job_name", "repository_full_name"] as const;

async function one(tx: SqlExecutor, where: string, params: unknown[]): Promise<RunnerExecutionRow | null> {
  const r = await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE ${where}`, params);
  return r.rows[0] ? executionRow(r.rows[0]) : null;
}

/** $execution->update([...]) of the given columns. */
async function updateColumns(tx: SqlExecutor, id: string | number, changes: Record<string, unknown>): Promise<void> {
  const now: string[] = Object.keys(changes).filter((k) => k === "started_at" || k === "queued_at");
  const keys = Object.keys(changes).filter((k) => !now.includes(k));
  const sets = [...keys.map((k, i) => `${k} = $${i + 2}`), ...now.map((k) => `${k} = ${RUNNER_NOW}`)];
  if (sets.length === 0) return;
  await tx.execute(`UPDATE deploy.github_runner_executions SET ${sets.join(", ")}, updated_at = ${RUNNER_NOW} WHERE id = $1`, [id, ...keys.map((k) => changes[k])]);
}

async function insertExecution(tx: SqlExecutor, orgId: string, values: Record<string, unknown>): Promise<RunnerExecutionRow | null> {
  const keys = Object.keys(values).filter((k) => k !== "queued_at");
  const cols = ["uuid", "org_id", ...keys, "queued_at", "created_at", "updated_at"];
  const params = [newPublicId(), orgId, ...keys.map((k) => (k === "labels" ? JSON.stringify(values[k]) : values[k]))];
  const placeholders = [...params.map((_, i) => (i === 1 ? `$${i + 1}::uuid` : keys[i - 2] === "labels" ? `$${i + 1}::json` : `$${i + 1}`)), RUNNER_NOW, RUNNER_NOW, RUNNER_NOW];
  const r = await tx.execute<{ id: string | number }>(
    `INSERT INTO deploy.github_runner_executions (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (github_app_id, trigger_workflow_job_id) DO NOTHING RETURNING id`,
    params,
  );
  return r.rows[0] ? one(tx, "id = $1", [r.rows[0].id]) : null;
}

export function sqlWorkflowJobStore(tx: SqlExecutor, orgId: string): WorkflowJobStore {
  return {
    async enabledConfigs(githubAppId) {
      const r = await tx.execute<Record<string, unknown>>(`SELECT ${CONFIG_COLUMNS} FROM deploy.github_runner_configs WHERE github_app_id = $1 AND is_enabled ORDER BY id`, [githubAppId]);
      return r.rows.map(configRow);
    },
    async createOrFirst(githubAppId, triggerJobId, values) {
      const created = await insertExecution(tx, orgId, { ...values, github_app_id: githubAppId, trigger_workflow_job_id: triggerJobId, status: "queued", queued_at: true });
      if (created) return { execution: created, created: true };
      return { execution: (await one(tx, "github_app_id = $1 AND trigger_workflow_job_id = $2", [githubAppId, triggerJobId]))!, created: false };
    },
    byRunnerName: (githubAppId, runnerName) => one(tx, "github_app_id = $1 AND runner_name = $2 ORDER BY id LIMIT 1", [githubAppId, runnerName]),
    async assignJob(execution, jobId, details) {
      const locked = await one(tx, "id = $1 FOR UPDATE", [execution.id]);
      const refreshed = async () => (await one(tx, "id = $1", [execution.id])) ?? execution;
      if (!locked || (locked.status !== "provisioning" && locked.status !== "idle")) return { replacement: null, execution: await refreshed() };
      const running: Record<string, unknown> = { ...details, workflow_job_id: jobId, status: "running", started_at: true };
      const jobExecution = String(locked.trigger_workflow_job_id) === String(jobId) ? locked : await one(tx, "github_app_id = $1 AND trigger_workflow_job_id = $2 FOR UPDATE", [locked.github_app_id, jobId]);
      if (jobExecution && ["queued", "provisioning", "idle", "running"].includes(jobExecution.status)) {
        await updateColumns(tx, locked.id, running);
        return { replacement: null, execution: await refreshed() };
      }
      const replacement: Record<string, unknown> = {
        github_app_id: locked.github_app_id,
        trigger_workflow_job_id: locked.trigger_workflow_job_id,
        workflow_job_html_url: locked.workflow_job_html_url,
        workflow_name: locked.workflow_name,
        job_name: locked.job_name,
        repository_full_name: locked.repository_full_name,
        labels: locked.labels,
        is_pull_request: locked.is_pull_request,
        provision_attempts: locked.provision_attempts,
        workflow_job_id: locked.trigger_workflow_job_id,
        status: "queued",
        queued_at: true,
      };
      if (jobExecution) await tx.execute("DELETE FROM deploy.github_runner_executions WHERE id = $1", [jobExecution.id]);
      await updateColumns(tx, locked.id, { ...running, trigger_workflow_job_id: jobId });
      if (locked.provision_attempts >= PROVISION_MAX_ATTEMPTS) {
        console.warn(`GitHub runner taken by another job too often; no new runner is started (app ${String(locked.github_app_id)}, job ${String(locked.trigger_workflow_job_id)}, attempts ${locked.provision_attempts}).`);
        return { replacement: null, execution: await refreshed() };
      }
      const configs = await this.enabledConfigs(locked.github_app_id);
      const matches = configs.some((c) => matchesLabels(c.labels, locked.labels ?? []) && (c.allow_pull_requests || !locked.is_pull_request));
      const created = matches ? await insertExecution(tx, orgId, replacement) : null;
      return { replacement: created, execution: await refreshed() };
    },
    async update(executionId, changes: WorkflowJobDetails & { conclusion: string | null }) {
      const values: Record<string, unknown> = {};
      for (const k of DETAIL_COLUMNS) if (changes[k] !== undefined) values[k] = changes[k];
      values.conclusion = changes.conclusion;
      await updateColumns(tx, executionId, values);
      return (await one(tx, "id = $1", [executionId]))!;
    },
    finish: (executionId, status, errorMessage) => finishExecution(tx, executionId, status, errorMessage),
    queuedByTrigger: (githubAppId, jobId) => one(tx, "github_app_id = $1 AND trigger_workflow_job_id = $2 AND status = 'queued' ORDER BY id LIMIT 1", [githubAppId, jobId]),
  };
}
