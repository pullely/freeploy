// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ImageRescanJob.php (whole), app/Jobs/ServerManagerJob.php
// (imageRescanCron, the dispatch in processServerTasks) and bootstrap/helpers/docker.php (containerOwnerUuid,
// resolveContainerOwner, resolveServiceContainerOwner, isContainerOfType) (Apache-2.0), modified.
//
// DP-216: the daily rescan of the images that run on a server, as the "image-rescan" kind of the server's Workflow
// (SERVER_INSTALL_WORKFLOW). An attempt is ImageRescanJob::handle(): the Grype database updated under the server lock,
// the running containers listed and each resolved to its owner (an application — a preview only while it exists, an
// additional destination's too —, a service's application or database, a standalone database), then
// ScanImage::rescan() once per image ID: one SBOM and one Grype run for every owner of it (scan-image.ts rescanImage()).
// A busy lock never waits: the attempt sleeps 60, 120, then 300 seconds and goes on where it stopped (ten attempts; the
// Workflow keeps each step's result, as Coolify's progress cache keeps the job's); the last attempt runs without the busy
// steps. After each rescanned image its scans' notifications run (ScanNotifications::afterScan()) and their version
// check (RefreshCandidates under RefreshCandidatesJob's unique lock, or a queued check when the lock is busy). Then the
// failed-day count of the server (for the digest), the refresh of the counts an ended ignore changes, and — unless the
// container list was cut at the output cap — retention and the deletion of unused SBOMs under the lock. The host
// package scan is dispatched when it ends (DP-217).
//
// The cron (runImageRescanCron) starts it from deploy-core-worker's scheduled tick at Coolify's per-server slot
// (`{id % 60} {2 + ⌊(id % 180) / 60⌋} * * *` in the server's timezone), once per occurrence: the instance id names the
// server and the occurrence, as the backups' do. Every step's result is small and holds nothing secret.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  asPlatformAdmin,
  deleteServerScans,
  deleteUnusedSboms,
  findRetentionApplication,
  listAdditionalDestinationApplicationIds,
  listEndedImageScanIgnores,
  listFinishedDeploymentCommits,
  listPreviewPullRequests,
  listServerScansForRetention,
  listServersToRescan,
  listUnusedSboms,
  serverImageRetentionDisabled,
  addImageScanCache,
  type RetentionScanRow,
  type ServerToRescanRow,
} from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { afterScan, refreshCandidatesNow } from "./candidate-jobs.js";
import { listResources, loadScanData, refreshScanSummaries } from "./data.js";
import { MORPH, type ApplicationModel, type DatabaseModel, type ScanOwner, type ScanServer, type ServiceModel } from "./model.js";
import { policyFor } from "./policy.js";
import { current } from "./resource-scans.js";
import { EXPLOIT_SIGNAL_IGNORE_DAYS } from "./rules.js";
import { lockWasBusy, rescanImage, ServerLock, type RescanTarget, type ScanEnv, type ScanOutcome } from "./scan-image.js";
import { buildsImageOf, decryptor, inOrg, lockRetryDelay, MAX_ATTEMPTS, scanEnvOf, storeDetails, targetOf, type ImageScanDeps, type ImageScanSteps, type ImageScanWorkflow, type RescanParams } from "./scan-jobs.js";
import { OUTPUT_LIMIT, parseOutput, ScannerCommands } from "./scanner-commands.js";

/** Scans kept per resource besides the running image and the rollback list. */
export const KEEP_LATEST_SCANS = 5;
export const SBOM_UNUSED_DAYS = 30;
/** SBOM files removed per run, so the command line stays short. The rest go the next day. */
export const MAX_SBOM_DELETES = 500;
const TIMEOUT_DB_UPDATE = 960;
const TIMEOUT_DEFAULT = 120;
/** The failed-day count of a server is kept this long after the last failure. */
export const FAILURE_STATE_DAYS = 7;
const DAY = 86_400_000;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

// ── the schedule ────────────────────────────────────────────────────────────

/** ServerManagerJob::imageRescanCron(): daily at a stable per-server time between 02:00 and 04:59. */
export const imageRescanCron = (serverId: number): string => `${serverId % 60} ${2 + Math.floor((serverId % 180) / 60)} * * *`;

