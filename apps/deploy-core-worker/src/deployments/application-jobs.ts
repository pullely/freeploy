// Derived from coollabsio/coolify@91b7e3e:app/Actions/Application/StopApplication.php (handle: the rows it reads and
// the update), app/Jobs/DeleteResourceJob.php (handle for an application, cancelActiveDeployments,
// deleteLocalResource), app/Livewire/Project/Application/Heading.php (stop, checkStatus, manualCheckStatus),
// app/Actions/Application/LoadComposeFile.php (handle), app/Models/Application.php (loadComposeFile, getGitRemoteStatus) and
// bootstrap/helpers/remoteProcess.php (instant_remote_process) (Apache-2.0), modified.
//
// The application's queued jobs that are no deployment (DP-134): StopApplication::dispatch() and DeleteResourceJob for
// an application; and the Heading's status check, which runs at once. Coolify queues both on its "high" queue; here they are instances of the deployment Workflow
// (DEPLOYMENT_WORKFLOW, deployments/workflow.ts), told apart from a deployment by `job`, so they need no binding of
// their own: where the Workflow and SSH_SESSION are bound (stage), the console and the API queue them; where they are
// not (prod until PR #148), both keep their 501.
//
// The commands are applications/stop.ts's; this file reads and writes the rows around them, each read and each write
// its own transaction, never one held open while a command runs on the server.
import {
  APPLICATION_MORPH_CLASS,
  appendDeploymentLog,
  cancelActiveApplicationDeployments,
  expectResourceStop,
  deleteApplication,
  findDeploymentApplicationById,
  findDeploymentApplicationByUuid,
  listApplicationVolumesForDeletion,
  startNextQueuedDeployments,
  updateApplicationDeploymentState,
  withOrg,
} from "@saas/db/deploy";
import type { DeployDeploymentApplicationRow, DeployDeploymentRow } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { instantRemoteProcess } from "../executor.js";
import { DELETE_CANCELLED_LINE, deleteApplicationOnServer, serverIsFunctional, stopApplication, type DeleteOnServer, type InstantRemote } from "../applications/stop.js";
import { applicationContainersScript, applicationStatusChanges } from "./containers-status.js";
import { stopGracePeriodSeconds } from "./compose.js";
import type { DeploymentJobDeps, DeploymentSteps, DeploymentWorkflowParams } from "./job.js";
import { buildLogEntry } from "./logs.js";
import { loadPrivateGitSource, loadServerConnection, oauthCloneToken } from "./sql.js";
import { InstallationTokens, type SourceHttp } from "../sources/github.js";
import { findDeploymentBuild } from "@saas/db/deploy";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { loadApplicationComposeFile } from "../applications/compose-parser.js";
import { loadApplicationComposeRows, writeApplicationComposeRows } from "../applications/compose-rows.js";
import { buildUnavailableReason, composeParserContextOf, composeServerGit, type OauthGitApp } from "./engine.js";
import { readComposeFile } from "./compose-buildpack.js";

/** An application job's Workflow parameters. */
export interface ApplicationJobParams {
  /** The org's uuid. */
  orgId: string;
  job: "stop" | "delete" | "load-compose";
  /** The application's id (the row is soft-deleted while DeleteResourceJob runs, so its uuid no longer finds it). */
  applicationId: string;
  /** StopApplication's $dockerCleanup. */
  dockerCleanup: boolean;
  /** DeleteResourceJob's options; only for "delete". */
  delete?: DeleteOnServer;
}

/** Whether a Workflow instance's parameters are an application job's (a deployment's carry a deploymentUuid). */
export const isApplicationJob = (params: Readonly<DeploymentWorkflowParams | ApplicationJobParams>): params is ApplicationJobParams => "job" in params && "applicationId" in params;

/** The id of the Workflow instance of an application job. */
export function applicationJobInstanceId(job: ApplicationJobParams["job"], applicationUuid: string, now: Date = new Date()): string {
  return `${job}-${applicationUuid}-${now.getTime().toString(36)}`;
}

/** What an application job answers: the error of its commands, if any. */
export interface ApplicationJobResult {
  error: string | null;
}

/** "The server has no private key.": a server without a key cannot be reached, as a closed connection cannot. */
export const NO_PRIVATE_KEY = "The server has no private key.";

/** instant_remote_process() over the application's server. */
async function remoteOf(deps: DeploymentJobDeps, orgId: string, application: DeployDeploymentApplicationRow): Promise<InstantRemote> {
  const db = deps.db();
  try {
    const connection = application.server_id === null ? null : await withOrg(db, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, application.server_id!));
    if (!connection) {
      return async (_commands, throwError = true) => {
        if (throwError) throw new Error(NO_PRIVATE_KEY);
        return null;
      };
    }
    const fetcher = deps.executorFetch(connection.serverUuid);
    return async (commands, throwError = true) => (await instantRemoteProcess(fetcher, connection.conn, commands, { throwError })).output;
  } finally {
    await db.dispose();
  }
}

