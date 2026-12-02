// Derived from coollabsio/coolify@91b7e3e:app/Jobs/SyncGithubDeploymentJob.php (dispatchFor, deactivatePullRequest,
// handle), app/Models/ApplicationDeploymentQueue.php (the `updated` hook: a sync on every status change),
// app/Jobs/ApplicationDeploymentJob.php (failed()) and app/Actions/Application/CleanupPreviewDeployment.php
// (Apache-2.0), modified.
//
// DP-201: the GitHub Deployment of a deployment, synced from the deployment's Workflow. Coolify queues the job on
// every status change of the deployment row; Freeploy's Workflow runs one "github deployment" step after a step that
// changed the status (job.ts: githubSyncDue() after each engine step, and after a deployment failed unattended), and
// the preview job deactivates a closed pull request's GitHub Deployments first (preview-jobs.ts). Each sync is one
// transaction: the deployment's lock, then the rows read, then GitHub, then the id and state stored. The GitHub App's
// private key is decrypted and the installation token asked for inside the step; the step answers only what the
// sync did ("none", "created", "status", "marked", "failed"), never a token. A failure never fails the deployment.
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import {
  findGithubAppById,
  findGithubAppPrivateKey,
  findGithubDeploymentSync,
  listPullRequestDeploymentsToDeactivate,
  lockGithubDeploymentSync,
  PUBLIC_GITHUB_SOURCE,
  saveGithubDeployment,
  withOrg,
} from "@saas/db/deploy";
import { columnCipher } from "../handlers/cloud-tokens.js";
import type { InstallationTokens, SourceHttp } from "../sources/github.js";
import { githubDeploymentState } from "../sources/pr-updates.js";
import { syncGithubDeployment, type GithubDeploymentSyncInput, type GithubDeploymentSyncResult } from "../sources/github-deployments.js";

export interface GithubSyncDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  /** DEPLOY_ENCRYPTION_KEY */
  secret: string | undefined;
  github: { http: SourceHttp; tokens: InstallationTokens };
  /** base_url(): the console. */
  consoleUrl: string;
}

/** The application's GitHub App with its Deployments permission and its private key (decrypted), or null. */
async function syncApp(tx: SqlExecutor, orgId: string, secret: string | undefined, githubAppId: string | number | null): Promise<GithubDeploymentSyncInput["app"]> {
  if (githubAppId === null || String(githubAppId) === String(PUBLIC_GITHUB_SOURCE.id)) return null;
  const row = await findGithubAppById(tx, githubAppId);
  if (!row) return null;
  // canSyncDeployments() first: no key is decrypted for an App that cannot write deployments.
  if (row.is_public || row.deployments !== "write") return { ...credentialsOf(row, null), deployments: row.deployments };
  const key = row.private_key_id === null ? null : await findGithubAppPrivateKey(tx, row.private_key_id);
  const privateKey = key ? await columnCipher(tx, orgId, secret, "private_keys.private_key").decrypt(key.private_key) : null;
  return { ...credentialsOf(row, privateKey), deployments: row.deployments };
}

function credentialsOf(row: Awaited<ReturnType<typeof findGithubAppById>> & object, privateKey: string | null) {
  return { name: row.name, organization: row.organization, api_url: row.api_url, html_url: row.html_url, app_id: row.app_id, installation_id: row.installation_id, is_public: row.is_public, privateKey };
}

/** One SyncGithubDeploymentJob run for the deployment with this uuid. Never throws. */
export async function runGithubDeploymentSync(deps: GithubSyncDeps, orgId: string, deploymentUuid: string, deactivate = false): Promise<GithubDeploymentSyncResult> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, async (tx) => {
      await lockGithubDeploymentSync(tx, deploymentUuid);
      const row = await findGithubDeploymentSync(tx, deploymentUuid);
      if (!row) return "none";
      const app = await syncApp(tx, orgId, deps.secret, row.github_app_id);
      return syncGithubDeployment(
        { github: deps.github, baseUrl: deps.consoleUrl.replace(/\/+$/, ""), save: (changes) => saveGithubDeployment(tx, row.id, changes) },
        {
          deployment: row,
          application: {
            uuid: row.application_uuid,
            name: row.application_name,
            git_repository: row.git_repository,
            git_branch: row.git_branch,
            build_pack: row.build_pack,
            fqdn: row.fqdn,
            docker_compose_domains: row.docker_compose_domains,
            project_uuid: row.project_uuid,
            environment_uuid: row.environment_uuid,
          },
          preview: row.has_preview ? { fqdn: row.preview_fqdn, docker_compose_domains: row.preview_docker_compose_domains } : null,
          app,
        },
        deactivate,
      );
    });
  } catch {
    // The database or the lock: the sync's own failure, as a failed job is in Coolify.
    return "failed";
  } finally {
    await db.dispose();
  }
}

/** deactivatePullRequest(): every deployment of the pull request that is not inactive yet, marked inactive on GitHub. */
export async function deactivateGithubPullRequest(deps: GithubSyncDeps, orgId: string, applicationId: string | number, pullRequestId: number): Promise<GithubDeploymentSyncResult[]> {
  let uuids: string[] = [];
  const db = deps.db();
  try {
    uuids = await withOrg(db, orgId, (tx) => listPullRequestDeploymentsToDeactivate(tx, applicationId, pullRequestId));
  } catch {
    return ["failed"];
  } finally {
    await db.dispose();
  }
  const results: GithubDeploymentSyncResult[] = [];
  for (const uuid of uuids) results.push(await runGithubDeploymentSync(deps, orgId, uuid, true));
  return results;
}

/**
 * Whether the status a step left differs from what GitHub was last told: the `updated` hook's wasChanged('status'),
 * narrowed to the statuses a sync sends. Read after an engine step, for a GitHub App that can write deployments.
 */
export function githubSyncDue(row: { status: string; github_deployment_state: string | null }): boolean {
  if (row.github_deployment_state === "inactive") return false;
  const state = githubDeploymentState(row.status);
  return state !== null && state !== row.github_deployment_state;
}

/** githubSyncDue() of a deployment whose context is not loaded (after it failed unattended): its App is read too. */
export async function githubSyncDueFor(tx: SqlExecutor, deploymentUuid: string): Promise<boolean> {
  const row = await findGithubDeploymentSync(tx, deploymentUuid);
  if (!row || (row.parent_deployment_uuid !== null && row.parent_deployment_uuid !== "") || !githubSyncDue(row)) return false;
  if (row.github_app_id === null || String(row.github_app_id) === String(PUBLIC_GITHUB_SOURCE.id)) return false;
  const app = await findGithubAppById(tx, row.github_app_id);
  return app !== null && !app.is_public && app.deployments === "write";
}
