// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/CleanupDocker.php, app/Jobs/DockerCleanupJob.php,
// app/Jobs/ScheduledJobManager.php (processDockerCleanups, processDockerCleanup, getDockerCleanupSkipReason),
// app/Models/Server.php (getDiskUsage, isFunctional), app/Livewire/Server/DockerCleanup.php (manualCleanup),
// app/Http/Controllers/Api/ServerDockerCleanupController.php (run) and bootstrap/helpers/docker.php
// (railpackBuilderLockedScript, railpackBuilderBootstrapScript, railpackBuildxMetadataVolume,
// railpackBuilderHelperCommand) (Apache-2.0), modified.
//
// DP-146: a server's Docker cleanup — Coolify's CleanupDocker and DockerCleanupJob — as a "cleanup" instance of the
// server's Workflow (SERVER_INSTALL_WORKFLOW, servers/install-workflow.ts). Three ways start one:
//
//   - the schedule: the 2-minute cron finds the servers whose docker_cleanup_frequency is due in their timezone
//     (the same due check as the database backups) and starts one DockerCleanupJob per server and occurrence;
//   - Cleanup now (the console's Docker Cleanup page, /api/v1's POST /servers/{uuid}/docker-cleanup/run): a manual
//     DockerCleanupJob, which also prunes the build cache while a deployment runs;
//   - a stop with its Docker cleanup (CleanupDocker::dispatchAfterStop, after StopApplication / StopDatabase /
//     StopService): CleanupDocker alone, 60 seconds later, only when the disk usage is at the server's threshold, and
//     not when a cleanup finished in the last hour. It writes no execution.
//
// A DockerCleanupJob writes its execution (docker_cleanup_executions: status, message, the cleanup log) and sends
// DockerCleanupSuccess, or DockerCleanupFailed (once a day while it keeps failing), and ScheduledJobRecovered when a
// failed cleanup works again. Every command is Coolify's (goldens: fixtures/docker-cleanup).
import {
  activeServerDeployment,
  claimNotificationThrottle,
  cleanupServerApplications,
  deployingApplicationIds,
  dockerCleanupFinishedWithin,
  findCleanupServer,
  insertDockerCleanupExecution,
  releaseNotificationThrottle,
  updateDockerCleanupExecution,
  withOrg,
  type CleanupApplicationRow,
  type CleanupServerRow,
} from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { instantRemoteProcess, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { escapeshellarg } from "../deployments/php.js";
import { DEFAULT_ENGINE_CONFIG } from "../deployments/engine.js";
import { loadServerConnection } from "../deployments/sql.js";
import { remove_iip } from "../helpers/remote-process.js";
import { newPublicId } from "../helpers/names.js";
import { buildNotification, type NotificationInput } from "../notifications/payloads.js";
import type { PayloadContext } from "../notifications/messages.js";
import type { Channel, Notification } from "../notifications/notification.js";

/** CleanupDocker's constants. */
export const CLEANUP_JOB_TIMEOUT = 600;
export const REMOTE_COMMANDS_DEADLINE = 540;
export const QUEUED_DELAY = 60;
export const STOP_CLEANUP_COOLDOWN = 3600;
export const BUILD_CACHE_KEPT_LOG_COMMAND = "docker builder prune, docker buildx prune";
/** overlapLockExpiresAfter(): failInterruptedExecutions() fails running executions older than this. */
export const OVERLAP_LOCK_EXPIRES_AFTER = CLEANUP_JOB_TIMEOUT + 60;
const NOTIFICATION_FAILURE_INTERVAL_MINUTES = 24 * 60;
const SERVER_MORPH_CLASS = "App\\Models\\Server";
const DOCKER_CLEANUP_FAILED = "App\\Notifications\\Server\\DockerCleanupFailed";

export const DOCKER_CLEANUP_MESSAGES = {
  notFunctional: "Server is not functional (unreachable, unusable, or disabled)",
  interrupted: "Docker cleanup was interrupted: its worker stopped before the cleanup finished.",
  deadline: `Docker cleanup did not finish within ${REMOTE_COMMANDS_DEADLINE} seconds. The remaining cleanup commands were not run.`,
  started: "Manual cleanup job started. Depending on the amount of data, this might take a while.",
  failedPrefix: "Docker cleanup job failed with the following error: ",
  noDiskUsage: "Docker cleanup job executed successfully, but no disk usage could be determined.",
  noCleanupNeeded: (name: string) => `No cleanup needed for ${name}`,
} as const;

// ── commands (Coolify's, byte for byte) ─────────────────────────────────────

/** Server::getDiskUsage() */
export const DISK_USAGE_COMMAND = "df / --output=pcent | tr -cd 0-9";

/** preg_replace('/([.\\\\+*?\[\]^$(){}|])/', '\\\\$1', …): grep -E's special characters escaped. */
export const escapeEre = (s: string): string => s.replace(/([.\\+*?[\]^$(){}|])/g, "\\$1");

/** buildContainerPruneCommand() */
export function containerPruneCommand(): string {
  return (
    "docker ps -a --filter status=created --filter status=exited --filter status=dead --filter label=coolify.managed=true --format '{{.ID}} coolify.proxy={{.Label \"coolify.proxy\"}} coolify.type={{.Label \"coolify.type\"}}' | " +
    "grep -v -E 'coolify\\.proxy=true |coolify\\.type=(database|application|service)$' | " +
    "awk '{print $1}' | xargs -r docker rm"
  );
}

/** buildCoolifyImageCleanupCommand() */
export function coolifyImageCleanupCommand(helperVersion: string): string {
  return (
    "docker images --format '{{.Repository}}:{{.Tag}}' | " +
    "grep -E '(^|/)coollabsio/(coolify-helper|coolify-realtime|sentinel):' | " +
    `grep -v -E ':<none>$|(^|/)coollabsio/coolify-helper:${escapeEre(helperVersion)}$' | ` +
    "xargs -r docker rmi 2>/dev/null || true"
  );
}

/** buildImagePruneCommand() */
export function imagePruneCommand(applicationImageRepos: readonly string[], helperVersion: string): string {
  let grep = "grep -v '<none>'";
  if (applicationImageRepos.length > 0) grep += ` | grep -v -E ${escapeshellarg(`^(${applicationImageRepos.map(escapeEre).join("|")})[_:@].+`)}`;
  grep += ` | grep -v -E ${escapeshellarg(`(^|/)coollabsio/coolify-helper:${escapeEre(helperVersion)}$`)}`;
  return [
    "docker image prune -f",
    `docker images --digests --format '{{if eq .Tag "<none>"}}{{.Repository}}@{{.Digest}}{{else}}{{.Repository}}:{{.Tag}}{{end}}' | ${grep} | ` +
      `xargs -r -I {} sh -c 'docker inspect --format "{{index .Config.Labels \\"coolify.managed\\"}}" "{}" 2>/dev/null | grep -q true || docker rmi "{}" 2>/dev/null' || true`,
  ].join(" && ");
}

/** railpackBuilderLockedScript() */
const railpackBuilderLockedScript = (command: string): string =>
  "exec 9>/root/.docker/buildx/coolify-railpack.lock; if flock -s 9; then :; else exit $?; fi; " +
  `${command}; status=$?; ` +
  "if flock -n -x 9; then DOCKER_CONFIG=/root/.docker docker buildx stop coolify-railpack >/dev/null 2>&1; fi; " +
  "exit $status";

/** railpackBuilderBootstrapScript() */
const RAILPACK_BOOTSTRAP =
  "exec 8>/root/.docker/buildx/coolify-railpack-bootstrap.lock; flock -x 8; DOCKER_CONFIG=/root/.docker docker buildx inspect --bootstrap coolify-railpack >/dev/null 2>&1; flock -u 8";

/** The build cache prunes: `docker builder prune` and, in a helper, the Railpack builder's (railpackBuilderHelperCommand()). */
export function buildCachePruneCommands(helperImage: string): string[] {
  return [
    "docker builder prune -af",
    `docker run --rm -v $HOME/.docker/buildx:/root/.docker/buildx -v /var/run/docker.sock:/var/run/docker.sock ${helperImage} bash -c '${railpackBuilderLockedScript(`${RAILPACK_BOOTSTRAP}; docker buildx prune --builder coolify-railpack -af`)}' 2>/dev/null || true`,
  ];
}

/** imageRemovalCommands(): `docker rmi` of 100 images at a time. */
export function imageRemovalCommands(imageRefs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < imageRefs.length; i += 100) out.push(`docker rmi ${imageRefs.slice(i, i + 100).map(escapeshellarg).join(" ")} 2>/dev/null || true`);
  return out;
}

