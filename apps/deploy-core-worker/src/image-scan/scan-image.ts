// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/ScanImage.php (handle, scan, the server lock, progress,
// databaseBuiltAt, inspectOrPull, inspect, checkDiskSpace, sbomAndReport, createSbom, report, complete, deploymentLink,
// upsert, failAfterInspect, failBeforeRow, unsavedFailure, rememberError, buildsImage, composeBuildsImage, imageName,
// runStep, assertSucceeded; DP-216: rescan, scanShared, progressAll), app/Services/ImageScan/ScanFailed.php and
// app/Enums/ImageScanErrorCode.php (Apache-2.0), modified.
//
// One local image of a server scanned with Syft and Grype and stored for a resource (DP-181); DP-216: one image ID
// rescanned for every resource that runs it, with one SBOM and one Grype run (rescanImage()). The engine is Coolify's
// ScanImage over two seams: `remote` (instant_remote_process with throwError false: the trimmed output or null) and
// `store` (the scan rows and the cache entries of deploy.image_scan_cache). The server lock is a lease row
// (`image-scan:{server_id}`, lockTtl()) that every Workflow instance reads in the database, so one scan or scanner change
// runs at a time per server, as Coolify's Cache::lock() across queue workers. A background scan never waits for the lock
// (lockWaitSeconds 0): the job retries later. Nothing here is logged; the batch output never leaves the step except as
// the scan's stored findings and packages, and a command list that carries registry credentials is never built here
// (only local images are scanned).
import { ImageRef } from "./image-ref.js";
import type { Finding } from "./finding.js";
import { parseGrypeReport, parseSyftPackages } from "./scan-parsers.js";
import {
  ScannerCommands,
  InvalidScannerArgument,
  SCAN_TIMEOUTS,
  grypeStepTimeout,
  lockTtl,
  parseOutput,
  readPayload,
  sbomStepTimeout,
  type ScannerServer,
  type StepResult,
} from "./scanner-commands.js";
import { mbSubstr, phpTrim } from "./php.js";

export type ImageScanErrorCode =
  | "disk_space"
  | "db_too_old"
  | "db_missing"
  | "timeout"
  | "out_of_memory"
  | "lock_busy"
  | "registry_auth"
  | "build_server_off"
  | "scanning_off"
  | "custom_command"
  | "image_missing"
  | "pull_failed"
  | "truncated"
  | "no_package_database"
  | "unknown";

const DETAIL_LIMIT = 1000;
export const LAST_ERROR_TTL_DAYS = 7;
const DB_MAX_AGE_DAYS = 5;
const DISK_RESERVE_BYTES = 1073741824;
const EXIT_TIMEOUT = [124, 137];
const EXIT_DOCKER_RUN = 125;

type Context = Record<string, string | number>;

/** ScanFailed: stops a scan with an error code; the detail is for the error log only. */
export class ScanFailed extends Error {
  constructor(
    readonly errorCode: ImageScanErrorCode,
    readonly context: Context = {},
    readonly detail: string | null = null,
  ) {
    super(detail === null ? errorCode : `${errorCode}: ${mbSubstr(detail, 0, DETAIL_LIMIT)}`);
  }

  errorContext(context: Context = {}): Context {
    const merged = { ...context, ...this.context };
    return this.detail === null ? merged : { ...merged, detail: mbSubstr(this.detail, 0, DETAIL_LIMIT) };
  }
}

/** ScanFailed::outputTail() */
export function outputTail(output: string | null): string {
  const text = phpTrim(output ?? "");
  if (text === "") return "(no output)";
  const points = [...text];
  return points.slice(Math.max(0, points.length - DETAIL_LIMIT / 2)).join("");
}

/** The owner of a scan row: an application, a service's application or database, or a standalone database. */
export interface ScanTarget {
  morphClass: string;
  id: number;
  uuid: string;
  name: string;
  isApplication: boolean;
}

/** The columns of a scan row the engine writes (the store's ImageScanValues). */
export interface ScanRowValues {
  serverId: string | number;
  imageSbomId?: number | null;
  repoDigest: string | null;
  imageRef: string;
  deploymentQueueId?: number | null;
  status: "completed" | "failed";
  errorCode: string | null;
  errorContextJson: string | null;
  summaryJson?: string | null;
  findingsJson?: string | null;
  buildsImage: boolean;
  isBaseline?: boolean;
  grypeDbBuiltAt?: Date | null;
  scanned?: boolean;
  /** DP-219: the base image of the final stage of a Dockerfile build (spec 7.4); undefined leaves the column as it is. */
  baseImageRef?: string | null;
}

