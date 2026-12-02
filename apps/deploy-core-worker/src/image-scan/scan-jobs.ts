// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ScanResourceImagesJob.php, app/Jobs/PrepareImageScannerJob.php,
// app/Actions/ImageScan/SetServerImageScanning.php and app/Livewire/ImageScan/ServerImageScanning.php
// (deleteScannerData) (Apache-2.0), modified.
//
// The image scanner's jobs as instances of the server's Workflow (SERVER_INSTALL_WORKFLOW, DP-181):
//
//   "image-scan"          ScanResourceImagesJob — the images of a resource scanned one at a time (Scan now, a service's
//                         or database's start). Each scan is one step; a busy server lock sleeps 60, 120, then 300 seconds
//                         and tries again (ten attempts, as the job's $tries), and an image a start has not pulled yet is
//                         tried again after 120 seconds (three attempts). The targets a step has scanned are not scanned
//                         again: a step's result is kept by the Workflow.
//   "image-scan-prepare"  PrepareImageScannerJob — the scanner images pulled, the database volume set up and the Grype
//                         database updated under the server lock, the state kept as Coolify's cache keeps it
//                         (pulling, updating_database, ready, failed, the failed step, the database's build date and the
//                         disk use of the scanner data).
//
// Every step's result is small and holds nothing secret. A step never holds a transaction over an SSH batch: the store
// runs each statement in its own transaction confined to the org.
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import {
  addImageScanCache,
  completedImageRefs,
  findApplicationScanSettings,
  findDeploymentScanServer,
  findImageScanOf,
  findImageScanRunServer,
  findImageSbomId,
  firstOrCreateImageScan,
  forgetImageScanCache,
  forgetImageScanCacheIf,
  getImageScanCache,
  hasCompletedImageScan,
  latestFinishedDeploymentId,
  putImageScanCache,
  saveImageSbom,
  serverImageScanEnabled,
  touchImageSbom,
  updateImageScan,
  withOrg,
  type ImageScanRunServerRow,
} from "@saas/db/deploy";
import { instantRemoteProcess, type ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { parseDockerComposeYaml } from "../compose/yaml.js";
import { PhpArray } from "../compose/php.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import { isFunctional } from "../servers/service.js";
import { afterCompletedScan } from "./candidate-jobs.js";
import { findResource, loadScanData, refreshScanSummary, type DecryptValue } from "./data.js";
import type { ScanOwner, ScanResource } from "./model.js";
import { dataGet } from "./php.js";
import { isScanOn, mainServerOf, policyFor } from "./policy.js";
import { scanTargets } from "./resource-scans.js";
import { buildsImage, lastErrorKey, lockWasBusy, newRunId, progressKey, scanImage, ServerLock, type ScanEnv, type ScanOutcome, type ScanStore, type ScanTarget } from "./scan-image.js";
import { grypeStepTimeout, MAX_GRYPE_TIMEOUT, MAX_LOCK_TTL, parseOutput, ScannerCommands, type ScannerServer } from "./scanner-commands.js";

export const LOCK_RETRY_DELAYS = [60, 120, 300];
export const MAX_ATTEMPTS = 10;
export const MAX_DERIVED_IMAGES = 5;
export const START_DELAY_SECONDS = 30;
export const START_MAX_ATTEMPTS = 3;
export const START_RETRY_DELAY_SECONDS = 120;
export const QUEUED_STAGE = "queued";

/** ScanResourceImagesJob::lockRetryDelay(): the wait before attempt $attempt + 1 after a busy lock. */
export const lockRetryDelay = (attempt: number): number => LOCK_RETRY_DELAYS[Math.min(Math.max(attempt, 1), LOCK_RETRY_DELAYS.length) - 1]!;

export type ScanResourceType = "application" | "service" | "database";

export interface ResourceScanParams {
  kind: "image-scan";
  orgId: string;
  resourceType: ScanResourceType;
  resourceUuid: string;
  /** Empty: the images of the resource (imageRefsFor()). */
  imageRefs: string[];
  /** A job after a service or database start: waits START_DELAY_SECONDS and retries an image not pulled yet. */
  afterStart: boolean;
  /** "Scan now": pull an image that is not on the server. */
  pullWhenMissing: boolean;
  /**
   * DP-219: the application deployment whose started images are scanned (DeploymentImageScan::dispatchScanAfterStart()):
   * its server scans them (an additional server runs its own copy of the image) and its scans join it.
   */
  deploymentQueueId?: number | null;
  /** DP-219: the base image of the application's Dockerfile build, stored on its scans. */
  baseImageRef?: string | null;
}

export interface PrepareScannerParams {
  kind: "image-scan-prepare";
  orgId: string;
  serverId: string;
}

/** DP-215: RefreshCandidatesJob — the version check of one scan (image-scan/candidate-jobs.ts). */
export interface CandidateCheckParams {
  kind: "image-scan-candidates";
  orgId: string;
  scanId: number;
}

/** DP-215: ImageScanAlertCheckJob — the alert of a scan looked at again when its wait for the version check ends. */
export interface AlertCheckParams {
  kind: "image-scan-alert-check";
  orgId: string;
  scanId: number;
  scannedAt: string | null;
}

/** DP-216: ImageRescanJob — the daily rescan of the images that run on a server (image-scan/rescan-job.ts). */
export interface RescanParams {
  kind: "image-rescan";
  orgId: string;
  serverId: string;
}

/** DP-217: ScanHostPackagesJob — the OS packages of a server scanned (image-scan/host-scan.ts). */
export interface HostScanParams {
  kind: "host-scan";
  orgId: string;
  serverId: string;
}

/** DP-218: ImageScanDigestJob — the daily security digest of one org (image-scan/digest-job.ts). */
export interface DigestParams {
  kind: "image-scan-digest";
  orgId: string;
}

export type ImageScanWorkflowParams = ResourceScanParams | PrepareScannerParams | CandidateCheckParams | AlertCheckParams | RescanParams | HostScanParams | DigestParams;

export interface ImageScanSteps {
  do(name: string, fn: () => Promise<string>): Promise<string>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** DP-215: what follows a completed scan — the notifications (ScanNotifications::afterScan()) and the version check's dispatch. */
export interface ImageScanFollowUp {
  workflow: ImageScanWorkflow;
  /** Team::notify() of an image scan notification (its channels' `image_vulnerabilities` toggles decide). */
  notify(orgId: string, input: import("../notifications/payloads.js").NotificationInput): Promise<void>;
  /** base_url(): the console's origin, for the Security page's link. */
  baseUrl: string;
}

export interface ImageScanDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  now?: () => Date;
  runId?: () => string;
  uuid?: () => string;
  /** DP-215: absent, a completed scan is followed by nothing. */
  followUp?: ImageScanFollowUp;
}

export async function inOrg<T>(deps: ImageScanDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

export const decryptor = (tx: SqlExecutor, orgId: string, secret: string | undefined): DecryptValue => {
  const cipher = columnCipher(tx, orgId, secret, "environment_variables.value");
  return (stored) => cipher.decrypt(stored);
};

/** The store of a scan: every statement its own transaction in the org. */
export function sqlScanStore(deps: ImageScanDeps, orgId: string, serverId: string | number): ScanStore {
  const run = <T>(fn: (tx: SqlExecutor) => Promise<T>) => inOrg(deps, orgId, fn);
  const now = deps.now ?? (() => new Date());
  return {
    cacheGet: (key) => run((tx) => getImageScanCache(tx, key)),
    cachePut: (key, value, seconds) => run((tx) => putImageScanCache(tx, orgId, key, value, seconds)),
    cacheAdd: (key, value, seconds) => run((tx) => addImageScanCache(tx, orgId, key, value, seconds)),
    cacheForget: (key) => run((tx) => forgetImageScanCache(tx, key)),
    cacheForgetIf: (key, field, expected) => run((tx) => forgetImageScanCacheIf(tx, key, field, expected)),
    hasCompletedScan: (owner) => run((tx) => hasCompletedImageScan(tx, owner.morphClass, owner.id)),
    findSbomId: (imageId) => run((tx) => findImageSbomId(tx, serverId, imageId)),
    touchSbom: (id) => run((tx) => touchImageSbom(tx, id)),
    saveSbom: (row) => run((tx) => saveImageSbom(tx, orgId, { serverId, ...row })),
    findScan: (owner, imageId) =>
      run(async (tx) => {
        const r = await findImageScanOf(tx, owner.morphClass, owner.id, imageId);
        return r === null ? null : { id: Number(r.id), deploymentQueueId: r.deployment_queue_id === null ? null : Number(r.deployment_queue_id), linkedPullRequestId: r.linked_pull_request_id === null ? null : Number(r.linked_pull_request_id) };
      }),
    latestFinishedDeployment: (applicationId) => run((tx) => latestFinishedDeploymentId(tx, applicationId)),
    firstOrCreateScan: (owner, imageId, values) => run((tx) => firstOrCreateImageScan(tx, orgId, (deps.uuid ?? newPublicId)(), owner.morphClass, owner.id, imageId, values)),
    updateScan: (id, values) => run((tx) => updateImageScan(tx, id, values)),
    refreshSummary: (scanId) => run((tx) => refreshScanSummary(tx, scanId, now(), decryptor(tx, orgId, deps.secret))),
  };
}

/** The server as ScannerCommands reads it. */
export function scannerServerOf(row: ImageScanRunServerRow): ScannerServer & { id: string; uuid: string; transferredAway: boolean; functional: boolean } {
  const serverMetadata = typeof row.server_metadata === "string" ? safeJson(row.server_metadata) : row.server_metadata;
  return {
    id: row.id,
    uuid: row.uuid,
    name: row.name,
    // DP-215: Server::isFunctional()
    functional: isFunctional({ ip: row.ip ?? "", is_reachable: row.is_reachable === true, is_usable: row.is_usable === true, force_disabled: row.force_disabled === true }),
    user: row.user,
    serverMetadata,
    settings: {
      is_image_scan_enabled: row.is_image_scan_enabled,
      image_scan_memory_mb: row.image_scan_memory_mb,
      image_scan_syft_timeout: row.image_scan_syft_timeout,
      image_scan_grype_timeout: row.image_scan_grype_timeout,
      image_scan_cpus: row.image_scan_cpus,
    },
    // Server::isTransferredAway()
    transferredAway: dataGet(serverMetadata, "transfer.status") === "transferred",
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The server, its SSH connection and the remote of a scan; null when the server or its key is gone. */
export async function scanEnvOf(deps: ImageScanDeps, orgId: string, serverId: string | number): Promise<(ScanEnv & { server: ReturnType<typeof scannerServerOf> }) | null> {
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const row = await findImageScanRunServer(tx, serverId);
    if (row === null) return null;
    return { row, connection: await loadServerConnection(tx, orgId, deps.secret, serverId) };
  });
  if (loaded === null) return null;
  const { row, connection } = loaded;
  const fetcher = connection === null ? null : deps.executorFetch(connection.serverUuid);
  return {
    server: scannerServerOf(row),
    // instant_remote_process(throwError: false): no connection, an SSH failure or a non-zero exit read as no output.
    remote: async (commands, timeout) => {
      if (fetcher === null || connection === null) return null;
      try {
        return (await instantRemoteProcess(fetcher, connection.conn, commands, { throwError: false, timeout })).output;
      } catch {
        return null;
      }
    },
    store: sqlScanStore(deps, orgId, serverId),
    now: deps.now ?? (() => new Date()),
    runId: deps.runId ?? newRunId,
  };
}

// ── ScanResourceImagesJob ───────────────────────────────────────────────────

interface PlannedTarget {
  key: string;
  owner: ScanTarget;
  imageRef: string;
  scanEnabled: boolean;
  buildsImage: boolean;
  /** DP-219: the deployment the scan joins, and the base image of an application's Dockerfile build. */
  deploymentId?: number | null;
  baseImageRef?: string | null;
}

interface Plan {
  serverId: string | null;
  targets: PlannedTarget[];
  /** The owners markQueued() marked (clearQueuedMarks()). */
  marked: Array<Pick<ScanTarget, "morphClass" | "id">>;
}

/** ScanImage::buildsImage($resource, $imageRef) of an owner, with the application's setting and its parsed Compose file. */
export async function buildsImageOf(tx: SqlExecutor, owner: ScanOwner, imageRef: string): Promise<boolean> {
  if (owner.kind !== "application") return false;
  const settings = await findApplicationScanSettings(tx, owner.id);
  return buildsImage(
    { uuid: owner.uuid, buildPack: owner.buildPack ?? "", dockerCompose: owner.dockerCompose, dockerComposeRaw: owner.dockerComposeRaw, imageBuildsByTeam: settings?.image_builds_by_team ?? null },
    imageRef,
    () => {
      try {
        const compose = parseDockerComposeYaml(owner.dockerCompose || owner.dockerComposeRaw || "");
        const services = compose instanceof PhpArray ? compose.get("services") : undefined;
        if (!(services instanceof PhpArray)) return [];
        return services.values().map((s) => (s instanceof PhpArray ? { image: s.get("image"), build: s.get("build") } : null));
      } catch {
        return null;
      }
    },
  );
}

export const targetOf = (owner: ScanOwner): ScanTarget => ({ morphClass: owner.morphClass, id: owner.id, uuid: owner.uuid, name: owner.name ?? "", isApplication: owner.kind === "application" });

/** ScanResourceImagesJob::markedOwners(): the application with images, or the scanned parts of a service, or the database. */
export function markedOwners(resource: ScanResource, imageRefs: readonly string[], data: Parameters<typeof scanTargets>[1]): ScanOwner[] {
  if (resource.kind === "application") return imageRefs.length === 0 ? [] : [resource];
  return scanTargets(resource, data).map(([owner]) => owner);
}

/** ScanResourceImagesJob::markQueued(): each scanned owner shows a queued scan at once, without its last error. */
export async function markQueued(tx: SqlExecutor, orgId: string, owners: readonly ScanOwner[], now: Date): Promise<void> {
  for (const owner of owners) {
    await putImageScanCache(tx, orgId, progressKey(owner), { run_id: QUEUED_STAGE, stage: QUEUED_STAGE, started_at: now.toISOString().replace(/\.\d{3}Z$/, "+00:00") }, MAX_LOCK_TTL);
    await forgetImageScanCache(tx, lastErrorKey(owner));
  }
}

/** The targets of the job: each image with the owner its result belongs to, the server and the policy and builder of each. */
async function plan(deps: ImageScanDeps, params: ResourceScanParams): Promise<Plan | null> {
  const now = (deps.now ?? (() => new Date()))();
  return inOrg(deps, params.orgId, async (tx) => {
    const resource = await findResource(tx, params.resourceType, params.resourceUuid, decryptor(tx, params.orgId, deps.secret));
    if (resource === null) return null; // $deleteWhenMissingModels
    const data = await loadScanData(tx, [resource], now, false);
    const marked = markedOwners(resource, params.imageRefs, data).map((o) => ({ morphClass: o.morphClass, id: o.id }));
    // DP-219: server($deployment) — the deployment's server, else the server of the resource's scan rules.
    const deployment = resource.kind === "application" && params.deploymentQueueId != null ? await findDeploymentScanServer(tx, params.deploymentQueueId, resource.id) : null;
    const server = deployment === null ? mainServerOf(resource) : { ...(mainServerOf(resource) ?? { uuid: "", name: "", serverMetadata: null }), id: deployment.serverId, isImageScanEnabled: deployment.isImageScanEnabled };
    if (server === null) return { serverId: null, targets: [], marked };
    let pairs: Array<[ScanOwner, string]>;
    if (params.imageRefs.length > 0) pairs = params.imageRefs.map((ref) => [resource as ScanOwner, ref]);
    else if (resource.kind === "application") pairs = (await completedImageRefs(tx, resource.morphClass, resource.id, MAX_DERIVED_IMAGES)).map((ref) => [resource, ref]);
    else pairs = scanTargets(resource, data);
    const seen = new Set<string>();
    const targets: PlannedTarget[] = [];
    for (const [owner, imageRef] of pairs) {
      const key = `${owner.morphClass}:${owner.id}:${imageRef}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // DP-219: an application deployment's scans join it; the base image belongs to the application's own scans.
      const extra = deployment === null ? {} : { deploymentId: params.deploymentQueueId!, ...(owner === resource && params.baseImageRef != null ? { baseImageRef: params.baseImageRef } : {}) };
      targets.push({ key, owner: targetOf(owner), imageRef, scanEnabled: policyFor(owner, data, server).scanEnabled, buildsImage: await buildsImageOf(tx, owner, imageRef), ...extra });
    }
    return { serverId: String(server.id), targets, marked };
  });
}

/** One scan of the job: ScanImage::run($server, $resource, $imageRef, null, 0, …, retryWhenBusy, pullWhenMissing). */
async function scanOnce(deps: ImageScanDeps, orgId: string, serverId: string, target: PlannedTarget, retryWhenBusy: boolean, pullWhenMissing: boolean): Promise<ScanOutcome> {
  const env = await scanEnvOf(deps, orgId, serverId);
  if (env === null) return { status: "failed", errorCode: "unknown", saved: false, scanId: null, scanUuid: null };
  return scanImage(env, target.owner, target.imageRef, {
    scanEnabled: target.scanEnabled,
    buildsImage: target.buildsImage,
    retryWhenBusy,
    pullWhenMissing,
    ...(target.deploymentId != null ? { deploymentId: target.deploymentId } : {}),
    ...(target.baseImageRef != null ? { baseImageRef: target.baseImageRef } : {}),
  });
}

/** ScanResourceImagesJob::handle() over its attempts. */
export async function runResourceScanJob(steps: ImageScanSteps, deps: ImageScanDeps, params: ResourceScanParams): Promise<{ scanned: number; failed: number }> {
  if (params.afterStart) await steps.sleep("start delay", START_DELAY_SECONDS);
  const planned = JSON.parse(await steps.do("targets", async () => JSON.stringify(await plan(deps, params)))) as Plan | null;
  if (planned === null) return { scanned: 0, failed: 0 };
  const done = new Set<string>();
  let failed = 0;
  if (planned.serverId !== null) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const lastAttempt = attempt >= MAX_ATTEMPTS;
      const missing: string[] = [];
      let busy = false;
      for (const [index, target] of planned.targets.entries()) {
        if (done.has(target.key)) continue;
        const outcome = JSON.parse(
          await steps.do(`scan ${index + 1} attempt ${attempt}`, async () => {
            const result = await scanOnce(deps, params.orgId, planned.serverId!, target, !lastAttempt, params.pullWhenMissing);
            // shouldRetry(): only the last attempt leaves the error visible.
            if (retriesMissing(params, attempt, result)) await inOrg(deps, params.orgId, (tx) => forgetImageScanCache(tx, lastErrorKey(target.owner)));
            return JSON.stringify(result);
          }),
        ) as ScanOutcome;
        if (!lastAttempt && lockWasBusy(outcome)) {
          busy = true;
          break;
        }
        // DP-215: ScanImage::run()'s notifyAfterScan() and queueCandidateCheck(), after the lock is released.
        if (deps.followUp !== undefined && outcome.status === "completed" && outcome.scanId !== null) {
          const scanId = outcome.scanId;
          await steps.do(`after scan ${index + 1} attempt ${attempt}`, async () => {
            await afterCompletedScan(deps, params.orgId, scanId);
            return "ok";
          });
        }
        if (retriesMissing(params, attempt, outcome)) missing.push(target.key);
        else {
          done.add(target.key);
          if (outcome.status === "failed") failed++;
        }
      }
      if (busy) {
        await steps.sleep(`lock busy ${attempt}`, lockRetryDelay(attempt));
        continue;
      }
      if (missing.length > 0 && !lastAttempt) {
        await steps.sleep(`image missing ${attempt}`, START_RETRY_DELAY_SECONDS);
        continue;
      }
      break;
    }
  }
  await steps.do("clear queued marks", async () => {
    await inOrg(deps, params.orgId, async (tx) => {
      for (const owner of planned.marked) await forgetImageScanCacheIf(tx, progressKey(owner), "stage", QUEUED_STAGE);
    });
    return "ok";
  });
  return { scanned: done.size, failed };
}

/** shouldRetry(): a start's scan of an image that is not pulled yet, within its three attempts. */
const retriesMissing = (params: ResourceScanParams, attempt: number, outcome: ScanOutcome): boolean =>
  params.afterStart && attempt < Math.min(START_MAX_ATTEMPTS, MAX_ATTEMPTS) && outcome.status === "failed" && outcome.errorCode === "image_missing";

// ── PrepareImageScannerJob ──────────────────────────────────────────────────

export const PREPARE_STATES = { pulling: "pulling", updatingDatabase: "updating_database", ready: "ready", failed: "failed" } as const;
export const FAILED_STEPS = { pulling: "pulling", setup: "setup", connection: "connection" } as const;
const TIMEOUT_PREPARE = 1900;
const TIMEOUT_DB_UPDATE = 960;
const TIMEOUT_DETAILS = 120;
const HOUR = 3600;
const WEEK = 7 * 86_400;

export const prepareStateKey = (serverId: string | number): string => `image-scan-prepare:${serverId}`;
export const builtAtKey = (serverId: string | number): string => `${prepareStateKey(serverId)}:built-at`;
export const diskUsedKey = (serverId: string | number): string => `${prepareStateKey(serverId)}:disk-used`;
export const failedStepKey = (serverId: string | number): string => `${prepareStateKey(serverId)}:failed-step`;

/** PrepareImageScannerJob::forget() */
export async function forgetPrepareState(tx: SqlExecutor, serverId: string | number): Promise<void> {
  for (const key of [prepareStateKey(serverId), failedStepKey(serverId), builtAtKey(serverId), diskUsedKey(serverId)]) await forgetImageScanCache(tx, key);
}

/** What ServerImageScanning::render() reads of the cache. */
export interface PrepareCache {
  state: string | null;
  builtAt: string | null;
  failedStep: string | null;
  diskUsed: number | null;
}

export async function readPrepareCache(tx: SqlExecutor, serverId: string | number): Promise<PrepareCache> {
  const [state, builtAt, failedStep, diskUsed] = await Promise.all([prepareStateKey, builtAtKey, failedStepKey, diskUsedKey].map((k) => getImageScanCache(tx, k(serverId))));
  return {
    state: typeof state === "string" ? state : null,
    builtAt: typeof builtAt === "string" ? builtAt : null,
    failedStep: typeof failedStep === "string" ? failedStep : null,
    // diskUsedBytes(): a number, or a numeric string.
    diskUsed: typeof diskUsed === "number" ? Math.trunc(diskUsed) : typeof diskUsed === "string" && /^\d+$/.test(diskUsed) ? Number(diskUsed) : null,
  };
}

/** SetServerImageScanning::prepareScanner(): the state shows "pulling" at once (the job is dispatched by the caller). */
export async function markPreparing(tx: SqlExecutor, orgId: string, serverId: string | number): Promise<void> {
  await putImageScanCache(tx, orgId, prepareStateKey(serverId), PREPARE_STATES.pulling, HOUR);
}

/** setState(): the state, and the failed step (given, or the running step it failed in). */
async function setState(store: ScanStore, serverId: string | number, state: string, failedStep: string | null = null): Promise<void> {
  const running = state === PREPARE_STATES.pulling || state === PREPARE_STATES.updatingDatabase;
  const previous = await store.cacheGet(prepareStateKey(serverId));
  const step = failedStep ?? (previous === PREPARE_STATES.pulling || previous === PREPARE_STATES.updatingDatabase ? (previous as string) : null);
  if (state === PREPARE_STATES.failed && step !== null) await store.cachePut(failedStepKey(serverId), step, WEEK);
  else if (running) await store.cacheForget(failedStepKey(serverId));
  await store.cachePut(prepareStateKey(serverId), state, running ? HOUR : WEEK);
}

const runParsed = async (env: ScanEnv, commands: string[], timeout: number) => parseOutput(await env.remote(commands, timeout));

/** PrepareImageScannerJob::storeDetails(): the database's build date and the scanner data's disk use; ready when they prove it. */
export async function storeDetails(env: ScanEnv, commands: ScannerCommands): Promise<void> {
  const { store, server } = env;
  await store.cacheForget(builtAtKey(server.id));
  await store.cacheForget(diskUsedKey(server.id));
  try {
    const status = await runParsed(env, commands.dbStatus(), grypeStepTimeout(server));
    let report: unknown = null;
    if (status.exit_codes["db-status"] === 0) {
      try {
        report = JSON.parse(status.payload);
      } catch {
        report = null;
      }
    }
    const r = typeof report === "object" && report !== null && !Array.isArray(report) ? (report as Record<string, unknown>) : null;
    const built = r !== null && r.valid === true ? r.built : null;
    if (typeof built === "string" && !Number.isNaN(Date.parse(built))) {
      await store.cachePut(builtAtKey(server.id), new Date(built).toISOString().replace(/\.\d{3}Z$/, "Z"), WEEK);
      const state = await store.cacheGet(prepareStateKey(server.id));
      if (state !== PREPARE_STATES.pulling && state !== PREPARE_STATES.updatingDatabase && (await runParsed(env, commands.scannerImages(), TIMEOUT_DETAILS)).exit_codes["scanner-images"] === 0) {
        await store.cacheForget(failedStepKey(server.id));
        await store.cachePut(prepareStateKey(server.id), PREPARE_STATES.ready, WEEK);
      }
    }
  } catch {
    // report($e)
  }
  try {
    const usage = await runParsed(env, commands.diskUsage(), TIMEOUT_DETAILS);
    if (usage.sizes["disk-db"] !== undefined || usage.sizes["disk-sboms"] !== undefined) await store.cachePut(diskUsedKey(server.id), (usage.sizes["disk-db"] ?? 0) + (usage.sizes["disk-sboms"] ?? 0), WEEK);
  } catch {
    // report($e)
  }
}

/** One attempt of PrepareImageScannerJob::handle(): "busy" when the server lock is taken, else "done". */
export async function prepareScannerOnce(deps: ImageScanDeps, params: PrepareScannerParams, lastAttempt: boolean): Promise<"busy" | "done"> {
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  if (env === null || env.server.transferredAway || env.server.settings.is_image_scan_enabled !== true) return "done";
  const { store, server } = env;
  const stillEnabled = async (): Promise<boolean> => {
    const enabled = await inOrg(deps, params.orgId, (tx) => serverImageScanEnabled(tx, server.id));
    if (!enabled) await inOrg(deps, params.orgId, (tx) => forgetPrepareState(tx, server.id));
    return enabled;
  };
  try {
    const commands = new ScannerCommands(server, env.runId());
    await setState(store, server.id, PREPARE_STATES.pulling);
    const lock = new ServerLock(store, server);
    if (!(await lock.acquire())) {
      if (lastAttempt) {
        await setState(store, server.id, PREPARE_STATES.failed);
        return "done";
      }
      return "busy";
    }
    try {
      if (!(await stillEnabled())) return "done";
      const pulled = await runParsed(env, commands.prepare(), TIMEOUT_PREPARE);
      if (Object.keys(pulled.exit_codes).length === 0) {
        await setState(store, server.id, PREPARE_STATES.failed, FAILED_STEPS.connection);
        return "done";
      }
      for (const step of ["pull-syft", "pull-grype", "pull-regctl", "pull-init"]) {
        if (pulled.exit_codes[step] !== 0) {
          await setState(store, server.id, PREPARE_STATES.failed, FAILED_STEPS.pulling);
          return "done";
        }
      }
      if (pulled.exit_codes["db-volume"] !== 0) {
        await setState(store, server.id, PREPARE_STATES.failed, FAILED_STEPS.setup);
        return "done";
      }
      if (!(await stillEnabled())) return "done";
      await setState(store, server.id, PREPARE_STATES.updatingDatabase);
      const updated = await runParsed(env, commands.dbUpdate(), TIMEOUT_DB_UPDATE);
      if (updated.exit_codes["db-update"] !== 0) {
        await setState(store, server.id, PREPARE_STATES.failed);
        return "done";
      }
      if (!(await stillEnabled())) return "done";
      await storeDetails(env, commands);
      await setState(store, server.id, PREPARE_STATES.ready);
      return "done";
    } finally {
      await lock.release();
    }
  } catch {
    await setState(store, server.id, PREPARE_STATES.failed, FAILED_STEPS.connection);
    return "done";
  }
}

/** PrepareImageScannerJob over its attempts: a busy lock retries after 60, 120, then 300 seconds. */
export async function runPrepareScannerJob(steps: ImageScanSteps, deps: ImageScanDeps, params: PrepareScannerParams): Promise<"done"> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await steps.do(`prepare attempt ${attempt}`, () => prepareScannerOnce(deps, params, attempt >= MAX_ATTEMPTS));
    if (result !== "busy") break;
    await steps.sleep(`lock busy ${attempt}`, lockRetryDelay(attempt));
  }
  return "done";
}

/** The Workflow step time limit of these jobs: the longest scan (MAX_LOCK_TTL) or preparation, with margin. */
export const IMAGE_SCAN_STEP_MINUTES = Math.ceil(Math.max(MAX_LOCK_TTL, TIMEOUT_PREPARE + TIMEOUT_DB_UPDATE + MAX_GRYPE_TIMEOUT + 60 + 2 * TIMEOUT_DETAILS) / 60) + 5;

// ── deleteScannerData ───────────────────────────────────────────────────────

/** ServerImageScanning::deleteScannerData()'s outcome. */
export type DeleteScannerDataResult = "deleted" | "busy" | "failed";

/** Under the server lock: the scanner data removed on the server, the preparation state forgotten, the disk use 0. */
export async function deleteScannerData(deps: ImageScanDeps, orgId: string, serverId: string | number): Promise<DeleteScannerDataResult> {
  const env = await scanEnvOf(deps, orgId, serverId);
  if (env === null) return "failed";
  const lock = new ServerLock(env.store, env.server);
  try {
    if (!(await lock.acquire())) return "busy";
    // instant_remote_process(throwError: true): a batch that failed (no output at all, where success prints "") is an error.
    if ((await env.remote(new ScannerCommands(env.server, env.runId()).deleteScannerData(), 120)) === null) return "failed";
    await inOrg(deps, orgId, (tx) => forgetPrepareState(tx, serverId));
    await env.store.cachePut(diskUsedKey(serverId), 0, WEEK);
    return "deleted";
  } finally {
    await lock.release();
  }
}

/** A dispatcher of these jobs (env.SERVER_INSTALL_WORKFLOW). */
export type ImageScanWorkflow = { create(options: { id: string; params: ImageScanWorkflowParams }): Promise<unknown> };

/** ScanResourceImagesJob::dispatch() */
export async function dispatchResourceScan(workflow: ImageScanWorkflow, params: ResourceScanParams, at: Date = new Date()): Promise<void> {
  await workflow.create({ id: `image-scan-${params.resourceType}-${params.resourceUuid}-${at.getTime().toString(36)}`, params });
}

/**
 * ScanResourceImagesJob::dispatchAfterStart(): the scan of a service or database that was started, when scanning is on
 * for it (ImageScanPolicyResolver::isScanOn()); it waits START_DELAY_SECONDS so the image is pulled first.
 */
export async function dispatchScanAfterStart(deps: ImageScanDeps, workflow: ImageScanWorkflow, orgId: string, resourceType: "database" | "service", uuid: string, at: Date = new Date()): Promise<boolean> {
  const on = await inOrg(deps, orgId, async (tx) => {
    const resource = await findResource(tx, resourceType, uuid, decryptor(tx, orgId, deps.secret));
    return resource !== null && isScanOn(resource);
  });
  if (!on) return false;
  await dispatchResourceScan(workflow, { kind: "image-scan", orgId, resourceType, resourceUuid: uuid, imageRefs: [], afterStart: true, pullWhenMissing: false }, at);
  return true;
}

/** PrepareImageScannerJob::dispatch(): ShouldBeUnique per server — one instance per server and minute. */
export async function dispatchPrepareScanner(workflow: ImageScanWorkflow, serverUuid: string, params: PrepareScannerParams, at: Date = new Date()): Promise<void> {
  try {
    await workflow.create({ id: `image-scan-prepare-${serverUuid}-${Math.floor(at.getTime() / 60_000).toString(36)}`, params });
  } catch {
    // The preparation of this minute is queued already.
  }
}
