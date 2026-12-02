// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/{GithubRunners,GithubRunnerExecutions,SysboxStatus}.php,
// resources/views/livewire/server/{github-runners,github-runner-executions,sysbox-status}.blade.php,
// app/Models/GithubRunnerExecution.php (finish) and app/Actions/Server/InstallSysbox.php (handle, isInstalled)
// (Apache-2.0), modified.
//
// DP-222: the server's GitHub runners page (/server/{uuid}/github-runners) over a store, the server's SSH and the runner
// API: mount()'s form, submit(), toggleEnabled(), the recent runners with cancel(), and the Sysbox status with
// installSysbox(). What a Livewire method dispatches is answered as `toasts` in order; a ValidationException as the
// field's message. CleanupGithubRunnerJob and ProvisionGithubRunnerJob::dispatchQueued() are hooks (DP-223); the
// installation's remote_process() Activity is a "sysbox-install" instance of the server's Workflow.
import { validateRules } from "../api-v1/rules.js";
import type { Errors } from "../api-v1/request.js";
import { phpTrim } from "../deployments/php.js";
import type { ServerShow } from "./service.js";
import {
  asciiLower,
  GITHUB_RUNNER_MESSAGES,
  GithubRunnerApi,
  isActiveStatus,
  missingRunnerRequirements,
  parseLabels,
  prepareSysboxInstall,
  runnerFormRules,
  runnerStatusBadge,
  runnerStatusLabel,
  RunnerFormError,
  SYSBOX_INSTALLED_CHECK,
  SYSBOX_VERSION,
  sysboxInstalledFrom,
  workflowJobUrl,
  type DockerMode,
  type RunnerApiApp,
  type RunnerApiDeps,
  type RunnerAppPermissions,
  type RunnerStatus,
} from "./github-runners.js";

/** A github_apps row as the page reads it (credentials decrypted on demand). */
export interface RunnerAppRow extends RunnerAppPermissions {
  id: string | number;
  uuid: string;
  name: string;
  runner_group_id: string | number | null;
}

/** A github_runner_configs row. */
export interface RunnerConfigRow {
  id: string | number;
  uuid: string;
  server_id: string | number;
  github_app_id: string | number;
  labels: string[] | null;
  is_enabled: boolean;
  is_dedicated: boolean;
  allow_pull_requests: boolean;
  max_runners: number;
  docker_mode: DockerMode;
  runner_image: string | null;
  cpu_limit: string | null;
  memory_limit: string | null;
  capacity_wait_timeout: number;
  idle_timeout: number;
  job_timeout: number;
}

