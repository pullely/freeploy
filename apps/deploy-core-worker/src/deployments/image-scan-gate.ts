// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/DeploymentImageScan.php, app/Services/ImageScan/SecurityCard.php
// (blockedImageAction) and app/Actions/ImageScan/ScanImage.php (gateScanReserveSeconds, GATE_LOCK_WAIT_SECONDS)
// (Apache-2.0), modified.
//
// The image scan steps of one application deployment (DP-219): the deploy gate (spec 15.8), the start pins of a security
// update, and the scan after the start. ApplicationDeploymentJob creates one DeploymentImageScan per job and calls it at
// fixed points; the engine (engine.ts) calls this one at the same points, each call delimited there by a "DP-219" comment:
//
//   rolling_update()            applyStartPin(), then checkGate(production image)       before the deploy phase
//   start_by_compose_file()     pinnedImage() / startPinned(): no pull of the Docker image
//   build_image() and the other builds of a Dockerfile: rememberDockerfileBaseImage()
//   deploy_docker_compose_buildpack()  forgetStaleComposeImageOverrides() after the file is read, applyComposeStartPins()
//                               after the pull, checkComposeGate() before the running containers stop
//   post_deployment()           linkReusedScans() once the deployment finished, then dispatchScanAfterStart() and
//                               refreshSecurity(); just_restart() links the reused scans too
//
// What it keeps between the engine's steps is ImageScanState (in EngineState.imageScan): image references, digests, scan
// ids and the gate's result — nothing secret. What it reads and writes is behind ImageScanGateDeps (the scans and their
// data, the deployment's gate columns, the start pins, the scan jobs), so the engine's replay of Coolify's goldens gives
// it a store of its own. Departures: the gate waits for the server lock in polls of GATE_LOCK_POLL_SECONDS (Laravel's
// Lock::block() polls every 250 ms); its time budget counts from the deployment's creation and Coolify's default deployment
// timeout (3600 s), as a Workflow has no handle() start; "Deploy anyway" has no audit log entry and names the user only
// when ImageScanGateDeps can (Freeploy keeps no users in this schema).
import { escapeshellarg } from "./php.js";
import { serverDockerConfigPrefix } from "../servers/proxy.js";
import { ImageRef } from "../image-scan/image-ref.js";
import { finalStage } from "../image-scan/dockerfile-base-image.js";
import { MORPH, type ApplicationModel, type ImageScanRow, type ScanData, type ScanServer } from "../image-scan/model.js";
import { dataGet, isRecord, phpTrim } from "../image-scan/php.js";
import { isAllowedFor, isScanOn, offState, policyFor, type ResolvedImageScanPolicy } from "../image-scan/policy.js";
import { currentFor } from "../image-scan/resource-scans.js";
import { IgnoreMatcher, RelevanceRules } from "../image-scan/rules.js";
import { buildsImage, lockWasBusy, scanImage, scanImageName, type ImageScanErrorCode, type ScanEnv, type ScanOutcome, type ScanStore, type ScanTarget } from "../image-scan/scan-image.js";
import { gateScanReserveSeconds, lockTtl, type ScannerServer } from "../image-scan/scanner-commands.js";
import { evaluate, logLines, stored, type ErrorContext, type StoredGateResult } from "../image-scan/security-gate.js";
import { forScan, primaryOf } from "../image-scan/security-status.js";
import { startPinCommands, startPinsFor, type StartPins } from "../image-scan/start-pin.js";
import { parseYaml, dumpYaml } from "../compose/yaml.js";
import { PhpArray, type PhpValue } from "../compose/php.js";

/** ScanImage::GATE_LOCK_WAIT_SECONDS: one wait of a deploy gate for the server lock; it waits again while the lock is busy. */
export const GATE_LOCK_WAIT_SECONDS = 120;
/** Coolify's default deployment timeout (server_settings.dynamic_timeout), the gate's budget. */
export const GATE_DEPLOYMENT_TIMEOUT_SECONDS = 3600;

/** What the steps keep between the engine's steps. */
export interface ImageScanState {
  /** The worst gate result of this deployment (blocked, then error, then pass), as stored on the deployment. */
  gateResult: StoredGateResult | null;
  /** The gate decided for the whole deployment ("Deploy anyway", a rollback, or a scan that cannot run). */
  gateSettled: boolean;
  /** Images whose scan ran or was reused before the start, so they need no scan after it. */
  scannedImages: string[];
  /** The repo digest reference that replaces the image tag in the compose file. */
  pinnedImage: string | null;
  /** The scanned build of a "Pull latest" security update has the image tag now, so no pull may replace it. */
  startPinned: boolean;
  /** The base image of the final stage of a Dockerfile build (spec 7.4). */
  baseImageRef: string | null;
  /** Compose images that the gate checked on the server. */
  checkedImages: string[];
  /** IDs of stored scans the gate reused; they join this deployment when it finishes. */
  reusedScans: number[];
  /** The images of a Compose deployment's file (generated_docker_compose), for the scan after the start. */
  composeImages?: string[];
  /** The gate wrote the Compose file again with `pull_policy: never` for the checked images: a later write of it does too. */
  pullPolicyNever?: boolean;
}

export const initialImageScanState = (): ImageScanState => ({ gateResult: null, gateSettled: false, scannedImages: [], pinnedImage: null, startPinned: false, baseImageRef: null, checkedImages: [], reusedScans: [] });