export const CONTAINER_IMAGES_COMMAND = "docker ps -a --format '{{.Names}}#{{.Image}}' 2>/dev/null || true";
export const SERVER_IMAGES_COMMAND = "docker images --format '{{.Repository}}#{{.Tag}}#{{.CreatedAt}}' 2>/dev/null || true";

interface ServerImage {
  repository: string;
  tag: string;
  createdAt: string;
  ref: string;
}

/**
 * cleanupApplicationImages()'s choice: of each application's repositories (the application's, or one per Docker
 * Compose service), the pr-* images, the regular images beyond the newest `docker_images_to_keep` not used by a
 * container, and the -build images of regular images that are not kept. Applications with a deployment are left.
 */
export function applicationImagesToDelete(applications: readonly CleanupApplicationRow[], containerLines: string | null, imageLines: string | null, deployingIds: readonly string[], disableRetention: boolean): string[] {
  const containerImages = new Set(
    (containerLines ?? "")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => (l.includes("#") ? l.slice(l.indexOf("#") + 1) : "")),
  );
  const serverImages: ServerImage[] = (imageLines ?? "")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [repository = "", tag = "", ...rest] = l.split("#");
      return { repository, tag, createdAt: rest.join("#"), ref: `${repository}:${tag}` };
    })
    .filter((i) => i.tag !== "" && i.tag !== "<none>");
  const toDelete: string[] = [];
  for (const application of applications) {
    if (deployingIds.includes(String(application.id))) continue;
    const keep = disableRetention ? 0 : (application.docker_images_to_keep ?? 2);
    const repository = application.docker_registry_image_name ?? application.uuid;
    const groups = new Map<string, ServerImage[]>();
    for (const image of serverImages) {
      if (!image.repository.startsWith(repository) || image.repository.slice(repository.length).includes("/")) continue;
      groups.set(image.repository, [...(groups.get(image.repository) ?? []), image]);
    }
    for (const images of groups.values()) {
      const currentTags = images.filter((i) => containerImages.has(i.ref)).map((i) => i.tag);
      const pr = images.filter((i) => i.tag.startsWith("pr-"));
      const build = images.filter((i) => !i.tag.startsWith("pr-") && i.tag.endsWith("-build"));
      // sortByDesc('created_at'): a stable sort of the text, newest first.
      const regular = images
        .filter((i) => !i.tag.startsWith("pr-") && !i.tag.endsWith("-build") && !currentTags.includes(i.tag))
        .map((i, index) => ({ i, index }))
        .sort((a, b) => (a.i.createdAt < b.i.createdAt ? 1 : a.i.createdAt > b.i.createdAt ? -1 : a.index - b.index))
        .map((x) => x.i);
      const keptTags = [...regular.slice(0, keep).map((i) => i.tag), ...currentTags];
      toDelete.push(...pr.map((i) => i.ref), ...regular.slice(keep).map((i) => i.ref), ...build.filter((i) => !keptTags.includes(i.tag.replace(/-build$/, ""))).map((i) => i.ref));
    }
  }
  return [...new Set(toDelete)];
}

