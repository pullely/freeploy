// Derived from coollabsio/coolify@91b7e3e:app/Http/Controllers/Webhook/Github.php (handleWorkflowJob,
// isPullRequestWorkflowJob, limitRunnerColumn) and app/Models/GithubRunnerExecution.php (assignJob, finish)
// (Apache-2.0), modified.
//
// DP-223: the GitHub App webhook's `workflow_job` demand. A queued job whose labels an enabled configuration of the App
// matches gets a github_runner_executions row (createOrFirst on the App and the job) and ProvisionGithubRunnerJob; the
// job's in_progress and completed deliveries are matched to a runner by its name (GitHub gives a job to any idle runner
// with the labels), mark it running — a runner that took another job leaves a queued execution for the original job —
// and complete it with CleanupGithubRunnerJob; a job that ended before a runner started cancels its queued execution.
// Every lookup is scoped to the App whose signature was verified, inside its org's transaction. The jobs start after
// the answer (`after`), as Coolify's queue runs them.
import { dataGet, type Payload } from "./webhook-payload.js";
import { isActiveStatus, matchesLabels } from "../servers/github-runners.js";
import { PULL_REQUEST_EVENTS } from "../servers/github-runner-container.js";
import type { RunnerConfigRow, RunnerExecutionRow } from "../servers/github-runners-page.js";
import type { RunnerStatus } from "../servers/github-runners.js";

/** The columns a delivery writes: limitRunnerColumn()'s, the job's id and html_url. */
export interface WorkflowJobDetails {
  workflow_job_id?: number;
  workflow_job_html_url?: string;
  workflow_name?: string;
  job_name?: string;
  repository_full_name?: string;
}

export interface WorkflowJobStore {
  /** $githubApp->runnerConfigs()->where('is_enabled', true)->get() */
  enabledConfigs(githubAppId: string | number): Promise<RunnerConfigRow[]>;
  /** GithubRunnerExecution::createOrFirst(['github_app_id', 'trigger_workflow_job_id'], values) */
  createOrFirst(githubAppId: string | number, triggerJobId: number, values: WorkflowJobDetails & { labels: string[]; is_pull_request: boolean }): Promise<{ execution: RunnerExecutionRow; created: boolean }>;
  byRunnerName(githubAppId: string | number, runnerName: string): Promise<RunnerExecutionRow | null>;
  /** GithubRunnerExecution::assignJob(): the replacement for the original job, or null; then the execution as stored. */
  assignJob(execution: RunnerExecutionRow, jobId: number, details: WorkflowJobDetails): Promise<{ replacement: RunnerExecutionRow | null; execution: RunnerExecutionRow }>;
  update(executionId: string | number, details: WorkflowJobDetails & { conclusion: string | null }): Promise<RunnerExecutionRow>;
  finish(executionId: string | number, status: RunnerStatus, errorMessage: string | null): Promise<void>;
  /** ->where('trigger_workflow_job_id', $jobId)->where('status', queued)->first() */
  queuedByTrigger(githubAppId: string | number, jobId: number): Promise<RunnerExecutionRow | null>;
}

export interface WorkflowJobDeps {
  store: WorkflowJobStore;
  /** GithubRunnerApi::workflowRunEvent() with the App's installation token. */
  workflowRunEvent(repositoryFullName: string, runId: number): Promise<string>;
  /** ProvisionGithubRunnerJob::dispatch() / CleanupGithubRunnerJob::dispatch(), after the answer. */
  dispatch(job: "provision" | "cleanup", execution: RunnerExecutionRow): Promise<void>;
}

export const WORKFLOW_JOB_MESSAGES = {
  noJob: "Nothing to do. No workflow job found.",
  otherInstallation: "Nothing to do. The job belongs to another installation of the GitHub App.",
  noConfiguration: "Nothing to do. No runner configuration matches the job labels.",
  noPullRequests: "Nothing to do. The runner configuration does not allow pull request jobs.",
  queued: "Runner queued.",
  running: "Runner marked running.",
  cleanup: "Runner cleanup queued.",
  cancelled: "Queued runner cancelled.",
  nothing: "Nothing to do.",
  endedBeforeRunner: "The job ended before a runner started.",
} as const;

/** (int) of a payload value. */
export function phpInt(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? Math.trunc(v) : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string") {
    const m = /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?/.exec(v);
    return m ? Math.trunc(Number(m[0])) : 0;
  }
  if (Array.isArray(v)) return v.length > 0 ? 1 : 0;
  return v !== null && typeof v === "object" ? 1 : 0;
}

/** (string) of a scalar. */
const scalarString = (v: string | number | boolean): string => (typeof v === "boolean" ? (v ? "1" : "") : String(v));
const isScalar = (v: unknown): v is string | number | boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
/** mb_substr($s, 0, $n) */
const mbCut = (s: string, n: number): string => Array.from(s).slice(0, n).join("");
/** limitRunnerColumn(): a scalar cut to the varchar(255) columns, else null. */
export const limitRunnerColumn = (v: unknown): string | null => (isScalar(v) ? mbCut(scalarString(v), 255) : null);
const filled = (v: unknown): boolean => !(v === null || v === undefined || (typeof v === "string" && v.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "") === ""));