/** The application as image scanning reads it, with the data of its scans (findings included), read now. */
export interface GateData {
  application: ApplicationModel;
  data: ScanData;
  /** application_settings.image_builds_by_team (ScanImage::buildsImage()). */
  imageBuildsByTeam: boolean | null;
}

/** The deployment's gate columns, and those of the deployment that queued it. */
export interface DeploymentGateColumns {
  bypassedBy: number | null;
  result: unknown;
  hasParent: boolean;
  parentBypassedBy: number | null;
  parentResult: unknown;
}

/** What the steps read and write. Every call is its own transaction. */
export interface ImageScanGateDeps {
  load(): Promise<GateData | null>;
  /** A server's scan setting (ImageScanPolicyResolver reads `is_image_scan_enabled`). */
  scanServer(serverId: number): Promise<ScanServer | null>;
  /** A server as the scanner reads it (its limits), for the scan and the gate's time budget. */
  scannerServer(serverId: number): Promise<(ScannerServer & { id: string | number; transferredAway: boolean }) | null>;
  /** The store of a scan on that server (ScanImage's rows and cache entries). */
  scanStore(serverId: number): ScanStore;
  hasEarlierFinishedDeployment(): Promise<boolean>;
  /** A finished deployment of the application ran this commit, for this pull request. */
  commitRanBefore(commit: string, pullRequestId: number): Promise<boolean>;
  /** The other deployments of the application, not previews, that the gate blocked: their ids and stored image IDs. */
  blockedDeployments(): Promise<Array<{ id: number; imageId: string | null }>>;
  gateColumns(): Promise<DeploymentGateColumns | null>;
  /** The name of the user who chose "Deploy anyway"; null when it is not known. */
  userName?(userId: number): Promise<string | null>;
  saveGateResult(resultJson: string): Promise<void>;
  /** The deployment's status now. */
  deploymentStatus(): Promise<string | null>;
  /** The reused scans join the deployment. */
  linkScans(scanIds: number[]): Promise<void>;
  /** ResourceScans::refreshSummaries() of these scans. */
  refreshSummaries(scanIds: number[]): Promise<void>;
  /** Application::forgetStaleComposeImageOverrides(): the stored overrides to keep (null: none), when they changed. */
  saveComposeImageOverrides(overridesJson: string | null): Promise<void>;
  /** ImageStartPin::take($application, $serverId). */
  takeStartPins(serverId: number): Promise<StartPins>;
  /** ScanImage::notifyAfterScan() of a completed scan (ScanNotifications::afterScan()); errors are reported, never thrown. */
  afterScan(scanId: number): Promise<void>;
  /** RefreshCandidatesJob::queueCheck() of the scan when RefreshCandidates::shouldRefresh(). */
  queueCandidates(scanId: number): Promise<void>;
  /** ScanResourceImagesJob::dispatch($application, $deploymentId, $images, false, $baseImageRef). */
  dispatchScan(imageRefs: string[], baseImageRef: string | null): Promise<void>;
  /** A wait of the gate for the server lock. */
  pause(seconds: number): Promise<void>;
  /** Str::lower(Str::random(24)): a scan's run ID. */
  runId(): string;
}

/** One command of execute_remote_command(). */
export interface GateCommand {
  command: string;
  hidden?: boolean;
  ignoreErrors?: boolean;
  save?: string;
  append?: boolean;
  input?: string;
}

/** What the steps read of the job, when they run, and what they do through it. */
export interface GateJob {
  deploymentId: number;
  deploymentUuid: string;
  pullRequestId: number;
  commit: string;
  rollback: boolean;
  /** $this->skip_build */
  skipBuild(): boolean;
  isThisAdditionalServer: boolean;
  /** $this->server: the deployment's server, or the build server while the job is there. */
  server(): { id: number; name: string; user: string };
  /** $this->mainServer: the deployment's server. */
  mainServer: { id: number; name: string; isSwarm: boolean };
  useBuildServer(): boolean;
  buildServer(): { id: number; name: string } | null;
  productionImageName(): string | null;
  containerName: string;
  customStartCommand: string | null;
  customBuildCommand: string | null;
  /** The application's own Dockerfile (a pasted one), and its build target. */
  dockerfile: string | null;
  dockerfileTarget: string | null;
  saved(name: string): string | undefined;
  /** When the job started (for the gate's time budget). */
  startedAt: Date | null;
  now(): Date;
  run(...commands: GateCommand[]): Promise<void>;
  /** instant_remote_process($commands, $server, throwError: false) on the job's server. */
  instant(commands: string[]): Promise<string | null>;
  log(message: string, type?: "stdout" | "stderr"): Promise<void>;
  checkForCancellation(): Promise<void>;
  /** A DeploymentException (a command that failed, a cancel): the gate lets it through. */
  isDeploymentException(error: unknown): boolean;
  /** DeploymentException::alreadyLogged($message) */
  blocked(message: string): Error;
  /** pinCompose(): the image of the application's service in the job's Compose file; false when it has no such service. */
  pinCompose(image: string): Promise<boolean>;
}

const truthyText = (value: string | null | undefined): value is string => value !== null && value !== undefined && phpTrim(value) !== "";

/** The gate's result rank: blocked, then error, then pass. */
const rank = (r: Pick<StoredGateResult, "blocked" | "error"> | null): number => (r === null ? -1 : r.blocked ? 2 : r.error !== null ? 1 : 0);