// ── CleanupDocker::handle() ─────────────────────────────────────────────────

export interface CleanupLogEntry {
  command: string;
  output: string;
}

export interface CleanupOptions {
  deleteUnusedVolumes: boolean;
  deleteUnusedNetworks: boolean;
  onlyAboveThreshold: boolean;
  pruneBuildCacheDuringDeployment: boolean;
}

/** What CleanupDocker reads besides the server: its applications, and the deployments that hold the build cache. */
export interface CleanupWorld {
  server: Pick<CleanupServerRow, "docker_cleanup_threshold" | "disable_application_image_retention">;
  applications: CleanupApplicationRow[];
  /** deployingApplicationIds() — read after the server's images, as Coolify does. */
  deployingIds(): Promise<string[]>;
  /** activeDeployment() */
  activeDeployment(): Promise<{ deployment_uuid: string } | null>;
}

/** One remote command with a time budget, its output or null (instant_remote_process(…, throwError: false)). */
export type CleanupRemote = (command: string, timeout: number) => Promise<string | null>;

/** CleanupDocker::handle(): every command within REMOTE_COMMANDS_DEADLINE; a command's failure is ignored. */
export async function cleanupDocker(remote: CleanupRemote, world: CleanupWorld, options: CleanupOptions, helperVersion: string, helperImage: string, now: () => number = () => Date.now()): Promise<CleanupLogEntry[]> {
  const deadline = now() + REMOTE_COMMANDS_DEADLINE * 1000;
  const run = async (command: string): Promise<string | null> => {
    const remaining = Math.floor((deadline - now()) / 1000);
    if (remaining < 1) throw new Error(DOCKER_CLEANUP_MESSAGES.deadline);
    return remote(command, remaining);
  };
  if (options.onlyAboveThreshold) {
    const usage = await run(DISK_USAGE_COMMAND);
    if (usage !== null && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(usage) && Math.trunc(Number(usage)) < world.server.docker_cleanup_threshold) return [];
  }
  const log: CleanupLogEntry[] = [];
  const repos = [...new Set(world.applications.map((a) => a.docker_registry_image_name ?? a.uuid))];
  // cleanupApplicationImages()
  if (world.applications.length > 0) {
    const containers = await run(CONTAINER_IMAGES_COMMAND);
    const images = await run(SERVER_IMAGES_COMMAND);
    const deleting = applicationImagesToDelete(world.applications, containers, images, await world.deployingIds(), world.server.disable_application_image_retention);
    for (const command of imageRemovalCommands(deleting)) {
      const output = await run(command);
      log.push({ command, output: remove_iip(output ?? "Images removed or were in use") });
    }
  }
  const commands = [containerPruneCommand(), imagePruneCommand(repos, helperVersion)];
  const active = options.pruneBuildCacheDuringDeployment ? null : await world.activeDeployment();
  if (!active) commands.push(...buildCachePruneCommands(helperImage));
  else log.push({ command: BUILD_CACHE_KEPT_LOG_COMMAND, output: `Skipped: the build cache was not pruned because deployment ${active.deployment_uuid} is queued or running on this server.` });
  commands.push(coolifyImageCleanupCommand(helperVersion));
  if (options.deleteUnusedVolumes) commands.push("docker volume prune -af");
  if (options.deleteUnusedNetworks) commands.push("docker network prune -f");
  for (const command of commands) {
    const output = await run(command);
    if (output !== null) log.push({ command, output: remove_iip(output) });
  }
  return log;
}