/** What a scan reads and writes besides the server. */
export interface ScanStore {
  cacheGet(key: string): Promise<unknown>;
  cachePut(key: string, value: unknown, seconds: number): Promise<void>;
  cacheAdd(key: string, value: unknown, seconds: number): Promise<boolean>;
  cacheForget(key: string): Promise<void>;
  cacheForgetIf(key: string, field: string, expected: string): Promise<boolean>;
  hasCompletedScan(owner: ScanTarget): Promise<boolean>;
  findSbomId(imageId: string): Promise<number | null>;
  touchSbom(id: number): Promise<void>;
  saveSbom(row: { imageId: string; platform: string; packagesJson: string; packagesTruncated: boolean }): Promise<number>;
  findScan(owner: ScanTarget, imageId: string): Promise<{ id: number; deploymentQueueId: number | null; linkedPullRequestId: number | null } | null>;
  latestFinishedDeployment(applicationId: number): Promise<number | null>;
  firstOrCreateScan(owner: ScanTarget, imageId: string, values: ScanRowValues): Promise<{ id: number; uuid: string; created: boolean }>;
  updateScan(id: number, values: ScanRowValues): Promise<void>;
  /** ResourceScans::summaryFor() and SecurityStatus::store() of the stored row. */
  refreshSummary(scanId: number): Promise<void>;
}

export interface ScanEnv {
  server: ScannerServer & { id: string | number; transferredAway: boolean };
  /** instant_remote_process($commands, $server, throwError: false, timeout: $timeout) */
  remote(commands: string[], timeout: number): Promise<string | null>;
  store: ScanStore;
  now(): Date;
  /** DP-219: waits this many seconds; a deploy gate's wait for the server lock (ScanOptions.lockWaitSeconds) needs it. */
  pause?(seconds: number): Promise<void>;
  /** Str::lower(Str::random(24)) */
  runId(): string;
}

export interface ScanOptions {
  /** ImageScanPolicyResolver::for($resource, $server)->scanEnabled */
  scanEnabled: boolean;
  /** ScanImage::buildsImage($resource, $imageRef) */
  buildsImage: boolean;
  retryWhenBusy?: boolean;
  pullWhenMissing?: boolean;
  deploymentId?: number | null;
  /** DP-219: a deploy gate waits up to this long for the server lock; 0 (the default) tries once (background scans). */
  lockWaitSeconds?: number;
  /** DP-219: the base image of the final stage of a Dockerfile build (spec 7.4), stored on a completed scan. */
  baseImageRef?: string | null;
}

/** DP-219: how often a deploy gate that waits for the server lock tries it again (Laravel's Lock::block() tries every 250 ms). */
export const GATE_LOCK_POLL_SECONDS = 5;

/** What a scan answers: never secret, small enough for a Workflow step's result. */
export interface ScanOutcome {
  status: "completed" | "failed";
  errorCode: ImageScanErrorCode | null;
  /** Whether a row was written (a completed scan, or a Failed row of an image without one). */
  saved: boolean;
  scanId: number | null;
  scanUuid: string | null;
  /**
   * DP-219: the context of a failure's message (`error_context` without its detail, which is for the error log only):
   * the server's name, a number, the step. The deploy gate words its result with it.
   */
  errorContext?: Record<string, string | number>;
}

/** The context of a failure without its detail. */
const messageContext = (context: Context): Record<string, string | number> => Object.fromEntries(Object.entries(context).filter(([key]) => key !== "detail"));

// ── cache keys ──────────────────────────────────────────────────────────────

export const serverLockKey = (serverId: string | number): string => `image-scan:${serverId}`;
export const gateWaitingKey = (serverId: string | number): string => `image-scan:gate-waiting:${serverId}`;
export const progressKey = (owner: Pick<ScanTarget, "morphClass" | "id">): string => `image-scan:progress:${owner.morphClass}:${owner.id}`;
export const lastErrorKey = (owner: Pick<ScanTarget, "morphClass" | "id">): string => `image-scan:last-error:${owner.morphClass}:${owner.id}`;