/** The services of a Compose file and their images, as Yaml::parse() reads it; null when it does not parse. */
function composeServices(yaml: string): PhpArray | null {
  try {
    const compose = parseYaml(yaml);
    const services = compose instanceof PhpArray ? compose.get("services") : undefined;
    return services instanceof PhpArray ? services : new PhpArray();
  } catch {
    return null;
  }
}

/** The images of a Compose file's services: strings that are not empty, once each, in order. */
export function composeImagesOf(yaml: string): string[] {
  const services = composeServices(yaml);
  if (services === null) return [];
  const images: string[] = [];
  for (const service of services.values()) {
    const image = service instanceof PhpArray ? service.get("image") : undefined;
    if (typeof image === "string" && image !== "" && !images.includes(image)) images.push(image);
  }
  return images;
}

/**
 * checkComposeGate()'s file: Yaml::parse() of the Compose file, `pull_policy: never` for each service whose image the gate
 * checked (so Compose cannot pull another image for it), and Yaml::dump($compose, 10).
 */
export function withPullPolicyNever(yaml: string, checkedImages: readonly string[]): string {
  const compose = parseYaml(yaml);
  const all = compose instanceof PhpArray ? compose.get("services") : undefined;
  if (all instanceof PhpArray) {
    for (const [name, service] of all.entries()) {
      const image = service instanceof PhpArray ? service.get("image") : undefined;
      if (service instanceof PhpArray && checkedImages.includes(image === undefined || image === null ? "" : String(image))) {
        service.set("pull_policy", "never");
        all.set(name, service);
      }
    }
  }
  return dumpYaml(compose, 10, 4);
}

/** DeploymentImageScan, for one step of the engine. */
export class DeploymentImageScan {
  private loaded: GateData | null | undefined;
  private rollbackRan: boolean | null = null;
  private blockedIds: string[] | null = null;
  private columns: DeploymentGateColumns | null | undefined;

  constructor(
    private readonly deps: ImageScanGateDeps,
    private readonly job: GateJob,
    readonly state: ImageScanState,
  ) {}

  /** The repo digest that the start uses instead of the tag, set by the gate. */
  pinnedImage(): string | null {
    return this.state.pinnedImage;
  }

  /** The scanned build of a "Pull latest" security update has the tag, so the start must not pull it. */
  startPinned(): boolean {
    return this.state.startPinned;
  }

  private async data(): Promise<GateData | null> {
    if (this.loaded === undefined) this.loaded = await this.deps.load();
    return this.loaded;
  }

  private async reload(): Promise<GateData | null> {
    this.loaded = undefined;
    return this.data();
  }

  private get app(): ApplicationModel | null {
    return this.loaded?.application ?? null;
  }

  /**
   * refreshSecurity(): the gate scanned the new image while the deployment ran, so its stored security status compared it
   * with the image of the previous deployment. Now that this deployment finished, the status is stored again.
   */
  async refreshSecurity(): Promise<void> {
    if (this.job.pullRequestId !== 0) return;
    try {
      const loaded = await this.data();
      if (loaded === null || !isScanOn(loaded.application)) return;
      await this.deps.refreshSummaries(currentFor(loaded.application, loaded.data).map((s) => s.id));
    } catch {
      // report($e)
    }
  }

  /** forgetStaleComposeImageOverrides(): the Compose file from Git decides which overrides still apply; a preview keeps them. */
  async forgetStaleComposeImageOverrides(): Promise<void> {
    if (this.job.pullRequestId !== 0) return;
    try {
      const loaded = await this.data();
      const app = loaded?.application;
      if (!app || !isRecord(app.dockerComposeImageOverrides) || Object.keys(app.dockerComposeImageOverrides).length === 0) return;
      const stored = app.dockerComposeImageOverrides;
      let services: PhpValue | undefined;
      try {
        const compose = parseYaml(app.dockerComposeRaw ?? "");
        services = compose instanceof PhpArray ? compose.get("services") : undefined;
      } catch {
        return;
      }
      if (!(services instanceof PhpArray)) return;
      const active: Record<string, { from: string; to: string }> = {};
      for (const [serviceName, override] of Object.entries(stored)) {
        const service = services.get(serviceName);
        const image = service instanceof PhpArray ? service.get("image") : undefined;
        if (!isRecord(override) || typeof override.from !== "string" || typeof override.to !== "string") continue;
        if (typeof image === "string" && phpTrim(image) === phpTrim(override.from)) active[serviceName] = { from: override.from, to: override.to };
      }
      if (Object.keys(active).length === Object.keys(stored).length) return;
      await this.deps.saveComposeImageOverrides(Object.keys(active).length === 0 ? null : JSON.stringify(active));
    } catch {
      // report($e)
    }
  }

  /** gateApplies(): the app's scan is on and its rules block deploys. Scanning off on the server still gates. */
  async gateApplies(): Promise<boolean> {
    const loaded = await this.data();
    return loaded !== null && isAllowedFor(loaded.application) && (await this.policy()).gateMode !== "off";
  }