/** buildCacheKeptReason() */
const buildCacheKeptReason = (log: readonly CleanupLogEntry[]): string | null => log.find((e) => e.command === BUILD_CACHE_KEPT_LOG_COMMAND)?.output ?? null;

// ── the job ─────────────────────────────────────────────────────────────────

export interface DockerCleanupParams {
  kind: "cleanup";
  /** The org's uuid. */
  orgId: string;
  serverId: string;
  /** "scheduled": DockerCleanupJob from the cron; "manual": Cleanup now; "after-stop": CleanupDocker::dispatchAfterStop(). */
  trigger: "scheduled" | "manual" | "after-stop";
  deleteUnusedVolumes: boolean;
  deleteUnusedNetworks: boolean;
}

export interface DockerCleanupSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
  sleep(name: string, seconds: number): Promise<void>;
}

export interface DockerCleanupDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  ctx: PayloadContext;
  notify(orgId: string, notification: Notification): Promise<void>;
  enabledChannels(orgId: string, event: string): Promise<Channel[]>;
  now?: () => number;
  /** coolifyHelperImage() and getHelperVersion() */
  helperImage?: string;
  helperVersion?: string;
}

/** What a cleanup answers: nothing secret. */
export interface DockerCleanupResult {
  status: "success" | "failed" | "skipped";
  message: string | null;
}

async function inOrg<T>(deps: DockerCleanupDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** Server::isFunctional() */
const functional = (s: CleanupServerRow): boolean => s.is_reachable && s.is_usable && !s.force_disabled && s.ip !== "" && s.ip !== "1.2.3.4";

/** Team::notify(): nothing without a channel for the event; DockerCleanupFailed is throttled by its server. */
async function teamNotify(deps: DockerCleanupDeps, orgId: string, event: string, input: NotificationInput, throttleServerId?: string): Promise<void> {
  try {
    if ((await deps.enabledChannels(orgId, event)).length === 0) return;
    const subject = throttleServerId ? { type: SERVER_MORPH_CLASS, id: throttleServerId } : null;
    if (subject && !(await inOrg(deps, orgId, (tx) => claimNotificationThrottle(tx, orgId, subject, DOCKER_CLEANUP_FAILED, NOTIFICATION_FAILURE_INTERVAL_MINUTES)))) return;
    try {
      await deps.notify(orgId, buildNotification(deps.ctx, input));
    } catch (e) {
      if (subject) await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, subject, DOCKER_CLEANUP_FAILED));
      throw e;
    }
  } catch {
    // A notification never changes the cleanup.
  }
}

