// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationPullRequestUpdateJob.php (handle, update_comment,
// create_comment, delete_comment) and app/Models/Application.php (is_public_repository) (Apache-2.0), modified.
//
// DP-144: the pull request comment of a preview, sent. pr-updates.ts builds Coolify's requests (held to its goldens);
// this sends them through the application's GitHub App with an installation token: nothing for a public repository
// (the public GitHub source), the comment deleted when the pull request is closed, updated when the preview has one
// (created again when GitHub no longer has it), else created and its id saved on the preview. As Coolify's job, a
// failure is the job's own: it never fails the deployment or the webhook. The token lives in the request only.
import { githubApi, type GithubAppCredentials, type InstallationTokens, type SourceHttp } from "./github.js";
import { pullRequestUpdateRequest, type ProcessStatus } from "./pr-updates.js";

/** What the comment reads of the application. */
export interface PullRequestCommentApplication {
  name: string;
  uuid: string;
  project_uuid: string;
  environment_uuid: string;
  build_pack: string;
  git_repository: string;
}

/** What the comment reads and writes of the preview. */
export interface PullRequestCommentPreview {
  pull_request_id: number;
  fqdn: string | null;
  docker_compose_domains: string | null;
  pull_request_issue_comment_id: string | null;
}

export interface PullRequestCommentDeps {
  github: { http: SourceHttp; tokens: InstallationTokens };
  /** base_url(): the console. */
  baseUrl: string;
  now: () => Date;
  /** $this->preview->pull_request_issue_comment_id = $data['id']; $this->preview->save(). */
  saveCommentId: (id: string) => Promise<void>;
}

/** now()->toDateTimeString() of the app's timezone (UTC). */
const dateTimeString = (d: Date): string => d.toISOString().slice(0, 19).replace("T", " ");

/**
 * ApplicationPullRequestUpdateJob::handle(). `credentials` is the application's GitHub App (null: the source is no
 * private GitHub App — a public repository, or another source — and nothing is sent). Answers what was done.
 */
export async function sendPullRequestComment(
  deps: PullRequestCommentDeps,
  application: PullRequestCommentApplication,
  preview: PullRequestCommentPreview,
  credentials: GithubAppCredentials | null,
  status: ProcessStatus,
  deploymentUuid: string | null,
): Promise<"none" | "created" | "updated" | "deleted" | "failed"> {
  // is_public_repository(): the public GitHub source; any other source than a GitHub App has no comment either.
  if (credentials === null || credentials.is_public) return "none";
  try {
    const request = pullRequestUpdateRequest({
      status,
      applicationName: application.name,
      applicationUuid: application.uuid,
      projectUuid: application.project_uuid,
      environmentUuid: application.environment_uuid,
      deploymentUuid,
      buildPack: application.build_pack,
      previewFqdn: preview.fqdn,
      previewDockerComposeDomains: preview.docker_compose_domains,
      baseUrl: deps.baseUrl,
      now: dateTimeString(deps.now()),
      isPublicRepository: false,
      gitRepository: application.git_repository,
      pullRequestId: preview.pull_request_id,
      issueCommentId: preview.pull_request_issue_comment_id,
    });
    if (request === null) return "none";
    if (request.method === "delete") {
      // Freeploy's: a preview that never got a comment has none to delete.
      if (!preview.pull_request_issue_comment_id) return "none";
      await githubApi(deps.github.http, deps.github.tokens, credentials, request.endpoint, { method: "delete" });
      return "deleted";
    }
    if (request.method === "patch") {
      const answer = await githubApi(deps.github.http, deps.github.tokens, credentials, request.endpoint, { method: "patch", data: request.data, throwError: false });
      const message = answer.data !== null && typeof answer.data === "object" ? (answer.data as { message?: unknown }).message : undefined;
      if (message !== "Not Found") return "updated";
    }
    // create_comment(): a comment GitHub no longer has is created again.
    const create = pullRequestUpdateRequest({
      status,
      applicationName: application.name,
      applicationUuid: application.uuid,
      projectUuid: application.project_uuid,
      environmentUuid: application.environment_uuid,
      deploymentUuid,
      buildPack: application.build_pack,
      previewFqdn: preview.fqdn,
      previewDockerComposeDomains: preview.docker_compose_domains,
      baseUrl: deps.baseUrl,
      now: dateTimeString(deps.now()),
      isPublicRepository: false,
      gitRepository: application.git_repository,
      pullRequestId: preview.pull_request_id,
      issueCommentId: null,
    })!;
    const created = await githubApi(deps.github.http, deps.github.tokens, credentials, create.endpoint, { method: "post", data: create.data });
    const id = created.data !== null && typeof created.data === "object" ? (created.data as { id?: unknown }).id : undefined;
    if (id !== undefined && id !== null) await deps.saveCommentId(String(id));
    return "created";
  } catch {
    // handle(): `catch (\Throwable $e) { return $e; }` — the job does not fail.
    return "failed";
  }
}