  /** checkGate(): stops the start of an image with security problems, by the "Block deploys" mode. */
  async checkGate(imageRef: string): Promise<void> {
    if (this.state.gateSettled || !(await this.gateApplies())) return;
    const app = this.app!;
    await this.job.checkForCancellation();
    if (await this.settleGateForDeployment()) {
      await this.pinBypassedImage();
      return;
    }

    let pullError: unknown = null;
    if (app.buildPack === "dockerimage" && !this.state.startPinned) {
      await this.job.log(`Pulling image (${imageRef}) to scan it before the start.`);
      try {
        await this.job.run({ command: `${serverDockerConfigPrefix(this.job.server())}docker pull ${escapeshellarg(imageRef)}`, hidden: true });
      } catch (e) {
        if (!this.job.isDeploymentException(e)) throw e;
        pullError = e;
      }
    }

    const image = await this.inspectImageForScan(imageRef);
    // An image that is only on the server cannot be pulled; the gate scans the local image.
    if (pullError !== null) {
      if (image === null) throw pullError;
      await this.job.log(`Could not pull the image (${imageRef}) from the registry. Scanning the image that is already on the server.`, "stderr");
    }
    if (image !== null && this.job.rollback && this.imageRanBefore(image.id)) {
      await this.job.log("Rollback to an image that ran before. The image scan does not block it.");
      return;
    }
    if (image !== null) {
      if (!this.state.checkedImages.includes(imageRef)) this.state.checkedImages.push(imageRef);
      await this.pinScannedImage(image.repoDigest);
    }

    const error = await this.errorBeforeScan();
    if (error !== null) {
      this.state.gateSettled = true;
      await this.applyGate(null, error[0], error[1]);
      return;
    }

    // Read before the scan: a scan of the same image takes over the row of the running image.
    let running = this.runningImageScan(imageRef);
    let baselineMissing = false;
    if (running === null && (await this.deps.hasEarlierFinishedDeployment())) {
      const blocked = await this.blockedImageIds();
      running = this.latestEarlierImageScan(imageRef, image?.id ?? null, blocked);
      // An image the gate blocked before is never its own baseline.
      baselineMissing = running === null && !(image !== null && blocked.includes(image.id));
    }
    const reused = image !== null ? this.completedImageScan(image.id) : null;
    let scan: GateScan;
    try {
      scan = reused !== null ? { row: reused, status: "completed", errorCode: null, errorContext: {} } : await this.scanWhenLockFree(imageRef);
    } catch (e) {
      // A cancel while the gate waits for the lock.
      if (this.job.isDeploymentException(e)) throw e;
      // An unexpected error is a scan that could not run: "If the scan cannot run" decides, not the error.
      await this.applyGate(null, "unknown", {}, { imageRef, repoDigest: image?.repoDigest ?? null, imageId: image?.id ?? null });
      return;
    }
    if (scan.row !== null) await this.queueCandidates(scan.row.id);
    await this.applyGate(scan, null, {}, { imageRef, repoDigest: image?.repoDigest ?? null, running, baselineMissing, imageId: image?.id ?? scan.row?.imageId ?? null });
    if (reused !== null && !this.state.reusedScans.includes(reused.id)) this.state.reusedScans.push(reused.id);
  }

  /**
   * scanWhenLockFree(): a busy server lock is not a scan error — another scan holds it, and background scans do not start
   * while the gate waits. The gate waits in steps, checks for a cancel between them, and stops at gateLockWaitSeconds();
   * only then the busy lock follows "If the scan cannot run".
   */
  private async scanWhenLockFree(imageRef: string): Promise<GateScan> {
    const server = this.job.server();
    const scanner = await this.deps.scannerServer(server.id);
    if (scanner === null) return { row: null, status: "failed", errorCode: "unknown", errorContext: {} };
    const now = () => this.job.now().getTime();
    const deadline = now() + this.gateLockWaitSeconds(scanner) * 1000;
    let waitLogged = false;
    for (;;) {
      const wait = Math.trunc(Math.max(1, Math.min(GATE_LOCK_WAIT_SECONDS, Math.ceil((deadline - now()) / 1000))));
      const lastTry = now() + wait * 1000 >= deadline;
      const outcome = await this.scanOnce(scanner, imageRef, wait, !lastTry);
      if (lastTry || !lockWasBusy(outcome)) return this.gateScanOf(outcome);
      if (!waitLogged) {
        waitLogged = true;
        await this.job.log(`Another image scan is running on ${server.name}. Waiting up to ${Math.ceil((deadline - now()) / 1000 / 60)} more minutes for it to finish.`);
      }
      await this.job.checkForCancellation();
    }
  }