/** Carbon's toIso8601String(): seconds and +00:00. */
export const iso8601 = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

const randomToken = (length: number): string => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
};
export const newRunId = (): string => randomToken(24);

/** ScanImage::serverLock(): the lease of the server, with its owner token. */
export class ServerLock {
  readonly owner = randomToken(40);
  constructor(
    private readonly store: Pick<ScanStore, "cacheAdd" | "cacheForgetIf" | "cacheGet">,
    private readonly server: ScanEnv["server"],
  ) {}

  /** acquireServerLock($lock, $server, 0): not while a deploy gate waits for it, else Lock::get(). */
  async acquire(): Promise<boolean> {
    if ((await this.store.cacheGet(gateWaitingKey(this.server.id))) !== null) return false;
    return this.store.cacheAdd(serverLockKey(this.server.id), { owner: this.owner }, lockTtl(this.server));
  }

  /**
   * DP-219, acquireServerLock($lock, $server, $lockWaitSeconds > 0): a deploy gate that has to wait marks the server with
   * gateWaitingKey(), so background scans leave the lock to it, and tries again every GATE_LOCK_POLL_SECONDS until the
   * wait is over; the mark goes when it stops waiting.
   */
  async acquireWaiting(cache: Pick<ScanStore, "cachePut" | "cacheForget">, waitSeconds: number, pause: (seconds: number) => Promise<void>, now: () => Date): Promise<boolean> {
    const take = () => this.store.cacheAdd(serverLockKey(this.server.id), { owner: this.owner }, lockTtl(this.server));
    if (await take()) return true;
    const deadline = now().getTime() + waitSeconds * 1000;
    await cache.cachePut(gateWaitingKey(this.server.id), true, waitSeconds + 5);
    try {
      while (now().getTime() < deadline) {
        await pause(Math.max(1, Math.min(GATE_LOCK_POLL_SECONDS, Math.ceil((deadline - now().getTime()) / 1000))));
        if (await take()) return true;
      }
      return false;
    } finally {
      await cache.cacheForget(gateWaitingKey(this.server.id));
    }
  }

  /** Lock::release(): only this owner's lease. */
  async release(): Promise<void> {
    await this.store.cacheForgetIf(serverLockKey(this.server.id), "owner", this.owner);
  }
}

/** ScanImage::checkDiskSpace(): `docker save` and the SBOM need image size × 2 + 1 GiB on the Docker root and on the scan directory. */
export async function checkDiskSpace(remote: ScanEnv["remote"], commands: ScannerCommands, imageSize: number): Promise<void> {
  const output = await remote(commands.diskFree(), SCAN_TIMEOUTS.default);
  const free = /(\d+) +(\d+)\s*$/.exec(output ?? "");
  if (free === null) throw new ScanFailed("unknown", {}, `could not read the free disk space: ${outputTail(output)}`);
  const needed = imageSize * 2 + DISK_RESERVE_BYTES;
  if (Number(free[1]) < needed || Number(free[2]) < needed) throw new ScanFailed("disk_space", { n: Math.ceil(needed / DISK_RESERVE_BYTES) }, `needed ${needed} bytes, free ${free[1]} and ${free[2]} bytes`);
}

// ── ScanImage ───────────────────────────────────────────────────────────────

interface InspectedImage {
  id: string;
  hex: string;
  repo_digest: string | null;
  platform: string;
  size: number;
}

/** ScanImage::handle(): never throws for scan problems; a failure is an unsaved Failed scan, or a Failed row of a new image. */
export async function scanImage(env: ScanEnv, owner: ScanTarget, imageRef: string, options: ScanOptions): Promise<ScanOutcome> {
  const run = new ScanRun(env, owner, imageRef, options);
  return run.handle();
}

/** One resource that runs the image ID, with the image ref of its container and its policy and builder. */
export interface RescanTarget {
  owner: ScanTarget;
  imageRef: string;
  /** ImageScanPolicyResolver::for($resource, $server)->scanEnabled */
  scanEnabled: boolean;
  buildsImage: boolean;
}

/**
 * DP-216: ScanImage::rescan() — one local image ID rescanned for every resource that runs it on the server: one SBOM and
 * one Grype run under the server lock, then the row of each resource. Never throws for scan problems; a failure is
 * recorded per resource as in scanImage(). Targets whose scanning is off are left out.
 */
