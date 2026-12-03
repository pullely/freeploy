// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{GithubRunners,GithubRunnerExecutions}.php (githubApps,
// config, query), app/Models/{GithubRunnerConfig,GithubRunnerExecution}.php and app/Services/GithubRunner/GithubRunnerApi.php
// (its runner_group_id update) (Apache-2.0), modified.
//
// DP-222: the rows behind the GitHub runners page — deploy.github_runner_configs, deploy.github_runner_executions and the
// org's GitHub Apps — in one org's transaction (row-level security), and the runner API over an App's decrypted private
// key (sources/service.ts credentialsOf) and installation token.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findGithubAppById, findGithubAppPrivateKey, findPlatformGithubSource } from "@saas/db/deploy";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { credentialsOf, type SourceContext } from "../sources/service.js";
import { githubInstallationToken, type SourceHttp } from "../sources/github.js";
import { newPublicId } from "../helpers/names.js";
import { GithubRunnerApi, type RunnerApiApp } from "./github-runners.js";
import type { ConfigFields, RunnerAppRow, RunnerConfigRow, RunnerExecutionRow, RunnerPageStore } from "./github-runners-page.js";
import type { RunnerStatus } from "./github-runners.js";

export const RUNNER_NOW = "date_trunc('second', timezone('UTC', now()))";

const jsonList = (v: unknown): string[] | null => {
  let value = v;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  return Array.isArray(value) ? value.map(String) : value && typeof value === "object" ? Object.values(value).map(String) : null;
};

const ts = (column: string): string => `to_char(${column}, 'YYYY-MM-DD HH24:MI:SS') AS ${column.replace(/^\w+\./, "")}`;

export const CONFIG_COLUMNS =
  "id, uuid, server_id, github_app_id, labels, is_enabled, is_dedicated, allow_pull_requests, max_runners, docker_mode, runner_image, cpu_limit, memory_limit, capacity_wait_timeout, idle_timeout, job_timeout";
export const EXECUTION_COLUMNS = [
  "id, uuid, github_app_id, github_runner_config_id, server_id, status, trigger_workflow_job_id, workflow_job_id, workflow_job_html_url, workflow_name, job_name, repository_full_name, labels, is_pull_request, runner_name, runner_id, conclusion, error_message, provision_attempts",
  ...["queued_at", "ready_at", "started_at", "completed_at", "created_at", "updated_at"].map(ts),
].join(", ");

export function configRow(r: Record<string, unknown>): RunnerConfigRow {
  return {
    ...(r as unknown as RunnerConfigRow),
    labels: jsonList(r.labels),
    max_runners: Number(r.max_runners),
    capacity_wait_timeout: Number(r.capacity_wait_timeout),
    idle_timeout: Number(r.idle_timeout),
    job_timeout: Number(r.job_timeout),
  };
}

export function executionRow(r: Record<string, unknown>): RunnerExecutionRow {
  return { ...(r as unknown as RunnerExecutionRow), labels: jsonList(r.labels), provision_attempts: Number(r.provision_attempts) };
}

const APP_COLUMNS = "id, uuid, name, organization, organization_self_hosted_runners, actions, webhook_events, runner_group_id";

/** GithubRunners::githubApps(): the org's Apps that are registered, installed and belong to an organization, by name. */
export async function listRunnerApps(tx: SqlExecutor): Promise<RunnerAppRow[]> {
  const r = await tx.execute<Record<string, unknown>>(
    `SELECT ${APP_COLUMNS} FROM deploy.github_apps WHERE app_id IS NOT NULL AND installation_id IS NOT NULL AND organization IS NOT NULL AND organization <> '' ORDER BY name, id`,
  );
  return r.rows as unknown as RunnerAppRow[];
}

/** $server->githubRunnerConfig()->first() */
export async function findRunnerConfig(tx: SqlExecutor, serverId: string | number): Promise<RunnerConfigRow | null> {
  const r = await tx.execute<Record<string, unknown>>(`SELECT ${CONFIG_COLUMNS} FROM deploy.github_runner_configs WHERE server_id = $1`, [serverId]);
  return r.rows[0] ? configRow(r.rows[0]) : null;
}

/** GithubRunnerExecution::finish(): the first completion time kept. */
export async function finishExecution(tx: SqlExecutor, executionId: string | number, status: RunnerStatus, errorMessage: string | null): Promise<void> {
  await tx.execute(`UPDATE deploy.github_runner_executions SET status = $2, error_message = $3, completed_at = COALESCE(completed_at, ${RUNNER_NOW}), updated_at = ${RUNNER_NOW} WHERE id = $1`, [executionId, status, errorMessage]);
}