  /** ScanImage::run($server, $application, $imageRef, $deployment, lockWaitSeconds, baseImageRef, queueCandidateCheck: false, retryWhenBusy). */
  private async scanOnce(scanner: NonNullable<Awaited<ReturnType<ImageScanGateDeps["scannerServer"]>>>, imageRef: string, lockWaitSeconds: number, retryWhenBusy: boolean): Promise<ScanOutcome> {
    const loaded = (await this.data())!;
    const app = loaded.application;
    const server = this.job.server();
    const scanServer = await this.deps.scanServer(server.id);
    const env: ScanEnv = {
      server: scanner,
      remote: (commands) => this.job.instant(commands),
      store: this.deps.scanStore(server.id),
      now: () => this.job.now(),
      runId: () => this.deps.runId(),
      pause: (seconds) => this.deps.pause(seconds),
    };
    const owner: ScanTarget = { morphClass: MORPH.application, id: app.id, uuid: app.uuid, name: app.name ?? "", isApplication: true };
    const builds = buildsImage(
      { uuid: app.uuid, buildPack: app.buildPack ?? "", dockerCompose: app.dockerCompose, dockerComposeRaw: app.dockerComposeRaw, imageBuildsByTeam: loaded.imageBuildsByTeam },
      imageRef,
      () => {
        const services = composeServices(app.dockerCompose || app.dockerComposeRaw || "");
        return services === null ? null : services.values().map((s) => (s instanceof PhpArray ? { image: s.get("image"), build: s.get("build") } : null));
      },
    );
    const outcome = await scanImage(env, owner, imageRef, {
      scanEnabled: offState(app, scanServer) === null,
      buildsImage: builds,
      retryWhenBusy,
      deploymentId: this.job.deploymentId,
      lockWaitSeconds,
      baseImageRef: this.state.baseImageRef,
    });
    // ScanImage::run()'s notifyAfterScan(), after the lock is released.
    if (outcome.status === "completed" && outcome.scanId !== null) await this.deps.afterScan(outcome.scanId);
    return outcome;
  }

  private async gateScanOf(outcome: ScanOutcome): Promise<GateScan> {
    if (outcome.saved && outcome.scanId !== null) {
      const loaded = await this.reload();
      const row = loaded?.data.scans.find((s) => s.id === outcome.scanId) ?? null;
      if (row !== null) return { row, status: row.status === "completed" ? "completed" : "failed", errorCode: (row.errorCode as ImageScanErrorCode | null) ?? outcome.errorCode, errorContext: isRecord(row.errorContext) ? (row.errorContext as ErrorContext) : {} };
    }
    return { row: null, status: outcome.status, errorCode: outcome.errorCode, errorContext: outcome.errorContext ?? {} };
  }

  /**
   * gateLockWaitSeconds(): how long the gate waits in total for the server lock — until the lock expires at the latest,
   * and only while the deployment keeps time for its own scan before its timeout. At least one lock wait.
   */
  private gateLockWaitSeconds(scanner: ScannerServer): number {
    const started = this.job.startedAt;
    const elapsed = started === null ? 0 : Math.max(0, Math.floor((this.job.now().getTime() - started.getTime()) / 1000));
    const left = GATE_DEPLOYMENT_TIMEOUT_SECONDS - elapsed - gateScanReserveSeconds(scanner);
    return Math.max(GATE_LOCK_WAIT_SECONDS, Math.min(lockTtl(scanner), left));
  }

  /** checkComposeGate(): gates every image of a Compose deployment before the running containers stop. Answers the file to start. */
  async checkComposeGate(yaml: string): Promise<string> {
    this.state.composeImages = composeImagesOf(yaml);
    if (!(await this.gateApplies())) return yaml;
    if (this.usesCustomComposeCommand()) {
      // The command can build or pull other images than the Compose file names, so no image is checked.
      if (!this.state.gateSettled && !(await this.settleGateForDeployment())) {
        this.state.gateSettled = true;
        const error = (await this.errorBeforeScan())!;
        await this.applyGate(null, error[0], error[1]);
      }
      return yaml;
    }
    const services = composeServices(yaml) ?? new PhpArray();
    for (const image of composeImagesOf(yaml)) await this.checkGate(image);
    if (!this.state.gateSettled && services.values().some((s) => !(s instanceof PhpArray) || typeof s.get("image") !== "string")) {
      // A raw Compose service without an image gets a name that Coolify does not know.
      this.state.gateSettled = true;
      await this.applyGate(null, "unknown", {});
    }
    if (this.state.checkedImages.length === 0 || this.app?.settings?.isRawComposeDeploymentEnabled === true) return yaml;
    this.state.pullPolicyNever = true;
    const written = withPullPolicyNever(yaml, this.state.checkedImages);
    await this.job.run(
      { command: `docker exec ${this.job.deploymentUuid} rm -f ${this.composePath}`, hidden: true },
      { command: `docker exec -i ${this.job.deploymentUuid} tee ${this.composePath} > /dev/null`, input: written, hidden: true },
    );
    return written;
  }

  /** The job's `workdir` and `docker_compose_location`, set by the engine for a Compose deployment. */
  composePath = "";

  /**
   * linkReusedScans(): the stored scans the gate reused belong to this deployment once it finished; a deployment that is
   * running or failed never takes them over. Previews keep the link of the application.
   */
  async linkReusedScans(): Promise<void> {
    if (this.job.pullRequestId !== 0 || this.state.reusedScans.length === 0) return;
    if ((await this.deps.deploymentStatus()) !== "finished") return;
    try {
      await this.deps.linkScans([...this.state.reusedScans]);
      this.state.reusedScans = [];
    } catch {
      // report($e)
    }
  }

  /** applyStartPin(): a "Pull latest" security update of a Docker image app pulls the scanned build and gives it the tag. */
  async applyStartPin(): Promise<void> {
    const loaded = await this.data();
    if (loaded === null || loaded.application.buildPack !== "dockerimage" || this.job.pullRequestId !== 0 || this.job.rollback) return;
    const imageName = this.job.productionImageName();
    const server = this.job.server();
    const pins = startPinsFor(await this.deps.takeStartPins(server.id), imageName === null ? [] : [imageName]);
    if (Object.keys(pins).length === 0) return;
    await this.job.log(`Pulling the scanned build of ${imageName}.`);
    await this.job.run(...startPinCommands(pins, serverDockerConfigPrefix(server)).map((command) => ({ command, hidden: true })));
    this.state.startPinned = true;
  }

