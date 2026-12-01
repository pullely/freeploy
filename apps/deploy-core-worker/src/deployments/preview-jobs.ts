// Derived from coollabsio/coolify@91b7e3e:app/Actions/Application/CleanupPreviewDeployment.php (handle,
// cancelActiveDeployments, killHelperContainer, stopRunningContainers), app/Jobs/DeleteResourceJob.php
// (deleteApplicationPreview, deleteApplicationPreviewLocally, stopPreviewContainers), app/Models/ApplicationPreview.php
// (the forceDeleting hook of an application that is no Compose one), app/Livewire/Project/Application/Previews.php (stop,
// stopContainers) and bootstrap/helpers/docker.php (getCurrentApplicationContainerStatus) (Apache-2.0), modified.
//
// DP-143: what a preview leaves on its server, removed. A closed pull request (the webhook's CleanupPreviewDeployment) and
// the Previews page's Delete (DeleteResourceJob for the preview) are one job of the deployment Workflow ("cleanup-preview",
// as application-jobs.ts's are): the pull request's active deployments cancelled (their helper containers removed, and
// what they blocked started), its containers stopped and removed, its folder on the server and its volumes removed, then
// its rows. Stop (Previews::stop) runs at once, as Coolify's does: its containers stopped and removed.
import { appendDeploymentLog, cancelActivePullRequestDeployments, deleteApplicationPreview, findDeploymentApplicationById, listApplicationPersistentStorages, startNextQueuedDeployments, updateApplicationPreview, withOrg } from "@saas/db/deploy";
import type { DeployDeploymentApplicationRow, DeployDeploymentRow, DeployPersistentStorageRow } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { instantRemoteProcess } from "../executor.js";
import { currentApplicationContainers, serverIsFunctional, type InstantRemote } from "../applications/stop.js";
import { APPLICATION_CONFIGURATION_DIR } from "../applications/storage-paths.js";
import { dockerStopCommand } from "../helpers/docker.js";
import { stopGracePeriodSeconds } from "./compose.js";
import type { DeploymentJobDeps, DeploymentSteps, DeploymentWorkflowParams } from "./job.js";
import { buildLogEntry } from "./logs.js";
import { escapeshellarg } from "./php.js";
import { loadServerConnection } from "./sql.js";
import { NO_PRIVATE_KEY } from "./application-jobs.js";

/** The Workflow parameters of a preview's cleanup. */
export interface PreviewJobParams {
  orgId: string;
  job: "cleanup-preview";
  applicationId: string;
  pullRequestId: number;
  /** The preview's row; null when there is none (a closed pull request whose preview is gone). */
  previewId: string | null;
  /** CleanupPreviewDeployment (a closed pull request): the containers are removed at once, before DeleteResourceJob's stop. */
  closed: boolean;
}

export const isPreviewJob = (params: Readonly<object>): params is PreviewJobParams => "job" in params && (params as { job?: unknown }).job === "cleanup-preview";

export const previewJobInstanceId = (applicationUuid: string, pullRequestId: number, now: Date = new Date()): string => `cleanup-preview-${applicationUuid}-${pullRequestId}-${now.getTime().toString(36)}`;

/** DeleteResourceJob's and CleanupPreviewDeployment's log line of a cancelled deployment. */
export const PULL_REQUEST_CLOSED_LINE = "Deployment cancelled: Pull request closed.";

/** Previews::stop()'s toast. */
export const PREVIEW_STOPPED_MESSAGE = "Preview Deployment stopped.";

type Container = Record<string, unknown>;
const nameOf = (c: Container): string | null => (typeof c.Names === "string" && c.Names !== "" ? c.Names : null);

/** Previews::stopContainers(): each of the preview's containers stopped and removed, errors ignored. */
export async function stopPreviewContainers(remote: InstantRemote, application: Pick<DeployDeploymentApplicationRow, "uuid" | "stop_grace_period" | "server_docker_version">, pullRequestId: number): Promise<void> {
  const containers = await currentApplicationContainers(remote, application.uuid, false, pullRequestId);
  const timeout = stopGracePeriodSeconds(application.stop_grace_period);
  for (const name of containers.map(nameOf).filter((n): n is string => n !== null)) {
    await remote([dockerStopCommand(timeout, name, application.server_docker_version), `docker rm -f ${name}`], false);
  }
}