/** DockerCleanupFailed for a server (also failInterruptedExecutions()'s). */
export async function notifyDockerCleanupFailed(deps: DockerCleanupDeps, orgId: string, server: { id: string; uuid: string; name: string }, error: string): Promise<void> {
  await teamNotify(deps, orgId, "docker_cleanup_failure", { class: "DockerCleanupFailed", input: { server: { uuid: server.uuid, name: server.name }, message: `${DOCKER_CLEANUP_MESSAGES.failedPrefix}${error}` } }, server.id);
}

/** Runs one cleanup: DockerCleanupJob::handle(), or for "after-stop" CleanupDocker alone. */
export async function dockerCleanupOnce(deps: DockerCleanupDeps, params: DockerCleanupParams): Promise<DockerCleanupResult> {
  const { orgId } = params;
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const server = await findCleanupServer(tx, params.serverId);
    if (!server) return null;
    const connection = await loadServerConnection(tx, orgId, deps.secret, server.id);
    const applications = await cleanupServerApplications(tx, server.id);
    const recent = params.trigger === "after-stop" ? await dockerCleanupFinishedWithin(tx, server.id, STOP_CLEANUP_COOLDOWN) : false;
    return { server, connection, applications, recent };
  });
  if (!loaded || !loaded.connection) return { status: "skipped", message: null };
  const { server, connection, applications } = loaded;
  const fetcher = deps.executorFetch(connection.serverUuid);
  const conn: ExecutorConn = connection.conn;
  const remote: CleanupRemote = async (command, timeout) => (await instantRemoteProcess(fetcher, conn, [command], { throwError: false, timeout })).output;
  const timeout = Number(server.dynamic_timeout ?? 3600) || 3600;
  const world: CleanupWorld = {
    server,
    applications,
    deployingIds: () => inOrg(deps, orgId, (tx) => deployingApplicationIds(tx, applications.map((a) => a.id), timeout)),
    activeDeployment: () => inOrg(deps, orgId, (tx) => activeServerDeployment(tx, server.id, timeout)),
  };
  const helperVersion = deps.helperVersion ?? DEFAULT_ENGINE_CONFIG.helperVersion;
  const helperImage = `${deps.helperImage ?? DEFAULT_ENGINE_CONFIG.helperImage}:${helperVersion}`;
  const options = (manual: boolean, onlyAboveThreshold = false): CleanupOptions => ({ deleteUnusedVolumes: params.deleteUnusedVolumes, deleteUnusedNetworks: params.deleteUnusedNetworks, onlyAboveThreshold, pruneBuildCacheDuringDeployment: manual });
  const cleanup = (o: CleanupOptions) => cleanupDocker(remote, world, o, helperVersion, helperImage, deps.now);

  // CleanupDocker::dispatchAfterStop(): no execution, only above the threshold, not after a recent cleanup.
  if (params.trigger === "after-stop") {
    if (loaded.recent || !functional(server)) return { status: "skipped", message: null };
    const log = await cleanup(options(false, true));
    return { status: "success", message: log.length === 0 ? null : `${log.length} cleanup commands ran.` };
  }

  const manual = params.trigger === "manual";
  const execution = await inOrg(deps, orgId, (tx) => insertDockerCleanupExecution(tx, { orgId, serverId: server.id, uuid: newPublicId() }));
  const finish = (c: Parameters<typeof updateDockerCleanupExecution>[2]) => inOrg(deps, orgId, (tx) => updateDockerCleanupExecution(tx, execution.id, { ...c, finished: true }));
  const serverData = { uuid: server.uuid, name: server.name };
  try {
    if (!functional(server)) {
      await finish({ status: "failed", message: DOCKER_CLEANUP_MESSAGES.notFunctional });
      return { status: "failed", message: DOCKER_CLEANUP_MESSAGES.notFunctional };
    }
    const usageBefore = await remote(DISK_USAGE_COMMAND, REMOTE_COMMANDS_DEADLINE);
    const withReason = (message: string, log: CleanupLogEntry[]) => ((r) => (r ? `${message} ${r}` : message))(buildCacheKeptReason(log));
    let message: string;
    let log: CleanupLogEntry[] | undefined;
    if (manual || server.force_docker_cleanup) {
      log = await cleanup(options(manual));
      const after = await remote(DISK_USAGE_COMMAND, REMOTE_COMMANDS_DEADLINE);
      message = withReason(`${manual ? "Manual" : "Forced"} Docker cleanup job executed successfully. Disk usage before: ${usageBefore ?? ""}%, Disk usage after: ${after ?? ""}%.`, log);
    } else if (usageBefore === null || usageBefore === "") {
      log = await cleanup(options(manual));
      message = withReason(DOCKER_CLEANUP_MESSAGES.noDiskUsage, log);
    } else if (Number(usageBefore) >= server.docker_cleanup_threshold) {
      log = await cleanup(options(manual));
      const after = await remote(DISK_USAGE_COMMAND, REMOTE_COMMANDS_DEADLINE);
      const saved = Number(usageBefore) - Number(after ?? 0);
      message = withReason(
        saved > 0
          ? `Saved ${saved}% disk space. Disk usage before: ${usageBefore}%, Disk usage after: ${after ?? ""}%.`
          : `Docker cleanup job executed successfully, but no disk space was saved. Disk usage before: ${usageBefore}%, Disk usage after: ${after ?? ""}%.`,
        log,
      );
    } else message = DOCKER_CLEANUP_MESSAGES.noCleanupNeeded(server.name);
    await finish({ status: "success", message, ...(log ? { cleanupLog: log } : {}) });
    // notifySuccess(): DockerCleanupSuccess, and ScheduledJobRecovered once after a failure.
    await teamNotify(deps, orgId, "docker_cleanup_success", { class: "DockerCleanupSuccess", input: { server: serverData, message } });
    if (await inOrg(deps, orgId, (tx) => releaseNotificationThrottle(tx, { type: SERVER_MORPH_CLASS, id: server.id }, DOCKER_CLEANUP_FAILED))) {
      await teamNotify(deps, orgId, "docker_cleanup_failure", {
        class: "ScheduledJobRecovered",
        input: {
          failureEvent: "docker_cleanup_failure",
          title: `Docker cleanup job works again on ${server.name}.`,
          webhookEvent: "docker_cleanup_recovered",
          url: `${deps.ctx.baseUrl}/server/${server.uuid}`,
          webhookData: { server_name: server.name, server_uuid: server.uuid },
        },
      });
    }
    return { status: "success", message };
  } catch (e) {
    const error = remove_iip(e instanceof Error ? e.message : String(e));
    await finish({ status: "failed", message: error });
    await notifyDockerCleanupFailed(deps, orgId, server, error);
    return { status: "failed", message: error };
  }
}

