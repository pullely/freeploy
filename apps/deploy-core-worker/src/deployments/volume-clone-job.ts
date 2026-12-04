// Derived from coollabsio/coolify@91b7e3e:app/Jobs/VolumeCloneJob.php (cloneLocalVolume, cloneRemoteVolume,
// sourceVolumeConfiguration, createTargetVolumeCommand, composeVolumeLabels, isBindVolume,
// rememberTargetVolumeWithoutDriverOptions), app/Traits/StagesCloneArchives.php (createCloneArchiveDirectory,
// removeCloneArchiveDirectory) and app/Actions/Shared/CloneVolumeDataWithSourceStopped.php (handle, stopSource,
// runningContainers, startSource, recoverSource, recoverFromFailedStop) (Apache-2.0), modified.
//
// DP-173: copying a clone's volume data — what CloneVolumeDataWithSourceStopped queues after a clone with
// "Clone volume data" (ResourceOperations::cloneTo(), CloneMe::clone(), clone_service()) — as one instance of the
// deployment Workflow (DEPLOYMENT_WORKFLOW, workflow.ts), told apart by `volumeClone`. A running source is stopped
// first (its stop job's steps), each volume is copied, and the source is started again (a deployment for an
// application, its start job's steps for a database or a service), also when a copy fails; a failure is the team's
// GeneralNotification with Coolify's sentences.
//
// The copy on one server is VolumeCloneJob::cloneLocalVolume(): `docker volume create` with the source's driver and
// options (a bind volume becomes an empty local one, not copied) and `cp -a` in an alpine container. Across servers,
// Coolify's host downloads the archive with scp and uploads it to the target; here the Workflow is that intermediate
// step: the source archives the volume (`tar czf`) into its clone directory, the archive is read in 4 MiB pieces
// (`dd … | base64`) and each piece written to the target's clone directory (the executor's upload, appended), a few
// pieces per Workflow step so that no step holds more than 64 MiB, then the target checks the archive's sha256 and
// extracts it into the new volume. Both clone directories are removed whatever happened.
//
// Not Coolify's: a non-root server's private clone directory (mktemp under /var/tmp with chown) is not ported — the
// commands run as the server's user, as in the other SSH paths; an application stopped only in part is not
// redeployed and a service's stopped containers are not started on their own: the notification says it still runs.
// No step answers a secret: the steps load the server connections themselves and answer sizes, paths and errors.
import { withOrg } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, uploadFile, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { dockerPsByOwnerCommands } from "../helpers/docker.js";
import { remove_iip } from "../helpers/remote-process.js";
import { escapeshellarg } from "./php.js";
import type { DeploymentJobDeps, DeploymentSteps } from "./job.js";
import { loadServerConnection } from "./sql.js";
import { runResourceJob } from "./resource-jobs.js";
import { runApplicationJob } from "./application-jobs.js";
import { queueDeployment } from "./service.js";
import { deploymentServiceContext } from "../handlers/deployments.js";
import type { VolumeCloneItem, VolumeCloneJobParams, VolumeClonePlan, VolumeCloneSourceKind } from "./volume-clone-plan.js";

export * from "./volume-clone-plan.js";

// ── VolumeCloneJob's commands ───────────────────────────────────────────────

export interface VolumeConfiguration {
  driver: string;
  options: Record<string, string>;
}

/** sourceVolumeConfiguration()'s command: the volume's inspection, or [] when there is none. */
export const volumeInspectCommand = (volume: string): string => `docker volume inspect ${escapeshellarg(volume)} 2>/dev/null || echo '[]'`;