/** GithubRunnerExecutions::query(): this server's runners, and the queued jobs of its App that wait for a server. */
const SCOPE = "(server_id = $1 OR ($2::bigint IS NOT NULL AND server_id IS NULL AND status = 'queued' AND github_app_id = $2::bigint))";

export function sqlRunnerPageStore(tx: SqlExecutor, orgId: string): RunnerPageStore {
  return {
    apps: () => listRunnerApps(tx),
    config: (serverId) => findRunnerConfig(tx, serverId),
    async saveConfig(serverId, f: ConfigFields) {
      const values = [f.github_app_id, JSON.stringify(f.labels), f.max_runners, f.docker_mode, f.runner_image, f.cpu_limit, f.memory_limit, f.capacity_wait_timeout, f.idle_timeout, f.job_timeout, f.is_dedicated, f.allow_pull_requests];
      await tx.execute(
        `INSERT INTO deploy.github_runner_configs (uuid, org_id, server_id, github_app_id, labels, max_runners, docker_mode, runner_image, cpu_limit, memory_limit, capacity_wait_timeout, idle_timeout, job_timeout, is_dedicated, allow_pull_requests, created_at, updated_at)
          VALUES ($1, $2::uuid, $3, $4, $5::json, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, ${RUNNER_NOW}, ${RUNNER_NOW})
          ON CONFLICT (server_id) DO UPDATE SET github_app_id = EXCLUDED.github_app_id, labels = EXCLUDED.labels, max_runners = EXCLUDED.max_runners, docker_mode = EXCLUDED.docker_mode,
            runner_image = EXCLUDED.runner_image, cpu_limit = EXCLUDED.cpu_limit, memory_limit = EXCLUDED.memory_limit, capacity_wait_timeout = EXCLUDED.capacity_wait_timeout,
            idle_timeout = EXCLUDED.idle_timeout, job_timeout = EXCLUDED.job_timeout, is_dedicated = EXCLUDED.is_dedicated, allow_pull_requests = EXCLUDED.allow_pull_requests, updated_at = EXCLUDED.updated_at`,
        [newPublicId(), orgId, serverId, ...values],
      );
    },
    async setEnabled(configId, enabled) {
      await tx.execute(`UPDATE deploy.github_runner_configs SET is_enabled = $2, updated_at = ${RUNNER_NOW} WHERE id = $1`, [configId, enabled]);
    },
    async idleExecutions(configId) {
      const r = await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE github_runner_config_id = $1 AND status = 'idle' ORDER BY id`, [configId]);
      return r.rows.map(executionRow);
    },
    async recentExecutions(serverId, githubAppId) {
      const r = await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE ${SCOPE} ORDER BY id DESC LIMIT 25`, [serverId, githubAppId]);
      return r.rows.map(executionRow);
    },
    async scopedExecution(serverId, githubAppId, uuid) {
      const r = await tx.execute<Record<string, unknown>>(`SELECT ${EXECUTION_COLUMNS} FROM deploy.github_runner_executions WHERE ${SCOPE} AND uuid = $3`, [serverId, githubAppId, uuid]);
      return r.rows[0] ? executionRow(r.rows[0]) : null;
    },
    finish: (executionId, status, errorMessage) => finishExecution(tx, executionId, status, errorMessage),
  };
}

/**
 * The runner API of one App of the org: its private key decrypted and its installation token asked for by each call, in
 * the caller's transaction; runner_group_id saved there too.
 */
export function sqlRunnerApi(tx: SqlExecutor, orgId: string, secret: string | undefined, http: SourceHttp, appId: string | number): { api: () => Promise<GithubRunnerApi | null> } {
  return {
    api: async () => {
      const row = await findGithubAppById(tx, appId);
      if (!row) return null;
      const cipher = (column: string) => columnCipher(tx, orgId, secret, column);
      const credentials = await credentialsOf({ store: { privateKey: (id: string | number | null) => findGithubAppPrivateKey(tx, id), platformSource: (appId: string | number) => findPlatformGithubSource(tx, appId) } as SourceContext["store"], cipher }, row);
      const app: RunnerApiApp = { ...credentials, id: row.id, uuid: row.uuid, runner_group_id: row.runner_group_id };
      return new GithubRunnerApi(app, {
        http,
        token: (a) => githubInstallationToken(http, a),
        saveRunnerGroup: async (id, groupId) => {
          await tx.execute(`UPDATE deploy.github_apps SET runner_group_id = $2, updated_at = ${RUNNER_NOW} WHERE id = $1`, [id, groupId]);
        },
      });
    },
  };
}