/** DeleteResourceJob::stopPreviewContainers(): all of them in one stop and one removal, errors ignored. */
async function stopAndRemoveAll(remote: InstantRemote, application: Pick<DeployDeploymentApplicationRow, "server_docker_version">, names: string[]): Promise<void> {
  if (names.length === 0) return;
  const list = names.map((n) => escapeshellarg(n.split("/").join(""))).join(" ");
  await remote([dockerStopCommand(30, list, application.server_docker_version), `docker rm -f ${list}`], false);
}

/** What a preview's cleanup does on its server, in Coolify's order. Answers the log lines of the cancelled deployments. */
export async function cleanupPreviewOnServer(
  remote: InstantRemote,
  application: Pick<DeployDeploymentApplicationRow, "uuid" | "server_docker_version">,
  input: { pullRequestId: number; cancelledDeploymentUuids: string[]; closed: boolean; storages: DeployPersistentStorageRow[] },
): Promise<Record<string, string>> {
  const lines: Record<string, string> = {};
  const pr = input.pullRequestId;
  // The helper container of each cancelled deployment.
  for (const uuid of input.cancelledDeploymentUuids) {
    const escaped = escapeshellarg(uuid);
    try {
      const exists = await remote([`docker ps -a --filter name=${escaped} --format '{{.Names}}'`]);
      if (exists !== null && exists.trim() !== "") {
        await remote([`docker rm -f ${escaped}`]);
        lines[uuid] = "Deployment container stopped.";
      } else lines[uuid] = "Helper container not yet started. Deployment will be cancelled when job checks status.";
    } catch {
      // Silently handle - container may already be gone
    }
  }
  // CleanupPreviewDeployment::stopRunningContainers(): removed at once.
  if (input.closed) {
    try {
      for (const name of (await currentApplicationContainers(remote, application.uuid, false, pr)).map(nameOf).filter((n): n is string => n !== null)) {
        await remote([`docker rm -f ${escapeshellarg(name)}`]);
      }
    } catch {
      // A warning in Coolify's log.
    }
  }
  // DeleteResourceJob: the containers stopped and removed, then the preview's folder.
  try {
    const names = (await currentApplicationContainers(remote, application.uuid, false, pr)).map(nameOf).filter((n): n is string => n !== null);
    await stopAndRemoveAll(remote, application, names);
  } catch {
    // Log the error but don't fail the job
  }
  const workdir = `${APPLICATION_CONFIGURATION_DIR}/${application.uuid}`;
  await remote([`rm -rf ${escapeshellarg(`${workdir}-pr-${pr}`)}`, `rm -f ${escapeshellarg(`${workdir}/docker-compose-pr-${pr}.yaml`)}`], false).catch(() => null);
  // The forceDeleting hook: the preview's own volumes.
  for (const storage of input.storages.filter((s) => (s.host_path === null || s.host_path === "") && s.is_preview_suffix_enabled !== false)) {
    try {
      await remote([`docker volume rm -f ${escapeshellarg(`${storage.name}-pr-${pr}`)}`]);
    } catch (e) {
      if (!/\bvolume\b.*\bnot found\b/i.test(e instanceof Error ? e.message : String(e))) throw e;
    }
  }
  return lines;
}

async function inOrg<T>(deps: DeploymentJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** instant_remote_process() over the application's server; a server without a key fails as a closed connection. */
export async function previewRemote(deps: Pick<DeploymentJobDeps, "db" | "executorFetch" | "secret">, orgId: string, application: DeployDeploymentApplicationRow): Promise<InstantRemote> {
  const connection = application.server_id === null ? null : await inOrg(deps as DeploymentJobDeps, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, application.server_id!));
  if (!connection) {
    return async (_commands, throwError = true) => {
      if (throwError) throw new Error(NO_PRIVATE_KEY);
      return null;
    };
  }
  const fetcher = deps.executorFetch(connection.serverUuid);
  return async (commands, throwError = true) => (await instantRemoteProcess(fetcher, connection.conn, commands, { throwError })).output;
}