/** sourceVolumeConfiguration(): the driver ("local" by default) and the scalar options with a key. */
export function volumeConfigurationFrom(output: string | null): VolumeConfiguration {
  let inspected: unknown;
  try {
    inspected = JSON.parse(String(output ?? ""));
  } catch {
    inspected = null;
  }
  const first = Array.isArray(inspected) && inspected[0] !== null && typeof inspected[0] === "object" && !Array.isArray(inspected[0]) ? (inspected[0] as Record<string, unknown>) : {};
  const driver = first.Driver;
  const options: Record<string, string> = {};
  const raw = first.Options;
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (key !== "" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) options[key] = typeof value === "boolean" ? (value ? "1" : "") : String(value);
    }
  }
  return { driver: typeof driver === "string" && driver !== "" ? driver : "local", options };
}

/** isBindVolume(): a local volume with `type: none` and `o: bind` is a host folder. */
export const isBindVolume = (c: VolumeConfiguration): boolean =>
  c.driver === "local" && c.options.type === "none" && (c.options.o ?? "").split(",").map((o) => o.trim()).includes("bind");

/** composeVolumeLabels(): Compose's project and volume labels, so `docker compose up` does not warn. */
export function composeVolumeLabels(project: string | null, targetVolume: string): Record<string, string> {
  if (project === null || project.trim() === "") return {};
  return { "com.docker.compose.project": project, "com.docker.compose.volume": targetVolume };
}

/** createTargetVolumeCommand(): one `sh -c` line with the driver, its options and Compose's labels. */
export function createTargetVolumeCommand(configuration: VolumeConfiguration, targetVolume: string, project: string | null): string {
  let command = "docker volume create";
  if (configuration.driver !== "local") command += ` --driver ${escapeshellarg(configuration.driver)}`;
  for (const [key, value] of Object.entries(configuration.options)) command += ` --opt ${escapeshellarg(`${key}=${value}`)}`;
  for (const [key, value] of Object.entries(composeVolumeLabels(project, targetVolume))) command += ` --label ${escapeshellarg(`${key}=${value}`)}`;
  command += ` ${escapeshellarg(targetVolume)}`;
  return `sh -c ${escapeshellarg(command)}`;
}

/** cloneLocalVolume()'s copy. */
export const localCopyCommand = (source: string, target: string): string =>
  `docker run --rm -v ${escapeshellarg(source)}:/source -v ${escapeshellarg(target)}:/target alpine sh -c 'cp -a /source/. /target/'`;

/** StagesCloneArchives::$cloneDir */
export const CLONE_DIR = "/data/coolify/clone";
/** createCloneArchiveDirectory() for root: the directory and its commands. */
export const cloneArchiveDirectory = (name: string): { directory: string; commands: string[] } => {
  const directory = `${CLONE_DIR}/${name}`;
  return { directory, commands: [`mkdir -p ${escapeshellarg(directory)}`, `chmod 777 ${escapeshellarg(directory)}`] };
};
export const removeCloneDirectoryCommand = (directory: string): string => `rm -rf ${escapeshellarg(directory)}`;
export const ARCHIVE = "volume-data.tar.gz";
/** cloneRemoteVolume(): the source volume archived into the clone directory. */
export const archiveCommand = (source: string, directory: string): string =>
  `docker run --rm -v ${escapeshellarg(source)}:/source -v ${escapeshellarg(directory)}:/clone alpine sh -c 'cd /source && tar czf /clone/${ARCHIVE} .'`;
/** cloneRemoteVolume(): the archive extracted into the target volume. */
export const extractCommand = (target: string, directory: string): string =>
  `docker run --rm -v ${escapeshellarg(target)}:/target -v ${escapeshellarg(directory)}:/clone alpine sh -c 'cd /target && tar xzf /clone/${ARCHIVE}'`;

/** The size of a piece the Workflow carries from the source to the target, and how many one step carries. */
export const PIECE_BYTES = 4 * 1024 * 1024;
export const PIECES_PER_STEP = 16;
/** Freeploy's: the archive's size and sha256 on a server. */
export const archiveFactsCommand = (directory: string): string => {
  const file = escapeshellarg(`${directory}/${ARCHIVE}`);
  return `stat -c %s ${file} && sha256sum ${file} | cut -d' ' -f1`;
};
/** Freeploy's: one piece of the archive, base64 on one line. */
export const readPieceCommand = (directory: string, piece: number): string =>
  `dd if=${escapeshellarg(`${directory}/${ARCHIVE}`)} bs=${PIECE_BYTES} skip=${piece} count=1 2>/dev/null | base64 -w0`;
