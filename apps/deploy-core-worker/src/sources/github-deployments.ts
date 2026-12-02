// Derived from coollabsio/coolify@91b7e3e:app/Jobs/SyncGithubDeploymentJob.php (dispatchFor, deactivatePullRequest,
// handle, createGithubDeployment, ref, logUrl, environmentUrl), app/Models/GithubApp.php (canSyncDeployments,
// missingDeploymentRequirements) and app/Actions/Application/CleanupPreviewDeployment.php (Apache-2.0), modified.
//
// DP-201: a deployment of a GitHub App's repository shown on GitHub as a GitHub Deployment, sent. pr-updates.ts builds
// Coolify's requests (held to its goldens); this sends them in handle()'s order through the application's GitHub App:
// the GitHub Deployment created when GitHub does not know the deployment yet (its ref read from the pull request for
// a preview), then the status of the deployment now — in_progress, success (with the environment URL), failure, error
// (cancelled) or inactive (its pull request closed) — and both stored on the deployment row
// (github_deployment_id, github_deployment_state). Each sync sends the current status, so a late or repeated one
// converges. As Coolify's job, a failure is the sync's own: it never fails the deployment. The installation token is
// asked for by the request that needs it and lives in that request only; nothing here returns or stores it.
import { githubApi, githubAppCanSyncDeployments, type GithubAppCredentials, type InstallationTokens, type SourceHttp } from "./github.js";
import {
  gitRepositorySlug,
  githubDeploymentCreateRequest,
  githubDeploymentEnvironmentUrl,
  githubDeploymentRef,
  githubDeploymentState,
  githubDeploymentStatusRequest,
  type GithubDeploymentState,
} from "./pr-updates.js";

/** SyncGithubDeploymentJob::HTTP_TIMEOUT_SECONDS */
export const GITHUB_DEPLOYMENT_HTTP_TIMEOUT_SECONDS = 10;

/** GithubApp::canSyncDeployments() (github.ts), of the application's App when it has one. */
export function canSyncGithubDeployments(app: { is_public: boolean; deployments: string | null } | null): boolean {
  return app !== null && githubAppCanSyncDeployments(app);
}

/** What a sync reads of the deployment, its application and its preview. */
export interface GithubDeploymentSyncInput {
  deployment: {
    deployment_uuid: string;
    status: string;
    pull_request_id: number;
    commit: string | null;
    horizon_job_worker: string | null;
    github_deployment_id: string | number | null;
    github_deployment_state: string | null;
    parent_deployment_uuid: string | null;
  };
  application: {
    uuid: string;
    name: string;
    git_repository: string;
    git_branch: string;
    build_pack: string;
    fqdn: string | null;
    docker_compose_domains: string | null;
    project_uuid: string;
    environment_uuid: string;
  };
  /** The preview of the deployment's pull request (`previews()->where('pull_request_id', …)->first()`), if any. */
  preview: { fqdn: string | null; docker_compose_domains: string | null } | null;
  /** The application's GitHub App (null: another source, or none), with its Deployments permission. */
  app: (GithubAppCredentials & { deployments: string | null }) | null;
}

export interface GithubDeploymentSyncDeps {
  github: { http: SourceHttp; tokens: InstallationTokens };
  /** base_url(): the console, which the status's log URL opens. */
  baseUrl: string;
  /** ApplicationDeploymentQueue::whereKey($id)->update([...]) */
  save(changes: { github_deployment_id?: number; github_deployment_state?: GithubDeploymentState }): Promise<void>;
}

/** What a sync did: nothing, a status sent (after creating the GitHub Deployment), only the marker stored, or a failure. */
export type GithubDeploymentSyncResult = "none" | "created" | "status" | "marked" | "failed";

/**
 * SyncGithubDeploymentJob::handle() for one deployment (`deactivate`: deactivatePullRequest()'s run). Never throws:
 * a GitHub failure answers "failed" and leaves the stored state as GitHub last took it.
 */
export async function syncGithubDeployment(deps: GithubDeploymentSyncDeps, input: GithubDeploymentSyncInput, deactivate = false): Promise<GithubDeploymentSyncResult> {
  const { deployment: d, application: a, app } = input;
  // dispatchFor(): deployments to additional servers are part of the main deployment.
  if (d.parent_deployment_uuid !== null && d.parent_deployment_uuid !== "") return "none";
  if (app === null || !canSyncGithubDeployments(app)) return "none";
  // Inactive is the end state: a closed pull request must not show as deployed again.
  if (d.github_deployment_state === "inactive") return "none";
  const state = deactivate ? "inactive" : githubDeploymentState(d.status);
  if (state === null || state === d.github_deployment_state) return "none";
  const pr = Number(d.pull_request_id) || 0;
  const repository = gitRepositorySlug(a.git_repository);
  const call = (endpoint: string, method: "get" | "post", data?: Record<string, unknown> | null) =>
    githubApi(deps.github.http, deps.github.tokens, app, endpoint, { method, ...(data ? { data } : {}), timeoutSeconds: GITHUB_DEPLOYMENT_HTTP_TIMEOUT_SECONDS });
  let githubDeploymentId = d.github_deployment_id !== null && String(d.github_deployment_id) !== "" && String(d.github_deployment_id) !== "0" ? d.github_deployment_id : null;
  let created = false;
  try {
    if (githubDeploymentId === null) {
      if (state === "inactive") {
        // Keep the marker, so a late sync does not create a GitHub Deployment.
        await deps.save({ github_deployment_state: "inactive" });
        return "marked";
      }
      // The deployment ended before GitHub knew about it; a failure without a worker never started.
      if (state === "error" || (state === "failure" && (d.horizon_job_worker === null || d.horizon_job_worker.trim() === ""))) return "none";
      let pullRequest: unknown = null;
      if (pr !== 0) pullRequest = (await call(`repos/${repository}/pulls/${pr}`, "get")).data;
      const ref = githubDeploymentRef({ commit: d.commit, pullRequestId: pr, gitBranch: a.git_branch, repositorySlug: repository, pullRequest });
      const request = githubDeploymentCreateRequest({ gitRepository: a.git_repository, applicationName: a.name, pullRequestId: pr, ref });
      const answer = await call(request.endpoint, "post", request.data);
      // (int) $response['data']->get('id')
      const id = Math.trunc(Number(answer.data !== null && typeof answer.data === "object" ? (answer.data as { id?: unknown }).id : 0)) || 0;
      githubDeploymentId = id;
      created = true;
      await deps.save({ github_deployment_id: id });
    }
    const status = githubDeploymentStatusRequest({
      gitRepository: a.git_repository,
      githubDeploymentId,
      state,
      logUrl: `${deps.baseUrl}/project/${a.project_uuid}/environment/${a.environment_uuid}/application/${a.uuid}/deployment/${d.deployment_uuid}`,
      environmentUrl:
        state === "success"
          ? githubDeploymentEnvironmentUrl({
              buildPack: a.build_pack,
              fqdn: pr !== 0 ? (input.preview?.fqdn ?? null) : a.fqdn,
              dockerComposeDomains: pr !== 0 ? (input.preview?.docker_compose_domains ?? null) : a.docker_compose_domains,
            })
          : null,
    });
    await call(status.endpoint, "post", status.data);
    await deps.save({ github_deployment_state: state });
    return created ? "created" : "status";
  } catch {
    // failed(): a warning in Coolify's log; the deployment goes on.
    return "failed";
  }
}