export async function rescanImage(env: ScanEnv, imageId: string, targets: readonly RescanTarget[], retryWhenBusy = false): Promise<ScanOutcome[]> {
  if (env.server.transferredAway) return [];
  const enabled = targets.filter((t) => t.scanEnabled);
  if (enabled.length === 0) return [];
  const runId = env.runId();
  const shared: ScanEnv = { ...env, runId: () => runId };
  const runs = enabled.map((t) => new ScanRun(shared, t.owner, t.imageRef, { scanEnabled: true, buildsImage: t.buildsImage, retryWhenBusy }));
  const out: ScanOutcome[] = [];
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) {
    for (const run of runs) out.push(await run.stopped("unknown", "invalid image ID", false));
    return out;
  }
  const lock = new ServerLock(env.store, env.server);
  if (!(await lock.acquire())) {
    for (const run of runs) out.push(await run.stopped("lock_busy", null, retryWhenBusy));
    return out;
  }
  try {
    return await runs[0]!.scanShared(runs, imageId);
  } finally {
    await lock.release();
  }
}

class ScanRun {
  private readonly runId: string;
  private readonly startedAt: Date;
  private readonly ttl: number;
  private readonly context: Context;

  constructor(
    private readonly env: ScanEnv,
    private readonly owner: ScanTarget,
    private readonly imageRef: string,
    private readonly options: ScanOptions,
  ) {
    this.runId = env.runId();
    this.startedAt = env.now();
    this.ttl = lockTtl(env.server);
    this.context = { server: env.server.name };
  }

  async handle(): Promise<ScanOutcome> {
    const { server } = this.env;
    if (server.transferredAway || !this.options.scanEnabled) return unsaved("scanning_off", this.context);
    if (ImageRef.tryParse(this.imageRef) === null) {
      const failure = new ScanFailed("unknown", {}, `invalid image reference '${this.imageRef}' of ${this.owner.name}: Invalid image reference.`);
      return this.failBeforeRow("unknown", failure.errorContext(this.context));
    }
    const lock = new ServerLock(this.env.store, server);
    const wait = this.options.lockWaitSeconds ?? 0;
    const pause = this.env.pause;
    const acquired = wait > 0 && pause !== undefined ? await lock.acquireWaiting(this.env.store, wait, (s) => pause(s), () => this.env.now()) : await lock.acquire();
    if (!acquired) return this.options.retryWhenBusy ? unsaved("lock_busy", this.context) : this.failBeforeRow("lock_busy", this.context);
    try {
      return await this.scan();
    } finally {
      await lock.release();
    }
  }

  private async scan(): Promise<ScanOutcome> {
    const { server, store } = this.env;
    const commands = new ScannerCommands(server, this.runId);
    const isBaseline = !(await store.hasCompletedScan(this.owner));
    let image: InspectedImage | null = null;
    try {
      await this.progress("database");
      const databaseBuiltAt = await this.databaseBuiltAt(commands);
      await this.progress("inspect");
      image = await this.inspectOrPull(commands);
      await this.progress("sbom");
      const [sbomId, grype] = await this.sbomAndReport(commands, image);
      return await this.complete(sbomId, this.report(grype), image, databaseBuiltAt, isBaseline);
    } catch (e) {
      const failure = e instanceof ScanFailed ? e : new ScanFailed("unknown", {}, `${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}`);
      if (!(e instanceof ScanFailed)) {
        await this.rememberError("unknown", failure.errorContext(this.context));
        throw e;
      }
      const errorContext = failure.errorContext(this.context);
      return image === null ? await this.failBeforeRow(failure.errorCode, errorContext) : await this.failAfterInspect(image, failure.errorCode, errorContext);
    } finally {
      await this.forgetProgress();
      await this.env.remote(commands.cleanup(), SCAN_TIMEOUTS.default);
    }
  }

  /** DP-216: the other owners of a shared rescan (progressAll()); and the reference `docker save` reads (the image ID). */
  private peers: ScanRun[] = [];
  private sbomRef: string | null = null;

  private async progress(stage: string): Promise<void> {
    for (const run of [this, ...this.peers]) await this.env.store.cachePut(progressKey(run.owner), { run_id: run.runId, stage, started_at: iso8601(run.startedAt) }, run.ttl);
  }