async function inOrg<T>(deps: DeploymentJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** Runs one application job to its end, each part a step of the Workflow. */
export async function runApplicationJob(steps: DeploymentSteps, deps: DeploymentJobDeps, params: ApplicationJobParams): Promise<ApplicationJobResult> {
  if (params.job === "load-compose") return JSON.parse(await steps.do("load compose file", async () => JSON.stringify(await loadCompose(deps, params)))) as ApplicationJobResult;
  if (params.job === "stop") return JSON.parse(await steps.do("stop", async () => JSON.stringify(await stop(deps, params)))) as ApplicationJobResult;
  return runDelete(steps, deps, params);
}

const GITHUB_FETCH: SourceHttp = { fetch: (url, init) => fetch(url, init) };

/**
 * DP-136: LoadComposeFile::handle() — Application::loadComposeFile(): the Compose file read from the repository on the
 * server, stored and parsed. A queued job: its error is the job's, as Coolify's failed job is not shown to the user.
 * DP-138: a private repository's GitHub App (its key decrypted, then an installation token asked of GitHub) or deploy
 * key is read in this step, used in its commands and kept nowhere: the step answers only the error.
 */
async function loadCompose(deps: DeploymentJobDeps, params: ApplicationJobParams): Promise<ApplicationJobResult> {
  const { orgId } = params;
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const application = await findDeploymentApplicationById(tx, params.applicationId);
    const build = application ? await findDeploymentBuild(tx, application.id) : null;
    if (!application || !build) return null;
    const reason = buildUnavailableReason(application, build, false);
    return { application, build, reason, privateSource: reason === null ? await loadPrivateGitSource(tx, orgId, deps.secret, build) : null };
  });
  if (!loaded) return { error: null };
  const { application, build, reason, privateSource } = loaded;
  if (reason !== null || privateSource === null) return { error: reason };
  const remote = await remoteOf(deps, orgId, application);
  try {
    const github = deps.github ?? { http: GITHUB_FETCH, tokens: new InstallationTokens(GITHUB_FETCH) };
    // DP-176: a connected GitLab or Gitea App's clone token, refreshed and stored in a transaction of its own.
    const oauthToken = async (app: OauthGitApp): Promise<string> => {
      const db = deps.db();
      try {
        return await oauthCloneToken(db, orgId, deps.secret, github.http, app);
      } finally {
        await db.dispose();
      }
    };
    const git = await composeServerGit(build, application.git_ssh_known_hosts, privateSource, (credentials) => github.tokens.token(credentials), oauthToken);
    const content = await readComposeFile(remote, { uuid: newPublicId(), ...git, branch: application.git_branch, commit: build.git_commit_sha, baseDirectory: build.base_directory ?? "", dockerComposeLocation: build.docker_compose_location ?? "/docker-compose.yaml", isShallowCloneEnabled: Boolean(build.is_git_shallow_clone_enabled), isSubmodulesEnabled: Boolean(build.is_git_submodules_enabled) });
    await inOrg(deps, orgId, async (tx) => {
      const ciphers = { variables: columnCipher(tx, orgId, deps.secret, "environment_variables.value"), content: columnCipher(tx, orgId, deps.secret, "local_file_volumes.content") };
      const rows = await loadApplicationComposeRows(tx, application.id, ciphers);
      if (!rows) return;
      let failure: unknown = null;
      try {
        loadApplicationComposeFile(rows.store, composeParserContextOf(application, deps.now?.() ?? new Date()), content);
      } catch (e) {
        failure = e;
      }
      await writeApplicationComposeRows(tx, orgId, rows, ciphers);
      if (failure !== null) throw failure;
    });
    return { error: null };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/** StopApplication::handle(): the containers stopped and removed, then the application's status. */
async function stop(deps: DeploymentJobDeps, params: ApplicationJobParams): Promise<ApplicationJobResult> {
  const { orgId } = params;
  const application = await inOrg(deps, orgId, (tx) => findDeploymentApplicationById(tx, params.applicationId));
  if (!application) return { error: null };
  // DP-202: NotifyResourceStoppedJob::expectStop($application, stopGracePeriodSeconds()): this stop sends no StatusChanged.
  await inOrg(deps, orgId, (tx) => expectResourceStop(tx, { type: APPLICATION_MORPH_CLASS, id: application.id }, stopGracePeriodSeconds(application.stop_grace_period)));
  const outcome = await stopApplication(await remoteOf(deps, orgId, application), application, { dockerCleanup: params.dockerCleanup });
  // An error leaves the status to the containers ("Failed to stop application"; ApplicationStopFailed has no receiver yet).
  if (outcome.state) await inOrg(deps, orgId, (tx) => updateApplicationDeploymentState(tx, application.id, outcome.state));
  // DP-146: CleanupDocker::dispatchAfterStop($server).
  if (params.dockerCleanup && application.server_id !== null) await deps.cleanupAfterStop?.(orgId, String(application.server_id)).catch(() => undefined);
  return { error: outcome.error };
}

/** DeleteResourceJob::handle() for an application. */
async function runDelete(steps: DeploymentSteps, deps: DeploymentJobDeps, params: ApplicationJobParams): Promise<ApplicationJobResult> {
  const { orgId } = params;
  // cancelActiveDeployments(): each cancelled deployment's log says why, and what it blocked on its server starts.
  const started = JSON.parse(
    await steps.do("cancel deployments", async () => {
      const now = deps.now?.() ?? new Date();
      const next = await inOrg(deps, orgId, async (tx) => {
        const cancelled = await cancelActiveApplicationDeployments(tx, params.applicationId);
        for (const deployment of cancelled) {
          await appendDeploymentLog(tx, deployment.id, buildLogEntry({ message: DELETE_CANCELLED_LINE, type: "stderr" }, { known: [], locked: [] }, now, true).entry);
        }
        const servers = [...new Set(cancelled.map((d) => d.server_id).filter((id) => id !== null).map(String))];
        const out: DeployDeploymentRow[] = [];
        for (const serverId of servers) out.push(...(await startNextQueuedDeployments(tx, params.applicationId, serverId)));
        return out.map((d) => d.deployment_uuid);
      });
      return JSON.stringify(next);
    }),
  ) as string[];
  for (const deploymentUuid of started) await deps.dispatch({ orgId, deploymentUuid });

  const cleaned = JSON.parse(
    await steps.do("cleanup on server", async () => {
      const application = await inOrg(deps, orgId, (tx) => findDeploymentApplicationById(tx, params.applicationId, true));
      if (!application) return JSON.stringify({ error: null });
      const volumes = await inOrg(deps, orgId, (tx) => listApplicationVolumesForDeletion(tx, application.id));
      const options = params.delete ?? { delete_volumes: true, delete_connected_networks: true, delete_configurations: true, docker_cleanup: params.dockerCleanup };
      return JSON.stringify({ error: await deleteApplicationOnServer(await remoteOf(deps, orgId, application), application, volumes, options) });
    }),
  ) as ApplicationJobResult;

  // deleteLocalResource(): the rows go whatever happened on the server.
  await steps.do("delete rows", async () => JSON.stringify(await inOrg(deps, orgId, (tx) => deleteApplication(tx, params.applicationId))));
  return cleaned;
}

/** Freeploy's: an application's jobs run where the SSH executor and the deployment Workflow are bound (stage). */
export const canRunApplicationJobs = (env: Pick<Env, "SSH_SESSION" | "DEPLOYMENT_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.DEPLOYMENT_WORKFLOW);

/** StopApplication::dispatch() and DeleteResourceJob::dispatch(): an instance of the deployment Workflow. */
export async function dispatchApplicationJob(env: Pick<Env, "DEPLOYMENT_WORKFLOW">, applicationUuid: string, params: ApplicationJobParams): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: applicationJobInstanceId(params.job, applicationUuid), params });
}