  /** applyComposeStartPins(): after the pull of the registry images, the scanned builds get their tags again. */
  async applyComposeStartPins(): Promise<void> {
    if (this.job.pullRequestId !== 0 || truthyText(this.job.customBuildCommand)) return;
    if ((await this.data()) === null) return;
    const server = this.job.server();
    const pins = await this.deps.takeStartPins(server.id);
    if (Object.keys(pins).length === 0) return;
    await this.job.log("Pulling the scanned builds of the security update.");
    await this.job.run(...startPinCommands(pins, serverDockerConfigPrefix(server)).map((command) => ({ command, hidden: true })));
  }

  /** rememberDockerfileBaseImage(): the base image of a Dockerfile build's final stage; runs no command, never fails. */
  async rememberDockerfileBaseImage(): Promise<void> {
    this.state.baseImageRef = null;
    try {
      const loaded = await this.data();
      if (loaded === null) return;
      const app = loaded.application;
      if (app.buildPack !== "dockerfile" || !isAllowedFor(app)) return;
      const server = await this.deps.scanServer(this.job.server().id);
      const main = await this.deps.scanServer(this.job.mainServer.id);
      if (offState(app, server) !== null && offState(app, main) !== null) return;
      const dockerfile = truthyText(this.job.dockerfile) ? this.job.dockerfile : (this.job.saved("dockerfile_from_repo") ?? "");
      this.state.baseImageRef = finalStage(dockerfile, this.job.dockerfileTarget);
    } catch {
      // Log::warning(): the deployment goes on without it.
    }
  }

  /**
   * dispatchScanAfterStart(): one scan of the started images that the gate did not scan before the start. Restarts, skipped
   * builds and additional servers run an image that was scanned before, so they get no scan (spec 4.4), except a rollback.
   */
  async dispatchScanAfterStart(): Promise<void> {
    try {
      if ((this.job.skipBuild() || this.job.isThisAdditionalServer) && !this.job.rollback) return;
      const loaded = await this.data();
      if (loaded === null) return;
      const main = await this.deps.scanServer(this.job.mainServer.id);
      if (offState(loaded.application, main) !== null) return;
      let images: string[];
      if (loaded.application.buildPack === "dockercompose") {
        images = (this.state.composeImages ?? []).filter((image) => !this.state.scannedImages.includes(image));
      } else {
        const imageName = this.job.productionImageName();
        images = imageName !== null && !this.state.scannedImages.includes(imageName) ? [this.state.pinnedImage ?? imageName] : [];
      }
      if (images.length > 0) await this.deps.dispatchScan(images, this.state.baseImageRef);
    } catch {
      // Log::warning(): the deployment is not failed for it.
    }
  }

  /** queueCandidates(): the check of newer versions and of the base image; the gate does not wait for it. */
  private async queueCandidates(scanId: number): Promise<void> {
    try {
      await this.deps.queueCandidates(scanId);
    } catch {
      // report($e)
    }
  }

  /**
   * runningImageScan(): a completed scan of the latest finished deployment that is not a preview. The deployment decides,
   * not the scan time. A Compose application matches the image by name. Null before the first deploy.
   */
  private runningImageScan(imageRef: string): ImageScanRow | null {
    const loaded = this.loaded!;
    const candidates = this.ownScans()
      .filter((s) => s.status === "completed")
      .filter((s) => {
        const d = s.deploymentQueueId === null ? undefined : loaded.data.deployments.get(s.deploymentQueueId);
        return d !== undefined && d.pullRequestId === 0 && d.status === "finished";
      })
      .sort((a, b) => desc(a.deploymentQueueId, b.deploymentQueueId) || descTime(a.scannedAt, b.scannedAt) || b.id - a.id);
    if (loaded.application.buildPack !== "dockercompose") return candidates[0] ?? null;
    const name = scanImageName(imageRef);
    return candidates.find((s) => scanImageName(s.imageRef) === name) ?? null;
  }

  /**
   * latestEarlierImageScan(): the baseline when no scan of the running image exists although the app was deployed before —
   * the newest completed scan that is not a preview's. The scan of an image the gate blocked never counts, and neither does
   * the image of this deploy, so trying a blocked image again cannot pass.
   */
  private latestEarlierImageScan(imageRef: string, imageId: string | null, blocked: string[]): ImageScanRow | null {
    const loaded = this.loaded!;
    const name = loaded.application.buildPack === "dockercompose" ? scanImageName(imageRef) : null;
    const excluded = [...new Set([...blocked, imageId].filter((id): id is string => typeof id === "string" && id !== ""))];
    const blockedDeployments = new Set(this.blockedDeploymentIds);
    const candidates = this.ownScans()
      .filter((s) => s.status === "completed")
      .filter((s) => {
        if (s.deploymentQueueId === null) return true;
        const d = loaded.data.deployments.get(s.deploymentQueueId);
        return d !== undefined && d.pullRequestId === 0 && s.deploymentQueueId !== this.job.deploymentId;
      })
      .filter((s) => s.deploymentQueueId === null || !blockedDeployments.has(s.deploymentQueueId))
      .filter((s) => !excluded.includes(s.imageId))
      .sort((a, b) => descTime(a.scannedAt, b.scannedAt) || b.id - a.id)
      .slice(0, 50);
    return candidates.find((s) => name === null || scanImageName(s.imageRef) === name) ?? null;
  }