/** The Workflow instance of a server's rescan of one occurrence (ShouldBeUnique per server). */
export const rescanInstanceId = (serverUuid: string, occurrence: Date): string => `image-rescan-${serverUuid}-${occurrence.getTime().toString(36)}`;

// ── the failed-day count ────────────────────────────────────────────────────

export interface FailureState {
  days: number;
  last: string;
  notified: boolean;
}

export const failuresKey = (serverId: string | number): string => `image-rescan:failures:${serverId}`;
const dateString = (d: Date): string => d.toISOString().slice(0, 10);

/** recordRescanResult()'s new state: null forgets it (a success). */
export function nextFailureState(state: unknown, succeeded: boolean, now: Date): FailureState | null {
  if (succeeded) return null;
  const today = dateString(now);
  const s = typeof state === "object" && state !== null && !Array.isArray(state) ? (state as Record<string, unknown>) : null;
  if (s === null) return { days: 1, last: today, notified: false };
  if ((s.last ?? null) === today) return s as unknown as FailureState;
  if ((s.last ?? null) === dateString(new Date(now.getTime() - DAY))) return { ...(s as unknown as FailureState), days: phpInt(s.days) + 1, last: today };
  return { days: 1, last: today, notified: false };
}

/** ImageRescanJob::failedDays(): days in a row on which the rescan failed, 0 after a success. */
export function failedDays(state: unknown): number {
  return typeof state === "object" && state !== null && !Array.isArray(state) ? phpInt((state as Record<string, unknown>).days ?? 0) : 0;
}

/** ImageRescanJob::isFailureNotified() */
export const isFailureNotified = (state: unknown): boolean => Boolean(typeof state === "object" && state !== null ? ((state as Record<string, unknown>).notified ?? false) : false);

/** ImageRescanJob::recordRescanResult() */
export async function recordRescanResult(store: ScanEnv["store"], serverId: string | number, succeeded: boolean, now: Date): Promise<void> {
  const key = failuresKey(serverId);
  if (succeeded) {
    await store.cacheForget(key);
    return;
  }
  await store.cachePut(key, nextFailureState(await store.cacheGet(key), false, now), FAILURE_STATE_DAYS * 86_400);
}

/** ImageRescanJob::markFailureNotified() */
export async function markFailureNotified(store: ScanEnv["store"], serverId: string | number): Promise<void> {
  const state = await store.cacheGet(failuresKey(serverId));
  if (typeof state === "object" && state !== null && !Array.isArray(state)) await store.cachePut(failuresKey(serverId), { ...state, notified: true }, FAILURE_STATE_DAYS * 86_400);
}

/** PHP's (int) of a scalar. */
function phpInt(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value !== "string") return 0;
  const text = value.replace(/^[ \t\n\r\v\f]+/, "");
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/.test(text)) return Math.trunc(Number(text.trim()));
  const m = /^[+-]?\d+/.exec(text);
  return m === null ? 0 : Number(m[0]);
}

// ── the running containers ──────────────────────────────────────────────────

export interface RunningContainer {
  id: string;
  ref: string;
  labels: Record<string, string>;
}

/** A key json_decode() makes an integer (filtered out by `is_string($key)`). */
const isPhpIntKey = (key: string): boolean => /^(0|-?[1-9]\d*)$/.test(key) && Number.isSafeInteger(Number(key));

/** runningContainers()'s parsing: null when the list failed; `truncated` when it was cut at the output cap. */
export function parseRunningContainers(output: string | null): { containers: RunningContainer[]; truncated: boolean } | null {
  const parsed = parseOutput(output);
  if (parsed.exit_codes.containers !== 0) return null;
  let payload = parsed.payload;
  const bytes = new TextEncoder().encode(payload);
  const truncated = bytes.length > OUTPUT_LIMIT;
  if (truncated) {
    const head = bytes.slice(0, OUTPUT_LIMIT);
    payload = new TextDecoder().decode(head.slice(0, Math.max(0, head.lastIndexOf(10))));
  }
  const containers: RunningContainer[] = [];
  for (const line of payload.split("\n")) {
    let c: unknown;
    try {
      c = JSON.parse(line.trim());
    } catch {
      continue;
    }
    if (typeof c !== "object" || c === null || Array.isArray(c)) continue;
    const r = c as Record<string, unknown>;
    if (typeof r.id !== "string" || !IMAGE_ID.test(r.id)) continue;
    const labels: Record<string, string> = {};
    if (typeof r.labels === "object" && r.labels !== null) {
      for (const [key, value] of Object.entries(r.labels as Record<string, unknown>)) {
        if (isPhpIntKey(key)) continue;
        if (typeof value === "string") labels[key] = value;
        else if (typeof value === "number") labels[key] = String(value);
        else if (typeof value === "boolean") labels[key] = value ? "1" : "";
      }
    }
    containers.push({ id: r.id, ref: typeof r.ref === "string" ? r.ref : "", labels });
  }
  return { containers, truncated };
}