  /** ScanImage::rescan() under the lock (scanShared()): one SBOM and one Grype run of the image ID, then each owner's row. */
  async scanShared(runs: ScanRun[], imageId: string): Promise<ScanOutcome[]> {
    const { server, store } = this.env;
    this.peers = runs.filter((r) => r !== this);
    this.sbomRef = imageId;
    const commands = new ScannerCommands(server, this.runId);
    const isBaseline: boolean[] = [];
    for (const run of runs) isBaseline.push(!(await store.hasCompletedScan(run.owner)));
    let image: InspectedImage | null = null;
    try {
      await this.progress("database");
      const databaseBuiltAt = await this.databaseBuiltAt(commands);
      await this.progress("inspect");
      // By ID, not by a tag that can point to another image by now.
      image = await this.inspect(commands, imageId);
      if (image.id !== imageId) {
        image = null;
        throw new ScanFailed("image_missing");
      }
      await this.progress("sbom");
      const [sbomId, grype] = await this.sbomAndReport(commands, image);
      const report = this.report(grype);
      const out: ScanOutcome[] = [];
      for (const [index, run] of runs.entries()) out.push(await run.complete(sbomId, report, image, databaseBuiltAt, isBaseline[index]!));
      return out;
    } catch (e) {
      if (!(e instanceof ScanFailed)) {
        const failure = new ScanFailed("unknown", {}, `${e instanceof Error ? e.name : "Error"}: ${e instanceof Error ? e.message : String(e)}`);
        for (const run of runs) await run.rememberError("unknown", failure.errorContext(run.context));
        throw e;
      }
      const out: ScanOutcome[] = [];
      for (const run of runs) {
        const context = e.errorContext(run.context);
        out.push(image === null ? await run.failBeforeRow(e.errorCode, context) : await run.failAfterInspect(image, e.errorCode, context));
      }
      return out;
    } finally {
      for (const run of runs) await run.forgetProgress();
      await this.env.remote(commands.cleanup(), SCAN_TIMEOUTS.default);
    }
  }

  /** A run that stopped before the scan (an invalid image ID, a busy lock): its unsaved failure, or its last error as well. */
  async stopped(code: ImageScanErrorCode, detail: string | null, unsavedOnly: boolean): Promise<ScanOutcome> {
    if (unsavedOnly) return unsaved(code);
    return this.failBeforeRow(code, detail === null ? this.context : new ScanFailed(code, {}, detail).errorContext(this.context));
  }

  private async databaseBuiltAt(commands: ScannerCommands): Promise<Date> {
    return databaseBuiltAt(this.env, commands);
  }

  private async inspectOrPull(commands: ScannerCommands): Promise<InspectedImage> {
    try {
      return await this.inspect(commands);
    } catch (e) {
      if (!(e instanceof ScanFailed) || e.errorCode !== "image_missing" || !this.options.pullWhenMissing || this.options.buildsImage) throw e;
    }
    await this.progress("pull");
    const result = await this.runStep(commands.pull(this.imageRef), "pull", SCAN_TIMEOUTS.pull);
    if (result.code !== 0) throw new ScanFailed(EXIT_TIMEOUT.includes(result.code) ? "timeout" : "pull_failed", {}, `step pull exited with code ${result.code}`);
    await this.progress("inspect");
    return this.inspect(commands);
  }

  private async inspect(commands: ScannerCommands, ref: string = this.imageRef): Promise<InspectedImage> {
    const result = await this.runStep(commands.inspect(ref), "inspect", SCAN_TIMEOUTS.default);
    if (result.code !== 0) throw new ScanFailed("image_missing", {}, `step inspect exited with code ${result.code}`);
    const parts = phpTrim(result.payload).split("|");
    const id = parts.length === 4 ? /^sha256:([a-f0-9]{64})$/.exec(parts[0]!) : null;
    if (parts.length !== 4 || id === null || !/^[a-z0-9]+\/[a-z0-9_]+$/.test(parts[2]!) || !/^\d{1,18}$/.test(parts[3]!)) {
      throw new ScanFailed("unknown", {}, `unexpected docker image inspect output: ${outputTail(result.payload)}`);
    }
    const repoDigest = parts[1]!.slice(parts[1]!.lastIndexOf("@") + 1);
    return { id: parts[0]!, hex: id[1]!, repo_digest: parts[1]!.includes("@") && ImageRef.isValidDigest(repoDigest) ? repoDigest : null, platform: parts[2]!, size: Number(parts[3]) };
  }