  private blockedDeploymentIds: number[] = [];

  /** blockedImageIds(): the image ID stored with a blocked result, or of a scan linked to the blocked deployment. */
  private async blockedImageIds(): Promise<string[]> {
    if (this.blockedIds !== null) return this.blockedIds;
    const blocked = await this.deps.blockedDeployments();
    this.blockedDeploymentIds = blocked.map((d) => d.id);
    const ids = new Set(this.blockedDeploymentIds);
    const scanned = this.ownScans()
      .filter((s) => s.imageId !== "" && s.deploymentQueueId !== null && ids.has(s.deploymentQueueId))
      .map((s) => s.imageId);
    this.blockedIds = [...new Set([...blocked.map((d) => d.imageId), ...scanned].filter((id): id is string => typeof id === "string" && id !== ""))];
    return this.blockedIds;
  }

  /** imageRanBefore(): a finished deployment of this application scanned the image. */
  private imageRanBefore(imageId: string): boolean {
    const loaded = this.loaded!;
    return this.ownScans().some((s) => s.imageId === imageId && s.deploymentQueueId !== null && loaded.data.deployments.get(s.deploymentQueueId)?.status === "finished");
  }

  private completedImageScan(imageId: string): ImageScanRow | null {
    return this.ownScans().find((s) => s.imageId === imageId && s.status === "completed") ?? null;
  }

  /** $application->imageScans() */
  private ownScans(): ImageScanRow[] {
    const loaded = this.loaded!;
    return loaded.data.scans.filter((s) => s.resourceType === MORPH.application && s.resourceId === loaded.application.id);
  }

  /** pinBypassedImage(): "Deploy anyway" of a Docker image starts the image that was blocked, not a newer one behind the tag. */
  private async pinBypassedImage(): Promise<void> {
    if (this.app?.buildPack !== "dockerimage" || (await this.gateBypassedBy()) === null) return;
    const columns = await this.gateColumns();
    let pinned = dataGet(columns?.result ?? null, "repo_digest");
    if (typeof pinned !== "string" && columns?.hasParent) pinned = dataGet(columns.parentResult ?? null, "repo_digest");
    if (typeof pinned !== "string") return;
    const ref = ImageRef.tryParse(pinned);
    const configured = ImageRef.tryParse(this.job.productionImageName() ?? "");
    if (ref === null || configured === null || ref.digest === null || ref.qualifiedName() !== configured.qualifiedName()) return;
    if (!(await this.pinCompose(String(ref)))) return;
    await this.job.log(`Image scan: the deployment starts the blocked image ${String(ref)}.`);
  }

  /** pinScannedImage(): the scanned image starts where the start could pull another one (a Docker image, a build server, Swarm). */
  private async pinScannedImage(repoDigest: string | null): Promise<void> {
    const app = this.app!;
    if (repoDigest === null || app.buildPack === "dockercompose") return;
    if (app.buildPack !== "dockerimage" && !this.job.useBuildServer() && !this.job.mainServer.isSwarm) return;
    if (!(await this.pinCompose(repoDigest))) return;
    await this.job.log(`Image scan: the deployment starts ${repoDigest}.`);
  }

  private async pinCompose(image: string): Promise<boolean> {
    if (!(await this.job.pinCompose(image))) return false;
    this.state.pinnedImage = image;
    return true;
  }

  /** policy(): the image is scanned on the build server when it is there; the rules resolve through the main server. */
  private async policy(): Promise<ResolvedImageScanPolicy> {
    const loaded = (await this.data())!;
    const build = this.imageIsOnBuildServer() ? this.job.buildServer() : null;
    const server = build === null ? null : await this.deps.scanServer(build.id);
    return policyFor(loaded.application, loaded.data, server);
  }

  /** imageIsOnBuildServer(): the deployment built there; a restart and a Docker image app keep the image on the deployment server. */
  private imageIsOnBuildServer(): boolean {
    if (!this.job.useBuildServer()) return false;
    const build = this.job.buildServer();
    return build !== null && this.job.server().id === build.id;
  }

  private usesCustomComposeCommand(): boolean {
    return truthyText(this.job.customStartCommand) || truthyText(this.job.customBuildCommand);
  }

  /** settleGateForDeployment(): "Deploy anyway", and a rollback to a commit that ran before. */
  private async settleGateForDeployment(): Promise<boolean> {
    const bypassedBy = await this.gateBypassedBy();
    if (bypassedBy !== null) {
      this.state.gateSettled = true;
      const name = (await this.deps.userName?.(bypassedBy)) ?? null;
      await this.job.log(`Deploy anyway by ${name ?? "a deleted user"}.`, "stderr");
      return true;
    }
    if (this.job.rollback && (await this.rollbackCommitRanBefore())) {
      this.state.gateSettled = true;
      await this.job.log("Rollback to an image that ran before. The image scan does not block it.");
      return true;
    }
    return false;
  }

  /** errorBeforeScan(): scanning is off where the image is, or a custom Compose command. */
  private async errorBeforeScan(): Promise<[ImageScanErrorCode, ErrorContext] | null> {
    const policy = await this.policy();
    if (!policy.scanEnabled) {
      return [this.imageIsOnBuildServer() ? "build_server_off" : "scanning_off", { server: String(policy.scanServer?.name ?? this.job.server().name) }];
    }
    if (this.usesCustomComposeCommand()) return ["custom_command", { server: String(this.job.server().name) }];
    return null;
  }