/** The cleanup of one preview, each part a step of the Workflow. */
export async function runPreviewJob(steps: DeploymentSteps, deps: DeploymentJobDeps, params: PreviewJobParams): Promise<{ error: string | null }> {
  const { orgId, pullRequestId } = params;
  const now = () => deps.now?.() ?? new Date();
  const cancelled = JSON.parse(
    await steps.do("cancel deployments", async () => {
      const application = await inOrg(deps, orgId, (tx) => findDeploymentApplicationById(tx, params.applicationId, true));
      // CleanupPreviewDeployment does nothing on a server that is not functional (DeleteResourceJob goes on).
      if (!application || (params.closed && !serverIsFunctional(application))) return JSON.stringify({ skip: params.closed, uuids: [] });
      const rows = await inOrg(deps, orgId, async (tx) => {
        const list = await cancelActivePullRequestDeployments(tx, params.applicationId, pullRequestId);
        for (const d of list) await appendDeploymentLog(tx, d.id, buildLogEntry({ message: PULL_REQUEST_CLOSED_LINE, type: "stderr" }, { known: [], locked: [] }, now(), true).entry);
        return list;
      });
      // next_after_cancel(): what the cancelled deployments blocked starts.
      const servers = [...new Set(rows.map((d) => d.server_id).filter((id) => id !== null).map(String))];
      const started: DeployDeploymentRow[] = [];
      for (const serverId of servers) started.push(...(await inOrg(deps, orgId, (tx) => startNextQueuedDeployments(tx, params.applicationId, serverId))));
      for (const d of started) await deps.dispatch({ orgId, deploymentUuid: d.deployment_uuid } satisfies DeploymentWorkflowParams);
      return JSON.stringify({ skip: false, uuids: rows.map((d) => ({ id: String(d.id), uuid: d.deployment_uuid })) });
    }),
  ) as { skip: boolean; uuids: Array<{ id: string; uuid: string }> };
  if (cancelled.skip) return { error: null };

  const cleaned = JSON.parse(
    await steps.do("cleanup on server", async () => {
      const application = await inOrg(deps, orgId, (tx) => findDeploymentApplicationById(tx, params.applicationId, true));
      if (!application || application.server_id === null) return JSON.stringify({ error: null });
      const storages = await inOrg(deps, orgId, (tx) => listApplicationPersistentStorages(tx, application.id));
      try {
        const lines = await cleanupPreviewOnServer(await previewRemote(deps, orgId, application), application, { pullRequestId, cancelledDeploymentUuids: cancelled.uuids.map((c) => c.uuid), closed: params.closed, storages });
        await inOrg(deps, orgId, async (tx) => {
          for (const c of cancelled.uuids) if (lines[c.uuid]) await appendDeploymentLog(tx, c.id, buildLogEntry({ message: lines[c.uuid]! }, { known: [], locked: [] }, now(), true).entry);
        });
        return JSON.stringify({ error: null });
      } catch (e) {
        return JSON.stringify({ error: e instanceof Error ? e.message : String(e) });
      }
    }),
  ) as { error: string | null };

  // forceDelete(): the preview's rows go, also when something on the server could not be removed.
  if (params.previewId !== null) await steps.do("delete rows", async () => JSON.stringify(await inOrg(deps, orgId, (tx) => deleteApplicationPreview(tx, params.previewId!))));
  return cleaned;
}

/** Previews::stop(): the preview's containers stopped and removed now, then its status. */
export async function stopPreview(deps: Pick<DeploymentJobDeps, "db" | "executorFetch" | "secret">, orgId: string, application: DeployDeploymentApplicationRow, previewId: string | number | null, pullRequestId: number): Promise<void> {
  await stopPreviewContainers(await previewRemote(deps, orgId, application), application, pullRequestId);
  if (previewId !== null) await inOrg(deps as DeploymentJobDeps, orgId, (tx) => updateApplicationPreview(tx, previewId, { status: "exited" }));
}

/** CleanupPreviewDeployment::dispatch() / DeleteResourceJob::dispatch($preview): an instance of the deployment Workflow. */
export async function dispatchPreviewJob(env: Pick<Env, "DEPLOYMENT_WORKFLOW">, applicationUuid: string, params: PreviewJobParams): Promise<void> {
  if (!env.DEPLOYMENT_WORKFLOW) throw new Error("the deployment Workflow is not bound to this Worker.");
  await env.DEPLOYMENT_WORKFLOW.create({ id: previewJobInstanceId(applicationUuid, params.pullRequestId), params });
}