/** A github_runner_executions row. */
export interface RunnerExecutionRow {
  id: string | number;
  uuid: string;
  github_app_id: string | number;
  github_runner_config_id: string | number | null;
  server_id: string | number | null;
  status: RunnerStatus;
  trigger_workflow_job_id: string | number;
  workflow_job_id: string | number | null;
  workflow_job_html_url: string | null;
  workflow_name: string | null;
  job_name: string | null;
  repository_full_name: string | null;
  labels: string[] | null;
  is_pull_request: boolean;
  runner_name: string | null;
  runner_id: string | number | null;
  conclusion: string | null;
  error_message: string | null;
  provision_attempts: number;
  queued_at: string | null;
  ready_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export type ConfigFields = Omit<RunnerConfigRow, "id" | "uuid" | "server_id" | "is_enabled">;

export interface RunnerPageStore {
  /** Organization GitHub Apps of the org: registered, installed, with an organization; by name. */
  apps(): Promise<RunnerAppRow[]>;
  config(serverId: string | number): Promise<RunnerConfigRow | null>;
  /** GithubRunnerConfig::firstOrNew(['server_id' => …])->fill(…)->save() */
  saveConfig(serverId: string | number, fields: ConfigFields): Promise<void>;
  setEnabled(configId: string | number, enabled: boolean): Promise<void>;
  /** $config->executions()->where('status', idle)->get() */
  idleExecutions(configId: string | number): Promise<RunnerExecutionRow[]>;
  /** GithubRunnerExecutions::query()->latest('id')->limit(25) */
  recentExecutions(serverId: string | number, githubAppId: string | number | null): Promise<RunnerExecutionRow[]>;
  /** GithubRunnerExecutions::query()->where('uuid', …)->first() */
  scopedExecution(serverId: string | number, githubAppId: string | number | null, uuid: string): Promise<RunnerExecutionRow | null>;
  /** GithubRunnerExecution::finish(): the status and message, the first completion time kept. */
  finish(executionId: string | number, status: RunnerStatus, errorMessage: string | null): Promise<void>;
}

export interface RunnerPageDeps {
  store: RunnerPageStore;
  /** The runner API of an App (its installation token asked for by each call). */
  api(app: RunnerAppRow): Promise<GithubRunnerApi>;
  /** instant_remote_process([$command], $server, false): null when SSH is not available or the command failed. */
  remote: ((command: string, throwError: boolean) => Promise<string | null>) | null;
  /** DP-223: CleanupGithubRunnerJob::dispatch($execution->id); absent until then. */
  cleanup?(execution: RunnerExecutionRow): Promise<void>;
  /** DP-223: ProvisionGithubRunnerJob::dispatchQueued($githubAppId); absent until then. */
  dispatchQueued?(githubAppId: string | number): Promise<void>;
  /** The "sysbox-install" instance of the server's Workflow; absent without it. */
  startSysboxInstall?(architecture: string, daemonConfig: string | null): Promise<boolean>;
}

export type Toast = { type: "success" | "warning" | "error"; message: string };

/** The page's server: the chrome's ServerShow and what the page checks. */
export interface RunnerServer {
  id: string | number;
  show: ServerShow;
  /** ServerSetting::effectiveServerRole()->canBuild() */
  canBuild: boolean;
  /** isBuildServer() */
  isBuildServer: boolean;
}

/** The form: GithubRunners' public properties. */
export interface RunnerForm {
  githubAppId: string | number | null;
  labels: string;
  maxRunners: number;
  dockerMode: string;
  runnerImage: string | null;
  cpuLimit: string | null;
  memoryLimit: string | null;
  capacityWaitTimeout: number;
  idleTimeout: number;
  jobTimeout: number;
  isDedicated: boolean;
  allowPullRequests: boolean;
}

/** GithubRunners' property defaults. */
export const DEFAULT_RUNNER_FORM: RunnerForm = {
  githubAppId: null,
  labels: "coolify",
  maxRunners: 2,
  dockerMode: "none",
  runnerImage: null,
  cpuLimit: null,
  memoryLimit: null,
  capacityWaitTimeout: 60,
  idleTimeout: 10,
  jobTimeout: 360,
  isDedicated: false,
  allowPullRequests: false,
};

/** One row of the recent runners. */
export interface RunnerExecutionItem {
  uuid: string;
  status: RunnerStatus;
  label: string;
  badge: ReturnType<typeof runnerStatusBadge>;
  repository: string;
  /** collect([workflow_name, job_name])->filter()->implode(' / ') */
  workflow: string | null;
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  conclusion: string | null;
  errorMessage: string | null;
  url: string | null;
  isActive: boolean;
}

export interface RunnerPage {
  canUpdate: boolean;
  canBuild: boolean;
  isBuildServer: boolean;
  apps: Array<{ id: string; uuid: string; label: string; missing: string[] }>;
  config: { isEnabled: boolean } | null;
  form: RunnerForm;
  executions: RunnerExecutionItem[] | null;
  sysboxVersion: string;
}

const filled = (v: string | null | undefined): boolean => v !== null && v !== undefined && phpTrim(v) !== "";

/** syncData(): the stored configuration, or the defaults with the first ready App (else the first App). */
export function formOf(config: RunnerConfigRow | null, apps: RunnerAppRow[]): RunnerForm {
  if (!config) {
    const app = apps.find((a) => missingRunnerRequirements(a).length === 0) ?? apps[0];
    return { ...DEFAULT_RUNNER_FORM, githubAppId: app ? String(app.id) : null };
  }
  return {
    githubAppId: String(config.github_app_id),
    labels: (config.labels ?? []).join(", "),
    maxRunners: config.max_runners,
    dockerMode: config.docker_mode,
    runnerImage: config.runner_image,
    cpuLimit: config.cpu_limit,
    memoryLimit: config.memory_limit,
    capacityWaitTimeout: config.capacity_wait_timeout,
    idleTimeout: config.idle_timeout,
    jobTimeout: config.job_timeout,
    isDedicated: config.is_dedicated,
    allowPullRequests: config.allow_pull_requests,
  };
}

export function executionItem(e: RunnerExecutionRow): RunnerExecutionItem {
  const workflow = [e.workflow_name, e.job_name].filter((v) => v !== null && v !== "" && v !== "0").join(" / ");
  return {
    uuid: e.uuid,
    status: e.status,
    label: runnerStatusLabel(e.status),
    badge: runnerStatusBadge(e.status, e.conclusion),
    repository: e.repository_full_name ?? "Unknown repository",
    workflow: workflow === "" ? null : workflow,
    createdAt: e.created_at,
    startedAt: e.started_at,
    completedAt: e.completed_at,
    conclusion: e.conclusion,
    errorMessage: e.error_message,
    url: workflowJobUrl(e.workflow_job_html_url),
    isActive: isActiveStatus(e.status),
  };
}

/** mount() and render(): what the page shows. */
export async function runnerPage(deps: RunnerPageDeps, server: RunnerServer, canUpdate: boolean, form?: RunnerForm): Promise<RunnerPage> {
  const apps = await deps.store.apps();
  const config = await deps.store.config(server.id);
  const enabled = config?.is_enabled ?? false;
  return {
    canUpdate,
    canBuild: server.canBuild,
    isBuildServer: server.isBuildServer,
    apps: apps.map((a) => ({ id: String(a.id), uuid: a.uuid, label: `${a.name} (${a.organization ?? ""})`, missing: missingRunnerRequirements(a) })),
    config: config ? { isEnabled: config.is_enabled } : null,
    form: form ?? formOf(config, apps),
    // <livewire:server.github-runner-executions> only while runners are enabled on a server that can build.
    executions: server.canBuild && enabled ? (await deps.store.recentExecutions(server.id, config!.github_app_id)).map(executionItem) : null,
    sysboxVersion: SYSBOX_VERSION,
  };
}

/** The form as the request sends it: Livewire's typed properties, with what the page did not send kept. */
export function formFrom(body: Record<string, unknown>, current: RunnerForm): Record<string, unknown> {
  const out: Record<string, unknown> = { ...current };
  for (const key of Object.keys(DEFAULT_RUNNER_FORM)) if (key in body) out[key] = body[key];
  return out;
}

export interface RunnerActionResult {
  toasts: Toast[];
  errors: Errors;
  /** The form as it stands after the action (syncData() after a save). */
  form: RunnerForm;
}

/** The input as RunnerForm: what passed the rules. */
function typedForm(input: Record<string, unknown>): RunnerForm {
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  const bool = (v: unknown): boolean => v === true || v === 1 || v === "1" || v === "true";
  return {
    githubAppId: str(input.githubAppId),
    labels: String(input.labels ?? ""),
    maxRunners: Number(input.maxRunners),
    dockerMode: String(input.dockerMode),
    runnerImage: str(input.runnerImage),
    cpuLimit: str(input.cpuLimit),
    memoryLimit: str(input.memoryLimit),
    capacityWaitTimeout: Number(input.capacityWaitTimeout),
    idleTimeout: Number(input.idleTimeout),
    jobTimeout: Number(input.jobTimeout),
    isDedicated: bool(input.isDedicated),
    allowPullRequests: bool(input.allowPullRequests),
  };
}

/** prepareRunnerGroup(): the runner group of a ready App; a warning for an App that is not ready or the Default group. */
async function prepareRunnerGroup(deps: RunnerPageDeps, app: RunnerAppRow, toasts: Toast[]): Promise<void> {
  if (missingRunnerRequirements(app).length > 0) {
    toasts.push({ type: "warning", message: GITHUB_RUNNER_MESSAGES.appNotReady });
    return;
  }
  const group = await (await deps.api(app)).ensureRunnerGroup();
  if (group.is_default) toasts.push({ type: "warning", message: GITHUB_RUNNER_MESSAGES.defaultGroup });
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** InstallSysbox::isInstalled() */
async function sysboxInstalled(deps: RunnerPageDeps): Promise<boolean> {
  if (!deps.remote) throw new RunnerFormError(GITHUB_RUNNER_MESSAGES.sshUnavailable);
  return sysboxInstalledFrom(await deps.remote(SYSBOX_INSTALLED_CHECK, false));
}

/** GithubRunners::submit() */
export async function submitRunnerForm(deps: RunnerPageDeps, server: RunnerServer, body: Record<string, unknown>, current: RunnerForm): Promise<RunnerActionResult> {
  const input = formFrom(body, current);
  const apps = await deps.store.apps();
  const errors: Errors = [];
  await validateRules(errors, input, runnerFormRules(apps.map((a) => a.id)), { laravelMessages: true, nestedDisplay: true, emptyStringsAbsent: true });
  const unsaved = { toasts: [] as Toast[], errors, form: { ...current, ...(input as Partial<RunnerForm>) } as RunnerForm };
  if (errors.length > 0) return unsaved;
  const form = typedForm(input);
  let labels: string[];
  try {
    labels = parseLabels(form.labels);
  } catch (e) {
    if (e instanceof RunnerFormError && e.field) return { ...unsaved, errors: [[e.field, [e.message]]] };
    throw e;
  }
  const app = apps.find((a) => String(a.id) === String(form.githubAppId))!;
  if (form.dockerMode === "sysbox" && !(await sysboxInstalled(deps))) return { ...unsaved, errors: [["dockerMode", [GITHUB_RUNNER_MESSAGES.sysboxMissing]]] };

  const toasts: Toast[] = [];
  try {
    if (!server.canBuild) throw new RunnerFormError(GITHUB_RUNNER_MESSAGES.needsBuildRole);
    const config = await deps.store.config(server.id);
    if (config?.is_enabled ?? true) await prepareRunnerGroup(deps, app, toasts);
    await deps.store.saveConfig(server.id, {
      github_app_id: app.id,
      labels,
      max_runners: form.maxRunners,
      docker_mode: form.dockerMode as DockerMode,
      runner_image: filled(form.runnerImage) ? phpTrim(form.runnerImage!) : null,
      cpu_limit: filled(form.cpuLimit) ? form.cpuLimit : null,
      memory_limit: filled(form.memoryLimit) ? asciiLower(form.memoryLimit!) : null,
      capacity_wait_timeout: form.capacityWaitTimeout,
      idle_timeout: form.idleTimeout,
      job_timeout: form.jobTimeout,
      is_dedicated: form.isDedicated,
      allow_pull_requests: form.allowPullRequests,
    });
    toasts.push({ type: "success", message: GITHUB_RUNNER_MESSAGES.saved });
    return { toasts, errors: [], form: formOf(await deps.store.config(server.id), apps) };
  } catch (e) {
    toasts.push({ type: "error", message: errorText(e) });
    return { ...unsaved, toasts };
  }
}

/** GithubRunners::toggleEnabled(): the first enable saves the form; disabling removes the idle runners. */
export async function toggleRunners(deps: RunnerPageDeps, server: RunnerServer, body: Record<string, unknown>, current: RunnerForm): Promise<RunnerActionResult> {
  const config = await deps.store.config(server.id);
  if (!config) return submitRunnerForm(deps, server, body, current);
  const toasts: Toast[] = [];
  try {
    if (config.is_enabled) {
      await deps.store.setEnabled(config.id, false);
      for (const execution of await deps.store.idleExecutions(config.id)) {
        await deps.store.finish(execution.id, "cancelled", GITHUB_RUNNER_MESSAGES.disabledByUser);
        await deps.cleanup?.(execution);
      }
      toasts.push({ type: "success", message: GITHUB_RUNNER_MESSAGES.disabled });
    } else {
      if (!server.canBuild) throw new RunnerFormError(GITHUB_RUNNER_MESSAGES.needsBuildRole);
      const app = (await deps.store.apps()).find((a) => String(a.id) === String(config.github_app_id));
      if (!app) throw new RunnerFormError("This action is unauthorized.");
      await prepareRunnerGroup(deps, app, toasts);
      await deps.store.setEnabled(config.id, true);
      await deps.dispatchQueued?.(config.github_app_id);
      toasts.push({ type: "success", message: GITHUB_RUNNER_MESSAGES.enabled });
    }
  } catch (e) {
    toasts.push({ type: "error", message: errorText(e) });
  }
  return { toasts, errors: [], form: current };
}

/** GithubRunnerExecutions::cancel(): an active runner of this server (or a queued job of its App) cancelled. */
export async function cancelRunner(deps: RunnerPageDeps, server: RunnerServer, uuid: string): Promise<Toast[] | null> {
  const config = await deps.store.config(server.id);
  const execution = await deps.store.scopedExecution(server.id, config?.github_app_id ?? null, uuid);
  if (!execution) return null;
  if (!isActiveStatus(execution.status)) return [];
  await deps.store.finish(execution.id, "cancelled", GITHUB_RUNNER_MESSAGES.cancelledByUser);
  if (execution.server_id !== null) await deps.cleanup?.(execution);
  return [{ type: "success", message: GITHUB_RUNNER_MESSAGES.cancelled }];
}

/** SysboxStatus::checkSysbox() */
export async function checkSysbox(deps: RunnerPageDeps): Promise<boolean> {
  return sysboxInstalled(deps);
}

/**
 * SysboxStatus::installSysbox(): InstallSysbox::run()'s checks over SSH, then its commands as a "sysbox-install" instance
 * of the server's Workflow. A refusal is the error toast.
 */
export async function installSysbox(deps: RunnerPageDeps): Promise<{ started: boolean; toasts: Toast[] }> {
  const remote = deps.remote;
  if (!remote || !deps.startSysboxInstall) throw new RunnerFormError(GITHUB_RUNNER_MESSAGES.sshUnavailable);
  try {
    const { architecture, daemonConfig } = await prepareSysboxInstall((command) => remote(command, true));
    const started = await deps.startSysboxInstall(architecture, daemonConfig);
    return { started, toasts: [] };
  } catch (e) {
    return { started: false, toasts: [{ type: "error", message: errorText(e) }] };
  }
}

/** The App as the runner API reads it. */
export const runnerApiApp = (app: RunnerAppRow, credentials: Omit<RunnerApiApp, "id" | "uuid" | "runner_group_id">): RunnerApiApp => ({ ...credentials, id: app.id, uuid: app.uuid, runner_group_id: app.runner_group_id });

export type { RunnerApiDeps };