/** Freeploy's: an uploaded piece appended to the archive on the target. */
export const appendPieceCommand = (directory: string): string =>
  `cat ${escapeshellarg(`${directory}/piece`)} >> ${escapeshellarg(`${directory}/${ARCHIVE}`)} && rm -f ${escapeshellarg(`${directory}/piece`)}`;

/** CloneVolumeDataWithSourceStopped::runningContainers(): the names of the source's running containers. */
export function runningContainersCommands(kind: VolumeCloneSourceKind, uuid: string): string[] {
  return dockerPsByOwnerCommands(kind, uuid, kind === "application" ? ["label=coolify.pullRequestId=0"] : [], "{{.Names}}", false);
}

// ── the notifications' sentences ────────────────────────────────────────────

export const VOLUME_CLONE_MESSAGES = {
  copyFailed: (name: string) => `Copying the volume data of '${name}' to its clone failed. The clone may have no or partial data.`,
  startedAgain: (name: string) => ` Freeploy started '${name}' again.`,
  couldNotStart: (name: string) => ` Freeploy could not start '${name}' again. Start it manually.`,
  stopFailed: (name: string) => `Freeploy did not copy the volume data of '${name}' to its clone, because stopping '${name}' failed. The clone has no copied data.`,
  stillRunning: (name: string) => ` '${name}' is still running.`,
  stillRunningContainers: (names: string[]) => `These containers still run: ${names.join(", ")}`,
  rowsMissing: "The clone's volumes were not found.",
  checksum: "The copied archive does not match the source's.",
} as const;

// ── the job ─────────────────────────────────────────────────────────────────

/** What the job answers: the error that stopped it, if one did. */
export interface VolumeCloneJobResult {
  error: string | null;
}