// ── the owners ──────────────────────────────────────────────────────────────

type Labels = Readonly<Record<string, string>>;
const filled = (value: string | undefined): boolean => value !== undefined && value.trim() !== "";

/** isContainerOfType() */
export const isContainerOfType = (labels: Labels, type: "application" | "service" | "database"): boolean => filled(labels[`coolify.${type}Uuid`]) || filled(labels[`coolify.${type}Id`]);

/** containerOwnerUuid() */
export function containerOwnerUuid(labels: Labels, type: "application" | "service" | "database"): string | null {
  const uuid = labels[`coolify.${type}Uuid`];
  if (filled(uuid)) return uuid!;
  if (!(`coolify.${type}Id` in labels)) return null;
  const legacy = labels["com.docker.compose.project"] ?? labels["com.docker.stack.namespace"];
  return filled(legacy) ? legacy! : null;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** resolveContainerOwner(): by the UUID label or Compose project; an older application container by its name. */
export function resolveContainerOwner<T extends { uuid: string }>(resources: readonly T[], labels: Labels, type: "application" | "service" | "database"): T | null {
  const uuid = containerOwnerUuid(labels, type);
  const owner = uuid ? (resources.find((r) => r.uuid === uuid) ?? null) : null;
  if (owner !== null || type !== "application" || filled(labels["coolify.applicationUuid"]) || !("coolify.applicationId" in labels)) return owner;
  const names = [labels["com.docker.compose.service"] ?? "", labels["coolify.name"] ?? ""];
  return resources.find((r) => filled(r.uuid) && names.some((name) => new RegExp(`(?:^|-)${escapeRegExp(r.uuid)}(?:-|$)`).test(name))) ?? null;
}

/** resolveServiceContainerOwner()[2]: the service's application or database that owns the container. */
export function resolveServicePart(services: readonly ServiceModel[], labels: Labels): ScanOwner | null {
  const service = resolveContainerOwner(services, labels, "service");
  if (service === null) return null;
  const parts = labels["coolify.service.subType"] === "database" ? service.databases : service.applications;
  const subUuid = labels["coolify.service.subUuid"];
  if (filled(subUuid)) return parts.find((p) => p.uuid === subUuid) ?? null;
  const legacySubId = labels["coolify.service.subId"];
  return parts.find((p) => p.name === (labels["com.docker.compose.service"] ?? null)) ?? (legacySubId !== undefined && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(legacySubId) ? (parts.find((p) => p.id === Math.trunc(Number(legacySubId))) ?? null) : null);
}

/** The resources of the server whose containers are looked for: $server->applications(), services(), databases(). */
export interface ServerOwners {
  applications: readonly ApplicationModel[];
  services: readonly ServiceModel[];
  databases: readonly DatabaseModel[];
  /** The existing previews' pull requests, by application id. */
  previews: ReadonlyMap<number, readonly number[]>;
}

const ownerKey = (o: { morphClass: string; id: number }): string => `${o.morphClass}:${o.id}`;
const truthy = (value: string | undefined): boolean => ["1", "true", "on", "yes"].includes((value ?? "").trim().toLowerCase());

/**
 * targets(): the owners of this server that run each image ID (in the order the containers are listed), with the image
 * ref of their container, and the image refs each owner runs. Containers of a preview that no longer exists, of a
 * one-off run, and of no resource of this server are skipped.
 */
export function resolveTargets(containers: readonly RunningContainer[], owners: ServerOwners): { targets: Array<{ imageId: string; owners: Array<{ owner: ScanOwner; ref: string }> }>; runningRefs: Record<string, string[]> } {
  const targets = new Map<string, Map<string, { owner: ScanOwner; ref: string }>>();
  const runningRefs: Record<string, string[]> = {};
  for (const container of containers) {
    const labels = container.labels;
    if (truthy(labels["com.docker.compose.oneoff"])) continue;
    let resource: ScanOwner | null = null;
    if (isContainerOfType(labels, "application")) {
      const application = resolveContainerOwner(owners.applications, labels, "application");
      const pullRequestId = phpInt(labels["coolify.pullRequestId"] ?? 0);
      resource = application !== null && (pullRequestId === 0 || (owners.previews.get(application.id) ?? []).includes(pullRequestId)) ? application : null;
    } else if (isContainerOfType(labels, "service")) resource = resolveServicePart(owners.services, labels);
    else if (isContainerOfType(labels, "database")) resource = resolveContainerOwner(owners.databases, labels, "database");
    if (resource === null) continue;
    const key = ownerKey(resource);
    const byOwner = targets.get(container.id) ?? new Map<string, { owner: ScanOwner; ref: string }>();
    targets.set(container.id, byOwner);
    if (!byOwner.has(key)) byOwner.set(key, { owner: resource, ref: container.ref !== "" ? container.ref : container.id });
    (runningRefs[key] ??= []).push(container.ref);
  }
  return { targets: [...targets].map(([imageId, byOwner]) => ({ imageId, owners: [...byOwner.values()] })), runningRefs };
}

// ── retention ───────────────────────────────────────────────────────────────

/** The repository of an application's images: `docker_registry_image_name ?: uuid`. */
const repositoryOf = (application: { uuid: string; docker_registry_image_name: string | null }): string => (application.docker_registry_image_name && application.docker_registry_image_name !== "0" ? application.docker_registry_image_name : application.uuid);

/**
 * rollbackList(): the deployments and image refs of the images CleanupDocker keeps for rollbacks besides the running
 * ones — the latest `keep` finished deployments whose image is not running.
 */
export function rollbackList(keep: number, repository: string, deployments: ReadonlyArray<{ id: number; commit: string | null }>, runningRefs: readonly string[]): { deployments: number[]; refs: string[] } {
  if (keep === 0) return { deployments: [], refs: [] };
  const commits: string[] = [];
  for (const d of deployments) {
    const commit = d.commit;
    if (commit === null || commit.trim() === "" || commits.includes(commit)) continue;
    commits.push(commit);
  }
  const kept = commits.filter((c) => !runningRefs.includes(`${repository}:${c.slice(0, 128)}`)).slice(0, keep);
  return {
    deployments: deployments.filter((d) => d.commit !== null && kept.includes(d.commit)).map((d) => d.id),
    refs: kept.map((c) => `${repository}:${c.slice(0, 128)}`),
  };
}

/** previewPullRequestId(): from the scan's deployment, else from the preview tag of its image (`{image}:pr-{id}-{commit}`). */
export function previewPullRequestId(scan: Pick<RetentionScanRow, "deployment_pull_request_id" | "image_ref">, repository: string | null): number | null {
  if (repository === null) return null;
  const fromDeployment = scan.deployment_pull_request_id ?? 0;
  if (fromDeployment > 0) return fromDeployment;
  const m = new RegExp(`^${escapeRegExp(repository)}:pr-(\\d+)-`).exec(scan.image_ref);
  return m === null ? null : Number(m[1]);
}

/**
 * applyRetention() of one owner's rows (newest first): the rows to delete — not running, and of a preview that is gone or
 * neither among the latest KEEP_LATEST_SCANS nor in the rollback list.
 */
export function retentionDeletes(
  scans: readonly RetentionScanRow[],
  running: ReadonlySet<string>,
  application: { repository: string; rollback: { deployments: number[]; refs: string[] }; previews: readonly number[] } | null,
): number[] {
  const rollback = application?.rollback ?? { deployments: [], refs: [] };
  const previews = application?.previews ?? [];
  const out: number[] = [];
  for (const [index, scan] of scans.entries()) {
    const pullRequestId = previewPullRequestId(scan, application?.repository ?? null);
    const previewGone = pullRequestId !== null && !previews.includes(pullRequestId);
    const isRunning = running.has(`${scan.resource_type}:${scan.resource_id}:${scan.image_id}`);
    const keep = index < KEEP_LATEST_SCANS || rollback.deployments.includes(scan.deployment_queue_id ?? 0) || rollback.refs.includes(scan.image_ref);
    // A row is per image, so a preview and production can share it: a running image always stays.
    if (!isRunning && (previewGone || !keep)) out.push(scan.id);
  }
  return out;
}

// ── the steps ───────────────────────────────────────────────────────────────

/** What a listing step keeps: each image ID with its owners as the scan needs them, and the refs each owner runs. */
export interface RescanListing {
  targets: Array<{ imageId: string; owners: RescanTarget[] }>;
  runningRefs: Record<string, string[]>;
  truncated: boolean;
}

const nowOf = (deps: ImageScanDeps): Date => (deps.now ?? (() => new Date()))();

const scanServerOf = (server: ScanEnv["server"] & { uuid: string }): ScanServer => ({ id: Number(server.id), uuid: server.uuid, name: server.name, isImageScanEnabled: typeof server.settings.is_image_scan_enabled === "boolean" ? server.settings.is_image_scan_enabled : null, serverMetadata: server.serverMetadata });

/** canRunOn(): scanning on for the server, not transferred away, functional. */
async function canRunOn(deps: ImageScanDeps, params: RescanParams): Promise<boolean> {
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  return env !== null && env.server.settings.is_image_scan_enabled === true && !env.server.transferredAway && env.server.functional;
}

/** updateDatabase(): under the lock, so no scan reads the database while it changes. "busy" when the lock is taken. */
async function updateDatabase(deps: ImageScanDeps, params: RescanParams): Promise<"busy" | "done"> {
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  if (env === null) return "done";
  const lock = new ServerLock(env.store, env.server);
  if (!(await lock.acquire())) return "busy";
  try {
    const commands = new ScannerCommands(env.server, env.runId());
    const output = await env.remote(commands.dbUpdate(), TIMEOUT_DB_UPDATE);
    if (parseOutput(output).exit_codes["db-update"] === 0) await storeDetails(env, commands);
  } catch {
    // report($e): a failed update keeps the database; the scans report when it is too old.
  } finally {
    await lock.release();
  }
  return "done";
}

/** $server->applications() (its own, then those with an additional destination on it), services() and databases(), of the org's resources. */
export function serverOwnersOf(resources: ReadonlyArray<ApplicationModel | ServiceModel | DatabaseModel>, serverId: number, additionalApplicationIds: readonly number[], previews: ReadonlyArray<{ application_id: number; pull_request_id: number }>): ServerOwners {
  const apps = resources.filter((r): r is ApplicationModel => r.kind === "application");
  const applications = [...apps.filter((a) => a.destinationServer?.id === serverId), ...apps.filter((a) => additionalApplicationIds.includes(a.id))];
  const byApplication = new Map<number, number[]>();
  for (const p of previews) byApplication.set(p.application_id, [...(byApplication.get(p.application_id) ?? []), p.pull_request_id]);
  return {
    applications,
    services: resources.filter((r): r is ServiceModel => r.kind === "service" && r.server?.id === serverId),
    databases: resources.filter((r): r is DatabaseModel => r.kind === "database" && r.destinationServer?.id === serverId),
    previews: byApplication,
  };
}

async function serverOwners(tx: SqlExecutor, deps: ImageScanDeps, orgId: string, serverId: number): Promise<{ owners: ServerOwners; resources: Array<ApplicationModel | ServiceModel | DatabaseModel> }> {
  const all = await listResources(tx, decryptor(tx, orgId, deps.secret));
  const additional = await listAdditionalDestinationApplicationIds(tx, serverId);
  const candidates = all.filter((r) => r.kind === "application" && (r.destinationServer?.id === serverId || additional.includes(r.id)));
  const owners = serverOwnersOf(all, serverId, additional, await listPreviewPullRequests(tx, candidates.map((a) => a.id)));
  return { owners, resources: [...new Set<ApplicationModel | ServiceModel | DatabaseModel>([...owners.applications, ...owners.services, ...owners.databases])] };
}

/** runningContainers() and targets(), with each owner's policy (ImageScanPolicyResolver::for($resource, $server)) and builder. */
async function listing(deps: ImageScanDeps, params: RescanParams): Promise<RescanListing | null> {
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  if (env === null) return null;
  let parsed: ReturnType<typeof parseRunningContainers>;
  try {
    parsed = parseRunningContainers(await env.remote(new ScannerCommands(env.server, env.runId()).runningContainers(), TIMEOUT_DEFAULT));
  } catch {
    return null;
  }
  if (parsed === null) return null;
  const containers = parsed.containers;
  const server = scanServerOf(env.server);
  return inOrg(deps, params.orgId, async (tx) => {
    const { owners, resources } = await serverOwners(tx, deps, params.orgId, server.id);
    const resolved = resolveTargets(containers, owners);
    const data = await loadScanData(tx, resources, nowOf(deps), false);
    const targets: RescanListing["targets"] = [];
    for (const t of resolved.targets) {
      const list: RescanTarget[] = [];
      for (const { owner, ref } of t.owners) list.push({ owner: targetOf(owner), imageRef: ref, scanEnabled: policyFor(owner, data, server).scanEnabled, buildsImage: await buildsImageOf(tx, owner, ref) });
      targets.push({ imageId: t.imageId, owners: list });
    }
    return { targets, runningRefs: resolved.runningRefs, truncated: parsed.truncated };
  });
}

/** ScanImage::rescan() of one image ID; an unexpected error is `null` (the job counts it and goes on). */
async function rescanOnce(deps: ImageScanDeps, params: RescanParams, imageId: string, owners: RescanTarget[], retryWhenBusy: boolean): Promise<ScanOutcome[] | null> {
  try {
    const env = await scanEnvOf(deps, params.orgId, params.serverId);
    if (env === null) return [];
    return await rescanImage(env, imageId, owners, retryWhenBusy);
  } catch {
    return null;
  }
}

/**
 * refreshCountsAfterEndedIgnores(): an ignore that ended counts its findings again — the stored counts of the resources
 * it covered are written again, also for images that no longer run. Once per org and day.
 */
export async function refreshCountsAfterEndedIgnores(deps: ImageScanDeps, orgId: string): Promise<void> {
  try {
    const now = nowOf(deps);
    await inOrg(deps, orgId, async (tx) => {
      const ended = await listEndedImageScanIgnores(tx, now, EXPLOIT_SIGNAL_IGNORE_DAYS);
      if (ended.length === 0 || !(await addImageScanCache(tx, orgId, `image-scan:ended-ignores:${orgId}:${dateString(now)}`, true, 86_400))) return;
      const decrypt = decryptor(tx, orgId, deps.secret);
      const resources = await listResources(tx, decrypt);
      const data = await loadScanData(tx, resources, now, false);
      // A team-wide ignore: RefreshImageScanSummariesJob (run here).
      const scope = ended.some((i) => i.resource_id === null)
        ? resources
        : resources.filter((r) => ended.some((i) => i.resource_type === r.morphClass && i.resource_id === r.id));
      await refreshScanSummaries(tx, scope.flatMap((r) => current(r, data).map((s) => s.id)), now, decrypt);
    });
  } catch {
    // report($e)
  }
}

/** What applyRetention() reads of an application whose scans it looks at (Application::withTrashed()->with('settings')). */
export interface RetentionApplication {
  uuid: string;
  docker_registry_image_name: string | null;
  docker_images_to_keep: number | null;
  /** Its finished deployments that are not previews, newest first. */
  deployments: ReadonlyArray<{ id: number; commit: string | null }>;
  /** Its existing previews' pull requests. */
  previews: readonly number[];
}

/**
 * applyRetention() over this server's rows (grouped by owner, newest first): the ids to delete. `applications` holds the
 * applications among the owners (by id); `retentionDisabled` is the server's disable_application_image_retention.
 */
export function planRetention(rows: readonly RetentionScanRow[], listed: Pick<RescanListing, "targets" | "runningRefs">, applications: ReadonlyMap<number, RetentionApplication>, retentionDisabled: boolean): number[] {
  const running = new Set<string>();
  for (const t of listed.targets) for (const o of t.owners) running.add(`${o.owner.morphClass}:${o.owner.id}:${t.imageId}`);
  const groups = new Map<string, RetentionScanRow[]>();
  for (const row of rows) {
    const key = `${row.resource_type}:${row.resource_id}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const remove: number[] = [];
  for (const [key, scans] of groups) {
    const first = scans[0]!;
    const app = first.resource_type === MORPH.application ? applications.get(first.resource_id) : undefined;
    let application: Parameters<typeof retentionDeletes>[2] = null;
    if (app !== undefined) {
      const repository = repositoryOf(app);
      const keep = retentionDisabled ? 0 : Math.max(0, app.docker_images_to_keep ?? 2);
      application = { repository, rollback: rollbackList(keep, repository, app.deployments, listed.runningRefs[key] ?? []), previews: app.previews };
    }
    remove.push(...retentionDeletes(scans, running, application));
  }
  return remove;
}

/** applyRetention(): only rows of this server; the running images, the rollback list and the latest scans stay. */
async function applyRetention(tx: SqlExecutor, serverId: string, listed: RescanListing): Promise<number> {
  const rows = await listServerScansForRetention(tx, serverId);
  const applications = new Map<number, RetentionApplication>();
  for (const id of new Set(rows.filter((r) => r.resource_type === MORPH.application).map((r) => r.resource_id))) {
    const app = await findRetentionApplication(tx, id);
    if (app === null) continue;
    applications.set(id, {
      ...app,
      deployments: await listFinishedDeploymentCommits(tx, id),
      previews: (await listPreviewPullRequests(tx, [id])).map((p) => p.pull_request_id),
    });
  }
  return deleteServerScans(tx, serverId, planRetention(rows, listed, applications, await serverImageRetentionDisabled(tx, serverId)));
}

/** cleanUp(): retention and the unused SBOMs under the lock; a busy lock skips a day. */
async function cleanUp(deps: ImageScanDeps, params: RescanParams, listingResult: RescanListing): Promise<"busy" | "done"> {
  const env = await scanEnvOf(deps, params.orgId, params.serverId);
  if (env === null) return "done";
  const lock = new ServerLock(env.store, env.server);
  if (!(await lock.acquire())) return "busy";
  try {
    await inOrg(deps, params.orgId, (tx) => applyRetention(tx, params.serverId, listingResult));
    // deleteUnusedSboms(): files first, then the rows no scan took meanwhile.
    const before = new Date(nowOf(deps).getTime() - SBOM_UNUSED_DAYS * DAY);
    const sboms = (await inOrg(deps, params.orgId, (tx) => listUnusedSboms(tx, params.serverId, before, MAX_SBOM_DELETES))).filter((s) => IMAGE_ID.test(s.image_id));
    if (sboms.length > 0) {
      const output = await env.remote(new ScannerCommands(env.server, env.runId()).deleteSboms(sboms.map((s) => s.image_id)), TIMEOUT_DEFAULT);
      if (parseOutput(output).exit_codes["sbom-delete"] === 0) {
        await inOrg(deps, params.orgId, (tx) => deleteUnusedSboms(tx, params.serverId, sboms.map((s) => s.id)));
      }
    }
  } catch {
    // report($e)
  } finally {
    await lock.release();
  }
  return "done";
}

export interface RescanSummary {
  ran: boolean;
  scanned: number;
  completed: number;
  errors: number;
  listed: boolean;
}

/** What follows a rescan: ScanHostPackagesJob::dispatch() (DP-217, image-scan/host-scan.ts). */
export interface RescanHooks {
  afterRescan?(deps: ImageScanDeps, params: RescanParams): Promise<void>;
}

/** ImageRescanJob over its attempts. */
export async function runImageRescanJob(steps: ImageScanSteps, deps: ImageScanDeps, params: RescanParams, hooks: RescanHooks = {}): Promise<RescanSummary> {
  const summary: RescanSummary = { ran: false, scanned: 0, completed: 0, errors: 0, listed: false };
  if ((await steps.do("can run", async () => String(await canRunOn(deps, params)))) !== "true") return summary;
  summary.ran = true;
  let database = false;
  const done = new Set<string>();
  let last: RescanListing | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const lastAttempt = attempt >= MAX_ATTEMPTS;
    if (!database) {
      const updated = await steps.do(`database attempt ${attempt}`, () => updateDatabase(deps, params));
      if (updated === "busy" && !lastAttempt) {
        await steps.sleep(`lock busy ${attempt}`, lockRetryDelay(attempt));
        continue;
      }
      database = true;
    }
    last = JSON.parse(await steps.do(`containers attempt ${attempt}`, async () => JSON.stringify(await listing(deps, params)))) as RescanListing | null;
    if (last === null) {
      await steps.do("result", async () => {
        const env = await scanEnvOf(deps, params.orgId, params.serverId);
        if (env !== null) await recordRescanResult(env.store, params.serverId, false, nowOf(deps));
        return "failed";
      });
      if (hooks.afterRescan) await hooks.afterRescan(deps, params);
      return summary;
    }
    summary.listed = true;
    let busy = false;
    for (const [index, target] of last.targets.entries()) {
      if (done.has(target.imageId)) continue;
      const outcomes = JSON.parse(await steps.do(`rescan ${index + 1} attempt ${attempt}`, async () => JSON.stringify(await rescanOnce(deps, params, target.imageId, target.owners, !lastAttempt)))) as ScanOutcome[] | null;
      if (outcomes === null) summary.errors++;
      else {
        if (!lastAttempt && outcomes.length > 0 && outcomes.every(lockWasBusy)) {
          busy = true;
          break;
        }
        summary.scanned += outcomes.length;
        summary.completed += outcomes.filter((o) => o.status === "completed").length;
        // rescan()'s notifyAfterScan(), then refreshCandidates() — one image after the other.
        for (const outcome of outcomes) {
          if (outcome.status !== "completed" || outcome.scanId === null) continue;
          const scanId = outcome.scanId;
          await steps.do(`after rescan ${index + 1} scan ${scanId} attempt ${attempt}`, async () => {
            await afterScan(deps, params.orgId, scanId);
            try {
              return await refreshCandidatesNow(deps, params.orgId, scanId);
            } catch {
              return "failed";
            }
          });
        }
      }
      done.add(target.imageId);
    }
    if (busy) {
      await steps.sleep(`lock busy ${attempt}`, lockRetryDelay(attempt));
      continue;
    }
    break;
  }
  const succeeded = summary.completed > 0 || (summary.scanned === 0 && summary.errors === 0);
  await steps.do("result", async () => {
    const env = await scanEnvOf(deps, params.orgId, params.serverId);
    if (env !== null) await recordRescanResult(env.store, params.serverId, succeeded, nowOf(deps));
    return succeeded ? "succeeded" : "failed";
  });
  await steps.do("ended ignores", async () => {
    await refreshCountsAfterEndedIgnores(deps, params.orgId);
    return "ok";
  });
  // A cut list would make running images look stopped.
  if (last !== null && !last.truncated) {
    const listed = last;
    await steps.do("clean up", () => cleanUp(deps, params, listed));
  }
  if (hooks.afterRescan) await hooks.afterRescan(deps, params);
  return summary;
}

// ── the cron ────────────────────────────────────────────────────────────────

export interface RescanDispatchSummary {
  due: number;
  dispatched: number;
  failed: number;
}

/** processServerTasks()'s daily rescan: the cron is read only for servers that can be scanned. */
export async function dispatchImageRescans(servers: readonly ServerToRescanRow[], workflow: ImageScanWorkflow, at: Date): Promise<RescanDispatchSummary> {
  const summary: RescanDispatchSummary = { due: 0, dispatched: 0, failed: 0 };
  for (const server of servers) {
    if (!server.can_run) continue;
    const occurrence = dueCronOccurrence(imageRescanCron(Number(server.id)), at, server.server_timezone, CATCH_UP_WINDOW_MINUTES);
    if (occurrence === null) continue;
    summary.due++;
    try {
      await workflow.create({ id: rescanInstanceId(server.uuid, occurrence), params: { kind: "image-rescan", orgId: server.org_id, serverId: server.id } });
      summary.dispatched++;
    } catch {
      // Started by an earlier tick of the same occurrence.
      summary.failed++;
    }
  }
  return summary;
}

/** The scheduled() handler's rescans: nothing without the executor and the server's Workflow. */
export async function runImageRescanCron(env: Env, at: Date): Promise<RescanDispatchSummary | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    const servers = await asPlatformAdmin(db, (tx) => listServersToRescan(tx));
    return await dispatchImageRescans(servers, { create: (options) => workflow.create(options) }, at);
  } finally {
    await db.dispose();
  }
}