  private async checkDiskSpace(commands: ScannerCommands, imageSize: number): Promise<void> {
    await checkDiskSpace(this.env.remote, commands, imageSize);
  }

  /** Reuses the SBOM of the image on this server; a file that is gone is created again and its row updated in place. */
  private async sbomAndReport(commands: ScannerCommands, image: InspectedImage): Promise<[number, StepResult]> {
    const { store, server } = this.env;
    const existing = await store.findSbomId(image.id);
    if (existing !== null) {
      await this.progress("vulnerabilities");
      const grype = await this.runStep(commands.grype(image.hex), "grype", grypeStepTimeout(server));
      if (grype.code !== EXIT_DOCKER_RUN) {
        assertSucceeded(grype, "grype");
        await store.touchSbom(existing);
        return [existing, grype];
      }
      await this.progress("sbom");
    }
    const sbomId = await this.createSbom(commands, image);
    await this.progress("vulnerabilities");
    const grype = await this.runStep(commands.grype(image.hex), "grype", grypeStepTimeout(server));
    assertSucceeded(grype, "grype");
    return [sbomId, grype];
  }

  private async createSbom(commands: ScannerCommands, image: InspectedImage): Promise<number> {
    await this.checkDiskSpace(commands, image.size);
    const result = await this.runStep(commands.sbomFromLocal(this.sbomRef ?? this.imageRef, image.hex), "save", sbomStepTimeout(this.env.server));
    assertSucceeded(result, "save");
    assertSucceeded(result, "sbom");
    const packages = await this.runStep(commands.packages(image.hex), "packages", SCAN_TIMEOUTS.packages);
    assertSucceeded(packages, "packages");
    const [payload, cut] = readPayload(packages);
    const parsed = parseSyftPackages(payload);
    return this.env.store.saveSbom({ imageId: image.id, platform: image.platform, packagesJson: JSON.stringify(parsed.packages), packagesTruncated: parsed.truncated || cut });
  }

  /** Findings of the Grype output, sorted by risk. */
  private report(grype: StepResult): { findings: Finding[]; eol: { name: string; version: string } | null; truncated: boolean } {
    const [payload, cut] = readPayload(grype);
    const report = parseGrypeReport(payload);
    const findings = [...report.findings].sort((a, b) => (b.risk ?? 0) - (a.risk ?? 0));
    return { findings, eol: report.eol, truncated: report.truncated || cut };
  }

  private async complete(sbomId: number, report: ReturnType<ScanRun["report"]>, image: InspectedImage, databaseBuiltAt: Date, isBaseline: boolean): Promise<ScanOutcome> {
    const { store, server } = this.env;
    const existing = await store.findScan(this.owner, image.id);
    const link = await this.deploymentLink(existing);
    const values: ScanRowValues = {
      serverId: server.id,
      imageSbomId: sbomId,
      repoDigest: image.repo_digest,
      imageRef: mbSubstr(this.imageRef, 0, 512),
      ...(link === undefined ? {} : { deploymentQueueId: link }),
      // DP-219: validBaseImageRef() — a reference ImageRef accepts, of at most 512 characters.
      ...(validBaseImageRef(this.options.baseImageRef ?? null) === null ? {} : { baseImageRef: this.options.baseImageRef! }),
      status: "completed",
      errorCode: null,
      errorContextJson: null,
      // The summary's own facts; refreshSummary() adds the ignored count and the security status (SecurityStatus::store()).
      summaryJson: JSON.stringify({ eol_distro: report.eol, truncated: report.truncated }),
      findingsJson: JSON.stringify(report.findings),
      buildsImage: this.options.buildsImage,
      isBaseline,
      grypeDbBuiltAt: databaseBuiltAt,
      scanned: true,
    };
    const scan = await store.firstOrCreateScan(this.owner, image.id, values);
    if (!scan.created) await store.updateScan(scan.id, values);
    await store.refreshSummary(scan.id);
    await store.cacheForget(lastErrorKey(this.owner));
    await this.forgetProgress();
    return { status: "completed", errorCode: null, saved: true, scanId: scan.id, scanUuid: scan.uuid };
  }