/** Heading::stop()'s toast: StopApplication is queued. */
export const STOP_QUEUED_MESSAGE = "Gracefully stopping application.<br/>It could take a while depending on the application.";

/** Heading::checkStatus()'s error for a server that is not functional. */
export const SERVER_NOT_FUNCTIONAL = "Server is not functional.";

/**
 * Heading::manualCheckStatus(): GetContainersStatus for the application, at once — the States of its containers (no
 * preview's) read over SSH and its status set from them as the aggregator does (containers-status.ts). Coolify's job
 * reads every resource of the server; the server's other resources wait for the status job (DP6). Null when the
 * application is not the org's.
 */
export async function checkApplicationStatus(deps: Pick<DeploymentJobDeps, "db" | "executorFetch" | "secret">, orgId: string, uuid: string): Promise<{ error: string } | { status: string } | null> {
  const full: DeploymentJobDeps = { ...deps, dispatch: async () => undefined };
  const application = await inOrg(full, orgId, (tx) => findDeploymentApplicationByUuid(tx, uuid));
  if (!application) return null;
  if (!serverIsFunctional(application)) return { error: SERVER_NOT_FUNCTIONAL };
  let output: string | null;
  // DP-183: a Swarm server's services (Server::getContainers()'s Swarm branch).
  const swarm = application.server_is_swarm_manager === true || application.server_is_swarm_worker === true;
  try {
    // DP-137: every container of the application, a Compose application's services aggregated as Coolify does.
    output = await (await remoteOf(full, orgId, application))([applicationContainersScript(application.uuid, swarm)]);
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const changes = applicationStatusChanges(output ?? "", application, new Date(), swarm);
  if (changes) await inOrg(full, orgId, (tx) => updateApplicationDeploymentState(tx, application.id, changes));
  return { status: changes?.status ?? application.status };
}