/** What a volume clone reaches: a deployment job's dependencies. */
export type VolumeCloneJobDeps = DeploymentJobDeps;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function inOrg<T>(deps: VolumeCloneJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** One server's SSH session, loaded in the step that uses it. */
interface Session {
  fetch: ExecutorFetch;
  conn: ExecutorConn;
}

async function session(deps: VolumeCloneJobDeps, orgId: string, serverId: string): Promise<Session> {
  const loaded = await inOrg(deps, orgId, (tx) => loadServerConnection(tx, orgId, deps.secret, serverId));
  if (!loaded) throw new Error("The server has no private key.");
  return { fetch: deps.executorFetch(loaded.serverUuid), conn: loaded.conn };
}

const run = async (s: Session, commands: string[], throwError = true): Promise<string | null> => (await instantRemoteProcess(s.fetch, s.conn, commands, { throwError, timeout: 3600 })).output;

/** rememberTargetVolumeWithoutDriverOptions(): a plain local target gets the name-only Compose declaration. */
async function rememberWithoutDriverOptions(deps: VolumeCloneJobDeps, orgId: string, target: string, configuration: VolumeConfiguration): Promise<void> {
  if (configuration.driver !== "local" || Object.keys(configuration.options).length > 0) return;
  await inOrg(deps, orgId, (tx) =>
    tx.execute("UPDATE deploy.local_persistent_volumes SET ignores_compose_driver_options = true, updated_at = now() WHERE name = $1 AND ignores_compose_driver_options = false", [target]),
  );
}

const sameServer = (plan: VolumeClonePlan, item: VolumeCloneItem): boolean => item.targetServerId === plan.source.serverId;

/** The steps of one volume: cloneLocalVolume(), or cloneRemoteVolume() through the Workflow. */
async function copyVolume(steps: DeploymentSteps, deps: VolumeCloneJobDeps, orgId: string, plan: VolumeClonePlan, item: VolumeCloneItem, n: number): Promise<void> {
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => JSON.parse(await steps.do(`volume ${n} ${name}`, async () => JSON.stringify((await fn()) ?? null))) as T;
  // A step that fails is answered as its error, so the job can recover the source; the error is thrown after.
  const guarded = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    const answer = await step(name, async () => {
      try {
        return { ok: true as const, value: await fn() };
      } catch (e) {
        return { ok: false as const, error: message(e) };
      }
    });
    if (!answer.ok) throw new Error(answer.error);
    return answer.value;
  };

  if (sameServer(plan, item)) {
    // Same-name local copy is a no-op (only the network destination changes).
    if (item.source === item.target) return;
    await guarded("copy", async () => {
      const s = await session(deps, orgId, plan.source.serverId);
      const configuration = volumeConfigurationFrom(await run(s, [volumeInspectCommand(item.source)]));
      if (isBindVolume(configuration)) {
        const local = { driver: "local", options: {} };
        await run(s, [createTargetVolumeCommand(local, item.target, item.project)]);
        await rememberWithoutDriverOptions(deps, orgId, item.target, local);
        return null;
      }
      await run(s, [createTargetVolumeCommand(configuration, item.target, item.project), localCopyCommand(item.source, item.target)]);
      await rememberWithoutDriverOptions(deps, orgId, item.target, configuration);
      return null;
    });
    return;
  }

  const sourceDir = cloneArchiveDirectory(item.source);
  const targetDir = cloneArchiveDirectory(item.target);
  try {
    const prepared = await guarded("archive", async () => {
      const s = await session(deps, orgId, plan.source.serverId);
      const configuration = volumeConfigurationFrom(await run(s, [volumeInspectCommand(item.source)]));
      if (isBindVolume(configuration)) return { bind: true as const, configuration, size: 0, sha256: "" };
      await run(s, sourceDir.commands);
      await run(s, [archiveCommand(item.source, sourceDir.directory)]);
      const [size = "0", sha256 = ""] = String(await run(s, [archiveFactsCommand(sourceDir.directory)])).split("\n").map((l) => l.trim());
      const t = await session(deps, orgId, item.targetServerId);
      await run(t, [...targetDir.commands, `rm -f ${escapeshellarg(`${targetDir.directory}/${ARCHIVE}`)}`]);
      return { bind: false as const, configuration, size: Number(size), sha256 };
    });
    if (prepared.bind) {
      await guarded("create", async () => {
        const local = { driver: "local", options: {} };
        await run(await session(deps, orgId, item.targetServerId), [createTargetVolumeCommand(local, item.target, item.project)]);
        await rememberWithoutDriverOptions(deps, orgId, item.target, local);
        return null;
      });
      return;
    }
    const pieces = Math.ceil(prepared.size / PIECE_BYTES);
    for (let first = 0, batch = 1; first < pieces; first += PIECES_PER_STEP, batch++) {
      await guarded(`transfer ${batch}`, async () => {
        const s = await session(deps, orgId, plan.source.serverId);
        const t = await session(deps, orgId, item.targetServerId);
        for (let piece = first; piece < Math.min(first + PIECES_PER_STEP, pieces); piece++) {
          const encoded = (await run(s, [readPieceCommand(sourceDir.directory, piece)])) ?? "";
          const binary = atob(encoded);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          await uploadFile(t.fetch, t.conn, `${targetDir.directory}/piece`, bytes, "0600");
          await run(t, [appendPieceCommand(targetDir.directory)]);
        }
        return null;
      });
    }
    await guarded("extract", async () => {
      const t = await session(deps, orgId, item.targetServerId);
      const [, sha256 = ""] = String(await run(t, [archiveFactsCommand(targetDir.directory)])).split("\n").map((l) => l.trim());
      if (sha256 !== prepared.sha256) throw new Error(VOLUME_CLONE_MESSAGES.checksum);
      await run(t, [createTargetVolumeCommand(prepared.configuration, item.target, item.project), extractCommand(item.target, targetDir.directory)]);
      await rememberWithoutDriverOptions(deps, orgId, item.target, prepared.configuration);
      return null;
    });
  } finally {
    // removeCloneArchiveDirectory() on both servers, whatever happened.
    await step("cleanup", async () => {
      for (const [serverId, directory] of [[plan.source.serverId, sourceDir.directory], [item.targetServerId, targetDir.directory]] as const) {
        try {
          await run(await session(deps, orgId, serverId), [removeCloneDirectoryCommand(directory)], false);
        } catch {
          // Log::warning(): a directory left behind does not fail the copy.
        }
      }
      return null;
    });
  }
}

