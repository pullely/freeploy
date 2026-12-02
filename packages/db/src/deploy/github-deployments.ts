// Derived from coollabsio/coolify@91b7e3e:app/Jobs/SyncGithubDeploymentJob.php (handle, middleware,
// deactivatePullRequest, environmentUrl) and app/Models/ApplicationDeploymentQueue.php (Apache-2.0), modified.
//
// DP-201: what SyncGithubDeploymentJob reads and writes. A sync takes the deployment's lock first — Coolify's
// WithoutOverlapping("github-deployment:{id}"): a transaction-scoped advisory lock on the deployment's uuid, so a
// deactivation cannot happen between the read of the state and the requests —, then reads the deployment with its
// application (deleted ones too: withTrashed()), the application's GitHub App and its preview, and stores the GitHub
// Deployment's id and state on the deployment row. Every query runs inside withOrg(), confined to the org.
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { GITHUB_APP_MORPH_CLASS } from "./git-sources.js";

export interface DeployGithubDeploymentSyncRow extends SqlRow {
  id: string | number;
  deployment_uuid: string;
  status: string;
  pull_request_id: number;
  commit: string | null;
  horizon_job_worker: string | null;
  github_deployment_id: string | number | null;
  github_deployment_state: string | null;
  parent_deployment_uuid: string | null;
  application_id: string;
  application_uuid: string;
  application_name: string;
  git_repository: string;
  git_branch: string;
  build_pack: string;
  fqdn: string | null;
  docker_compose_domains: string | null;
  environment_uuid: string;
  project_uuid: string;
  /** The application's GitHub App (applications.source_id), when its source is one. */
  github_app_id: string | number | null;
  preview_fqdn: string | null;
  preview_docker_compose_domains: string | null;
  /** A preview of the pull request exists (`$application->previews()->where(…)->first()`). */
  has_preview: boolean;
}

/** WithoutOverlapping("github-deployment:{id}"): held until the transaction ends. */
export async function lockGithubDeploymentSync(tx: SqlExecutor, deploymentUuid: string): Promise<void> {
  await tx.execute("SELECT pg_advisory_xact_lock(hashtextextended('github-deployment:' || $1::text, 0))", [deploymentUuid]);
}

/** The deployment, its application (withTrashed()), the application's GitHub App id and its pull request's preview. */
export async function findGithubDeploymentSync(tx: SqlExecutor, deploymentUuid: string): Promise<DeployGithubDeploymentSyncRow | null> {
  const r = await tx.execute<DeployGithubDeploymentSyncRow>(
    `SELECT d.id, d.deployment_uuid, d.status, d.pull_request_id, d."commit", d.horizon_job_worker, d.github_deployment_id::text AS github_deployment_id,
            d.github_deployment_state, d.parent_deployment_uuid, d.application_id,
            a.uuid AS application_uuid, a.name AS application_name, a.git_repository, a.git_branch, a.build_pack, a.fqdn, a.docker_compose_domains,
            e.uuid AS environment_uuid, p.uuid AS project_uuid,
            CASE WHEN a.source_type = $2 THEN a.source_id END AS github_app_id,
            pv.fqdn AS preview_fqdn, pv.docker_compose_domains AS preview_docker_compose_domains, (pv.id IS NOT NULL) AS has_preview
       FROM deploy.application_deployment_queues d
       JOIN deploy.applications a ON a.id::text = d.application_id
       JOIN deploy.environments e ON e.id = a.environment_id
       JOIN deploy.projects p ON p.id = e.project_id
       LEFT JOIN LATERAL (
         SELECT id, fqdn, docker_compose_domains FROM deploy.application_previews
          WHERE application_id = a.id AND pull_request_id = d.pull_request_id AND deleted_at IS NULL ORDER BY id LIMIT 1
       ) pv ON d.pull_request_id <> 0
      WHERE d.deployment_uuid = $1`,
    [deploymentUuid, GITHUB_APP_MORPH_CLASS],
  );
  return r.rows[0] ?? null;
}

/** ApplicationDeploymentQueue::whereKey($id)->update([...]): the GitHub Deployment's id and/or its state. */
export async function saveGithubDeployment(tx: SqlExecutor, id: string | number, changes: { github_deployment_id?: number; github_deployment_state?: string }): Promise<void> {
  const sets: string[] = [];
  const values: unknown[] = [id];
  if (changes.github_deployment_id !== undefined) {
    values.push(changes.github_deployment_id);
    sets.push(`github_deployment_id = $${values.length}`);
  }
  if (changes.github_deployment_state !== undefined) {
    values.push(changes.github_deployment_state);
    sets.push(`github_deployment_state = $${values.length}`);
  }
  if (sets.length === 0) return;
  await tx.execute(`UPDATE deploy.application_deployment_queues SET ${sets.join(", ")} WHERE id = $1`, values);
}

/** deactivatePullRequest(): the uuids of the pull request's deployments that are not inactive yet. */
export async function listPullRequestDeploymentsToDeactivate(tx: SqlExecutor, applicationId: string | number, pullRequestId: number): Promise<string[]> {
  const r = await tx.execute<{ deployment_uuid: string }>(
    `SELECT deployment_uuid FROM deploy.application_deployment_queues
      WHERE application_id = $1 AND pull_request_id = $2 AND (github_deployment_state IS NULL OR github_deployment_state <> 'inactive')
      ORDER BY id`,
    [String(applicationId), pullRequestId],
  );
  return r.rows.map((row) => row.deployment_uuid);
}

/** What a step left on the deployment row: its status and what GitHub was last told (null when the row is gone). */
export async function githubDeploymentSyncState(tx: SqlExecutor, deploymentUuid: string): Promise<{ status: string; github_deployment_state: string | null } | null> {
  const r = await tx.execute<{ status: string; github_deployment_state: string | null }>(
    "SELECT status, github_deployment_state FROM deploy.application_deployment_queues WHERE deployment_uuid = $1",
    [deploymentUuid],
  );
  return r.rows[0] ?? null;
}