  /** The latest finished deployment of an application joins a scan without one, unless the row is a newer deployment's or a preview's. */
  private async deploymentLink(existing: Awaited<ReturnType<ScanStore["findScan"]>>): Promise<number | undefined> {
    const linked = existing?.deploymentQueueId ?? null;
    const linkedToPreview = linked !== null && (existing?.linkedPullRequestId ?? 0) !== 0;
    const deploymentId = this.options.deploymentId ?? null;
    if (deploymentId !== null) return deploymentId;
    if (!this.owner.isApplication || linkedToPreview) return undefined;
    const latest = await this.env.store.latestFinishedDeployment(this.owner.id);
    return latest === null || (linked !== null && linked >= latest) ? undefined : latest;
  }

  /** Keeps an existing row of the image (and its results); saves a Failed row only for an image without one. */
  private async failAfterInspect(image: InspectedImage, code: ImageScanErrorCode, context: Context): Promise<ScanOutcome> {
    const values: ScanRowValues = {
      serverId: this.env.server.id,
      repoDigest: image.repo_digest,
      imageRef: mbSubstr(this.imageRef, 0, 512),
      deploymentQueueId: this.options.deploymentId ?? null,
      status: "failed",
      errorCode: code,
      errorContextJson: JSON.stringify(context),
      buildsImage: this.options.buildsImage,
    };
    let scan: { id: number; uuid: string; created: boolean } | null;
    try {
      scan = await this.env.store.firstOrCreateScan(this.owner, image.id, values);
    } catch {
      scan = null;
    }
    if (scan === null || !scan.created) return this.failBeforeRow(code, context);
    await this.rememberError(code, context);
    await this.forgetProgress();
    return { status: "failed", errorCode: code, saved: true, scanId: scan.id, scanUuid: scan.uuid, errorContext: messageContext(context) };
  }

  private async failBeforeRow(code: ImageScanErrorCode, context: Context): Promise<ScanOutcome> {
    // Another run of the resource is scanning: its progress stays, and a busy lock is not its error.
    const progress = await this.env.store.cacheGet(progressKey(this.owner));
    const otherRun = typeof progress === "object" && progress !== null ? (progress as Record<string, unknown>).run_id : null;
    const otherRunActive = typeof otherRun === "string" && otherRun !== this.runId;
    if (!(otherRunActive && code === "lock_busy")) await this.rememberError(code, context);
    await this.forgetProgress();
    return unsaved(code, context);
  }

  private async forgetProgress(): Promise<void> {
    await this.env.store.cacheForgetIf(progressKey(this.owner), "run_id", this.runId);
  }

  private async rememberError(code: ImageScanErrorCode, context: Context): Promise<void> {
    await this.env.store.cachePut(lastErrorKey(this.owner), { code, context, at: iso8601(this.env.now()) }, LAST_ERROR_TTL_DAYS * 86_400);
  }

  private async runStep(commands: string[], step: string, timeout: number): Promise<StepResult> {
    return runStep(this.env.remote, commands, step, timeout);
  }
}

/** ScanImage::validBaseImageRef() */
const validBaseImageRef = (ref: string | null): string | null => (ref === null || [...ref].length > 512 || ImageRef.tryParse(ref) === null ? null : ref);

const unsaved = (code: ImageScanErrorCode, context: Context = {}): ScanOutcome => ({ status: "failed", errorCode: code, saved: false, scanId: null, scanUuid: null, errorContext: messageContext(context) });

/** ScanImage::runStep(): one batch and the exit code of $step; no output or no marker means it did not run. */
export async function runStep(remote: ScanEnv["remote"], commands: string[], step: string, timeout: number): Promise<StepResult> {
  const output = await remote(commands, timeout);
  const parsed = parseOutput(output);
  if (output === null || phpTrim(output) === "" || !(step in parsed.exit_codes)) {
    throw new ScanFailed("unknown", {}, `step ${step} did not report an exit code (the command did not run or the SSH connection failed), output: ${outputTail(output)}`);
  }
  return { code: parsed.exit_codes[step]!, size: parsed.sizes[step] ?? null, payload: parsed.payload, exit_codes: parsed.exit_codes, oom: parsed.oom };
}