/** The source's running containers on its server (none on Swarm, which is not checked); throws what SSH throws. */
async function runningContainers(deps: VolumeCloneJobDeps, orgId: string, plan: VolumeClonePlan): Promise<string[]> {
  const swarm = await inOrg(deps, orgId, async (tx) => {
    const r = await tx.execute<{ swarm: boolean }>("SELECT (is_swarm_manager OR is_swarm_worker) AS swarm FROM deploy.server_settings WHERE server_id = $1", [plan.source.serverId]);
    return r.rows[0]?.swarm === true;
  });
  if (swarm) return [];
  const output = await run(await session(deps, orgId, plan.source.serverId), runningContainersCommands(plan.source.kind, plan.source.uuid));
  return [...new Set(String(output ?? "").split("\n").map((n) => n.trim()).filter(Boolean))];
}

/** stopSource(): the source's stop job, then no container of it may still run. Answers the error, or null. */
async function stopSource(steps: DeploymentSteps, deps: VolumeCloneJobDeps, orgId: string, plan: VolumeClonePlan): Promise<string | null> {
  const { source } = plan;
  const stopped =
    source.kind === "application"
      ? await runApplicationJob(steps, deps, { orgId, job: "stop", applicationId: source.id, dockerCleanup: false })
      : source.kind === "database"
        ? await runResourceJob(steps, deps, { orgId, resource: "database", job: "stop", uuid: source.uuid, dockerCleanup: false })
        : await runResourceJob(steps, deps, { orgId, resource: "service", job: "stop", uuid: source.uuid, pullLatestImages: false, dockerCleanup: false });
  if (stopped.error) return stopped.error;
  return JSON.parse(
    await steps.do("volume clone check stopped", async () => {
      try {
        const running = await runningContainers(deps, orgId, plan);
        return JSON.stringify(running.length ? VOLUME_CLONE_MESSAGES.stillRunningContainers(running) : null);
      } catch (e) {
        return JSON.stringify(`Could not check that the containers stopped: ${message(e)}`);
      }
    }),
  ) as string | null;
}

/** startSource(): a deployment of the application, or the database's or the service's start job. Throws when it cannot. */
async function startSource(steps: DeploymentSteps, deps: VolumeCloneJobDeps, orgId: string, plan: VolumeClonePlan, label: string): Promise<void> {
  const { source } = plan;
  if (source.kind === "application") {
    const error = JSON.parse(
      await steps.do(`volume clone ${label} deploy`, async () => {
        try {
          // queue_application_deployment(no_questions_asked: true) and its job.
          const outcome = await inOrg(deps, orgId, (tx) => queueDeployment(deploymentServiceContext(tx, orgId, { DEPLOY_ENCRYPTION_KEY: deps.secret ?? "" }), source.uuid, { noQuestionsAsked: true }));
          if (outcome?.status === "queued" && outcome.dispatch) await deps.dispatch({ orgId, deploymentUuid: outcome.dispatch.deployment_uuid });
          return JSON.stringify(null);
        } catch (e) {
          return JSON.stringify(message(e));
        }
      }),
    ) as string | null;
    if (error) throw new Error(error);
    return;
  }
  const started =
    source.kind === "database"
      ? await runResourceJob(steps, deps, { orgId, resource: "database", job: "start", uuid: source.uuid, dockerCleanup: false })
      : await runResourceJob(steps, deps, { orgId, resource: "service", job: "start", uuid: source.uuid, pullLatestImages: false, dockerCleanup: false });
  if (started.error) throw new Error(started.error);
}