  /** rollbackCommitRanBefore(): a local tag alone does not count, as the image of a blocked deployment stays tagged. */
  private async rollbackCommitRanBefore(): Promise<boolean> {
    const commit = this.job.commit;
    if (!truthyText(commit) || commit === "HEAD") return false;
    this.rollbackRan ??= await this.deps.commitRanBefore(commit, this.job.pullRequestId);
    return this.rollbackRan;
  }

  /** inspectImageForScan(): the local image ID and the registry digest reference of the image, from one inspect. */
  private async inspectImageForScan(imageRef: string): Promise<{ id: string; repoDigest: string | null } | null> {
    const ref = ImageRef.tryParse(imageRef);
    if (ref === null) return null;
    const format = escapeshellarg("{{.Id}} {{range .RepoDigests}}{{.}} {{end}}");
    await this.job.run({ command: `docker image inspect --format ${format} ${escapeshellarg(imageRef)} 2>/dev/null`, hidden: true, ignoreErrors: true, save: "image_scan_inspect", append: false });
    const parts = phpTrim(this.job.saved("image_scan_inspect") ?? "").split(/\s+/).filter((p) => p !== "");
    const id = parts.shift();
    if (id === undefined || !ImageRef.isValidDigest(id)) return null;
    for (const candidate of parts) {
      const parsed = ImageRef.tryParse(candidate);
      if (parsed !== null && parsed.digest !== null && parsed.qualifiedName() === ref.qualifiedName()) return { id, repoDigest: String(parsed) };
    }
    return { id, repoDigest: null };
  }

  /** applyGate(): the result on the deployment, in the log, and the deployment stopped when the gate blocks. */
  private async applyGate(
    scan: GateScan | null,
    errorInput: ImageScanErrorCode | null,
    contextInput: ErrorContext,
    extra: { imageRef?: string; repoDigest?: string | null; running?: ImageScanRow | null; baselineMissing?: boolean; imageId?: string | null } = {},
  ): Promise<void> {
    const loaded = (await this.data())!;
    const completed = scan !== null && scan.status === "completed";
    let error = errorInput;
    let context = contextInput;
    if (scan !== null && !completed && error === null) {
      error = scan.errorCode ?? "unknown";
      context = scan.errorContext;
    }
    const policy = await this.policy();
    const result = evaluate(scan?.row ?? null, extra.running ?? null, policy.gateMode, new RelevanceRules(IgnoreMatcher.forResource(loaded.application, loaded.data), policy.countMedium), error, context, policy.onScanError, extra.baselineMissing ?? false);
    const toStore = stored(result);
    if (toStore.blocked && completed && scan!.row !== null) {
      // The action that fixes the blocked image, for the gate popover (SecurityCard::blockedImageAction()).
      try {
        const action = primaryOf(forScan(scan!.row, loaded.data));
        if (action !== null) toStore.action = { sentence: action.sentence, button: action.button };
      } catch {
        // report($e)
      }
    }
    // A Compose deployment gates several images: the worst result stays (blocked, then error, then pass).
    if (rank(toStore) >= rank(this.state.gateResult)) {
      this.state.gateResult = {
        ...toStore,
        ...(extra.repoDigest !== undefined && extra.repoDigest !== null ? { repo_digest: extra.repoDigest } : {}),
        ...(extra.imageId !== undefined && extra.imageId !== null && extra.imageId !== "" ? { image_id: extra.imageId } : {}),
      };
      await this.deps.saveGateResult(JSON.stringify(this.state.gateResult));
    }
    if (result.scan_ran && extra.imageRef !== undefined && !this.state.scannedImages.includes(extra.imageRef)) this.state.scannedImages.push(extra.imageRef);
    // A pass logs "passed" first; the lines after it warn about problems that the running image has too.
    const failed = result.blocked || result.error !== null;
    const lines = logLines(result);
    for (const [index, line] of lines.entries()) await this.job.log(line, failed || index > 0 ? "stderr" : "stdout");
    if (result.blocked) throw this.job.blocked(result.headline);
  }

  /** gateBypassedBy(): the user who chose "Deploy anyway" for this deployment, or for the main deployment that queued it. */
  private async gateBypassedBy(): Promise<number | null> {
    const columns = await this.gateColumns();
    if (columns === null) return null;
    return columns.bypassedBy ?? (columns.hasParent ? columns.parentBypassedBy : null);
  }

  private async gateColumns(): Promise<DeploymentGateColumns | null> {
    if (this.columns === undefined) this.columns = await this.deps.gateColumns();
    return this.columns;
  }
}

/** The scan the gate decides on: a stored row (completed, or failed with its error), or a failure that was not saved. */
interface GateScan {
  row: ImageScanRow | null;
  status: "completed" | "failed";
  errorCode: ImageScanErrorCode | null;
  errorContext: ErrorContext;
}

/** ORDER BY … DESC on Postgres: NULLs first. */
const desc = (a: number | null, b: number | null): number => (a === b ? 0 : a === null ? -1 : b === null ? 1 : b - a);
const descTime = (a: Date | null, b: Date | null): number => desc(a === null ? null : a.getTime(), b === null ? null : b.getTime());