/** The job's details as handleWorkflowJob() reads them; only the filled ones. */
export function workflowJobDetails(payload: Payload, jobId: number): WorkflowJobDetails {
  const htmlUrl = dataGet(payload, "workflow_job.html_url");
  const details: Record<string, unknown> = {
    workflow_job_id: jobId,
    // A cut URL would be a broken link, so a longer one is not stored.
    workflow_job_html_url: typeof htmlUrl === "string" && Array.from(htmlUrl).length <= 255 ? htmlUrl : null,
    workflow_name: limitRunnerColumn(dataGet(payload, "workflow_job.workflow_name")),
    job_name: limitRunnerColumn(dataGet(payload, "workflow_job.name")),
    repository_full_name: limitRunnerColumn(dataGet(payload, "repository.full_name")),
  };
  return Object.fromEntries(Object.entries(details).filter(([, v]) => filled(v))) as WorkflowJobDetails;
}

/** (array) data_get($payload, 'workflow_job.labels', []) with only its strings. */
export function workflowJobLabels(payload: Payload): string[] {
  const raw = dataGet(payload, "workflow_job.labels");
  const list = raw === undefined || raw === null ? [] : Array.isArray(raw) ? raw : typeof raw === "object" ? Object.values(raw as Record<string, unknown>) : [raw];
  return list.filter((l): l is string => typeof l === "string");
}

/** isPullRequestWorkflowJob(): the run's event read from GitHub; a failure counts as no pull request job. */
async function isPullRequestWorkflowJob(deps: WorkflowJobDeps, payload: Payload): Promise<boolean> {
  const runId = phpInt(dataGet(payload, "workflow_job.run_id"));
  const repository = dataGet(payload, "repository.full_name");
  const name = isScalar(repository) ? scalarString(repository) : "";
  if (runId <= 0 || !name.includes("/")) return false;
  try {
    return (PULL_REQUEST_EVENTS as readonly string[]).includes(await deps.workflowRunEvent(name, runId));
  } catch {
    return false;
  }
}

export interface WorkflowJobAnswer {
  answer: string;
  after: Array<() => Promise<void>>;
}

/** Github::handleWorkflowJob() for an App with its runner rows. */
export async function handleWorkflowJob(deps: WorkflowJobDeps, app: { id: string | number; installation_id: number | string | null }, payload: Payload): Promise<WorkflowJobAnswer> {
  const after: WorkflowJobAnswer["after"] = [];
  const done = (answer: string): WorkflowJobAnswer => ({ answer, after });
  const action = dataGet(payload, "action");
  const jobId = phpInt(dataGet(payload, "workflow_job.id") ?? 0);
  const rawRunner = dataGet(payload, "workflow_job.runner_name");
  const runnerName = isScalar(rawRunner) ? scalarString(rawRunner) : "";
  if (jobId <= 0) return done(WORKFLOW_JOB_MESSAGES.noJob);
  // A public App can be installed by other accounts; only its own installation may use the runners.
  const installationId = dataGet(payload, "installation.id");
  const numeric = typeof installationId === "number" || (typeof installationId === "string" && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(installationId));
  if (app.installation_id === null || String(app.installation_id).trim() === "" || !numeric || phpInt(installationId) !== phpInt(app.installation_id)) return done(WORKFLOW_JOB_MESSAGES.otherInstallation);

  const details = workflowJobDetails(payload, jobId);
  if (action === "queued") {
    const labels = workflowJobLabels(payload);
    const matching = (await deps.store.enabledConfigs(app.id)).filter((c) => matchesLabels(c.labels, labels));
    if (matching.length === 0) return done(WORKFLOW_JOB_MESSAGES.noConfiguration);
    const isPullRequest = matching.some((c) => !c.allow_pull_requests) && (await isPullRequestWorkflowJob(deps, payload));
    if (isPullRequest && !matching.some((c) => c.allow_pull_requests)) return done(WORKFLOW_JOB_MESSAGES.noPullRequests);
    const { execution, created } = await deps.store.createOrFirst(app.id, jobId, { ...details, labels, is_pull_request: isPullRequest });
    if (created) after.push(() => deps.dispatch("provision", execution));
    return done(WORKFLOW_JOB_MESSAGES.queued);
  }

  let execution = runnerName.trim() !== "" ? await deps.store.byRunnerName(app.id, runnerName) : null;
  // The completed hook can arrive before the in_progress hook.
  if ((action === "in_progress" || action === "completed") && execution && (execution.status === "provisioning" || execution.status === "idle")) {
    const assigned = await deps.store.assignJob(execution, jobId, details);
    execution = assigned.execution;
    const replacement = assigned.replacement;
    if (replacement) after.push(() => deps.dispatch("provision", replacement));
    if (action === "in_progress") return done(WORKFLOW_JOB_MESSAGES.running);
  }

  if (action === "completed") {
    if (execution) {
      const updated = await deps.store.update(execution.id, { ...details, conclusion: limitRunnerColumn(dataGet(payload, "workflow_job.conclusion")) });
      if (isActiveStatus(updated.status) || updated.status === "failed") {
        await deps.store.finish(updated.id, "completed", null);
        after.push(() => deps.dispatch("cleanup", updated));
      }
      return done(WORKFLOW_JOB_MESSAGES.cleanup);
    }
    // The job ended without a runner of this App, so its queued runner is no longer needed.
    const queued = await deps.store.queuedByTrigger(app.id, jobId);
    if (queued) await deps.store.finish(queued.id, "cancelled", WORKFLOW_JOB_MESSAGES.endedBeforeRunner);
    return done(WORKFLOW_JOB_MESSAGES.cancelled);
  }
  return done(WORKFLOW_JOB_MESSAGES.nothing);
}