async function notify(deps: VolumeCloneJobDeps, orgId: string, text: string): Promise<void> {
  await deps.notify?.(orgId, { class: "GeneralNotification", input: { message: text, success: false } }).catch(() => undefined);
}

/** CloneVolumeDataWithSourceStopped's chain: stop, every copy, start — and its catch(). */
export async function runVolumeCloneJob(steps: DeploymentSteps, deps: VolumeCloneJobDeps, params: VolumeCloneJobParams): Promise<VolumeCloneJobResult> {
  const { orgId, volumeClone: plan } = params;
  const { name } = plan.source;
  if (plan.volumes.length === 0) return { error: null };

  // The jobs load the clone's volume rows: they must exist (the request's transaction may still be committing).
  for (let n = 1; ; n++) {
    const found = JSON.parse(
      await steps.do(`volume clone rows ${n}`, async () =>
        JSON.stringify(
          await inOrg(deps, orgId, async (tx) => {
            const r = await tx.execute<{ count: number | string }>("SELECT count(*) AS count FROM deploy.local_persistent_volumes WHERE name = ANY($1::text[])", [plan.volumes.map((v) => v.target)]);
            return Number(r.rows[0]?.count ?? 0) > 0;
          }),
        ),
      ),
    ) as boolean;
    if (found) break;
    if (n >= 6) return { error: VOLUME_CLONE_MESSAGES.rowsMissing };
    await steps.sleep(`volume clone rows wait ${n}`, 5);
  }

  if (plan.source.wasRunning) {
    const stopError = await stopSource(steps, deps, orgId, plan);
    if (stopError !== null) {
      // recoverFromFailedStop(): nothing was copied; a source that is fully down is started again.
      let text = VOLUME_CLONE_MESSAGES.stopFailed(name);
      const stillRunning = JSON.parse(
        await steps.do("volume clone still running", async () => {
          try {
            return JSON.stringify((await runningContainers(deps, orgId, plan)).length > 0);
          } catch {
            return JSON.stringify(false);
          }
        }),
      ) as boolean;
      if (stillRunning) text += VOLUME_CLONE_MESSAGES.stillRunning(name);
      else {
        try {
          await startSource(steps, deps, orgId, plan, "restart");
          text += VOLUME_CLONE_MESSAGES.startedAgain(name);
        } catch {
          text += VOLUME_CLONE_MESSAGES.couldNotStart(name);
        }
      }
      await notify(deps, orgId, `${text} Error: ${remove_iip(stopError)}`);
      return { error: stopError };
    }
  }

  try {
    for (const [i, item] of plan.volumes.entries()) await copyVolume(steps, deps, orgId, plan, item, i + 1);
  } catch (e) {
    // recoverSource(): the source started again when it ran, and the team told.
    let text = VOLUME_CLONE_MESSAGES.copyFailed(name);
    if (plan.source.wasRunning) {
      try {
        await startSource(steps, deps, orgId, plan, "recover");
        text += VOLUME_CLONE_MESSAGES.startedAgain(name);
      } catch {
        text += VOLUME_CLONE_MESSAGES.couldNotStart(name);
      }
    }
    await notify(deps, orgId, `${text} Error: ${remove_iip(message(e))}`);
    return { error: message(e) };
  }
  if (plan.source.wasRunning) {
    try {
      await startSource(steps, deps, orgId, plan, "start");
    } catch (e) {
      // A failed start is the chain's failure too. Coolify's catch() starts the source once more; a Workflow step
      // of the same name answers what it answered, so the start is not tried again here.
      await notify(deps, orgId, `${VOLUME_CLONE_MESSAGES.copyFailed(name)}${VOLUME_CLONE_MESSAGES.couldNotStart(name)} Error: ${remove_iip(message(e))}`);
      return { error: message(e) };
    }
  }
  return { error: null };
}