async function databaseStatus(env: Pick<ScanEnv, "remote" | "server">, commands: ScannerCommands): Promise<Date | null> {
  const result = await runStep(env.remote, commands.dbStatus(), "db-status", grypeStepTimeout(env.server));
  if (EXIT_TIMEOUT.includes(result.code)) throw new ScanFailed("timeout", { step: "db-status" }, `step db-status exited with code ${result.code} (timeout)`);
  let status: unknown = null;
  if (result.code === 0) {
    try {
      status = JSON.parse(result.payload);
    } catch {
      status = null;
    }
  }
  const built = typeof status === "object" && status !== null && !Array.isArray(status) && (status as Record<string, unknown>).valid === true ? (status as Record<string, unknown>).built : null;
  if (typeof built !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(built)) return null;
  return new Date(built);
}

/** ScanImage::databaseBuiltAt(): updates a missing database once; Grype refuses a database older than 5 days. */
export async function databaseBuiltAt(env: Pick<ScanEnv, "remote" | "server" | "now">, commands: ScannerCommands): Promise<Date> {
  let builtAt = await databaseStatus(env, commands);
  if (builtAt === null) {
    await env.remote(commands.dbUpdate(), SCAN_TIMEOUTS.dbUpdate);
    builtAt = await databaseStatus(env, commands);
    if (builtAt === null) throw new ScanFailed("db_missing", {}, "no valid vulnerability database after the update");
  }
  const now = env.now();
  if (builtAt.getTime() < now.getTime() - DB_MAX_AGE_DAYS * 86_400_000) throw new ScanFailed("db_too_old", { n: Math.floor((now.getTime() - builtAt.getTime()) / 86_400_000) });
  return builtAt;
}

/** ScanImage::lockWasBusy() */
export const lockWasBusy = (outcome: ScanOutcome): boolean => !outcome.saved && outcome.status === "failed" && outcome.errorCode === "lock_busy";

/** ScanImage::assertSucceeded(): Docker's own OOMKilled means out of memory; a 137 without it was a `timeout` kill. */
export function assertSucceeded(result: Pick<StepResult, "exit_codes" | "oom">, step: string): void {
  const code = result.exit_codes[step] ?? null;
  if (code !== 0 && step !== "save" && result.oom.includes(step)) throw new ScanFailed("out_of_memory", { step }, `step ${step} was killed because it ran out of memory`);
  if (code !== null && EXIT_TIMEOUT.includes(code)) throw new ScanFailed("timeout", { step }, `step ${step} exited with code ${code} (timeout)`);
  if (code !== 0) throw new ScanFailed("unknown", {}, `step ${step} exited with code ${code ?? "none"}, all exit codes: ${JSON.stringify(Object.keys(result.exit_codes).length === 0 ? [] : result.exit_codes)}`);
}

// ── buildsImage ─────────────────────────────────────────────────────────────

/** What buildsImage() reads of an application. */
export interface BuildsImageApplication {
  uuid: string;
  buildPack: string;
  dockerCompose: string | null;
  dockerComposeRaw: string | null;
  imageBuildsByTeam: boolean | null;
}

/** ScanImage::imageName(): the reference without tag and digest, lower case. */
export function scanImageName(imageRef: string): string {
  const name = phpTrim(imageRef.split("@", 1)[0]!).toLowerCase();
  return name.replace(/:[^/]*$/, "");
}

/**
 * ScanImage::buildsImage(): Coolify builds the images of Dockerfile, Nixpacks, Railpack and static apps, and a Compose
 * image of a service with `build`; a Docker image app's image is the team's unless it says otherwise or it is a Docker Hub
 * official image. Not an application: never. `composeServices` gives the `image` and `build` of each service of the
 * parsed Compose file (null when it does not parse).
 */
export function buildsImage(application: BuildsImageApplication | null, imageRef: string, composeServices: (() => Array<{ image: unknown; build: unknown } | null> | null) | null = null): boolean {
  if (application === null) return false;
  if (application.buildPack === "dockercompose") {
    const name = scanImageName(imageRef);
    if (application.uuid !== "" && name.startsWith(`${application.uuid.toLowerCase()}_`)) return true;
    for (const service of composeServices?.() ?? []) {
      if (service === null) continue;
      const { image, build } = service;
      if (build !== undefined && build !== null && typeof image === "string" && image !== "" && scanImageName(image) === name) return true;
    }
    return false;
  }
  if (application.buildPack !== "dockerimage") return true;
  if (application.imageBuildsByTeam !== null) return application.imageBuildsByTeam;
  const parsed = ImageRef.tryParse(imageRef);
  return parsed === null ? true : !parsed.isDockerOfficial();
}

export { InvalidScannerArgument };