/** One "cleanup" instance of the server's Workflow; a stop's cleanup waits QUEUED_DELAY first. */
export async function runDockerCleanupJob(steps: DockerCleanupSteps, deps: DockerCleanupDeps, params: DockerCleanupParams): Promise<DockerCleanupResult> {
  if (params.trigger === "after-stop") await steps.sleep("queued delay", QUEUED_DELAY);
  return JSON.parse(await steps.do("docker cleanup", async () => JSON.stringify(await dockerCleanupOnce(deps, params)))) as DockerCleanupResult;
}

// ── dispatch ────────────────────────────────────────────────────────────────

type ServerWorkflow = { create(options: { id: string; params: DockerCleanupParams }): Promise<unknown> };

/**
 * The id of a cleanup's Workflow instance: per occurrence for the cron, per hour for a stop's (the stops of an hour
 * become one cleanup, as Coolify's unique queued job and its cooldown make them), per moment for a manual one.
 * `serverKey` names the server (its uuid; a stop's cleanup, which knows only the id, "id<id>").
 */
export function dockerCleanupInstanceId(serverKey: string, trigger: DockerCleanupParams["trigger"], at: Date): string {
  if (trigger === "scheduled") return `docker-cleanup-${serverKey}-${Math.floor(at.getTime() / 60_000).toString(36)}`;
  if (trigger === "after-stop") return `docker-cleanup-after-stop-${serverKey}-${Math.floor(at.getTime() / (STOP_CLEANUP_COOLDOWN * 1000)).toString(36)}`;
  return `docker-cleanup-now-${serverKey}-${at.getTime().toString(36)}`;
}

/** DockerCleanupJob::dispatch($server, true, …) / CleanupDocker::dispatchAfterStop($server). */
export async function dispatchDockerCleanup(workflow: ServerWorkflow | undefined, serverKey: string, params: DockerCleanupParams, at: Date = new Date()): Promise<boolean> {
  if (!workflow) return false;
  try {
    await workflow.create({ id: dockerCleanupInstanceId(serverKey, params.trigger, at), params });
    return true;
  } catch {
    // A stop's cleanup already queued in this hour (the instance exists): one cleanup runs for the batch.
    if (params.trigger === "after-stop") return false;
    throw new Error("The Docker cleanup could not be started.");
  }
}
