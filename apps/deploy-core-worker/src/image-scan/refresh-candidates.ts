// Derived from coollabsio/coolify@91b7e3e:app/Actions/ImageScan/RefreshCandidates.php (Apache-2.0), modified.
//
// DP-215: the version check. Newer versions of a scanned image that fix vulnerabilities (spec 7.2, 15.4): a newer build
// of the same tag, the newest patch and the newest tag of the line, and the next major for information; for a Dockerfile
// build, the current base image and the newest tag of its line. Candidates are scanned from the registry on the server
// (Syft, then Grype) under the server's scan lock, at most MAX_CANDIDATE_SCANS other tags per image and
// DAILY_CANDIDATE_SCANS per server and day; a candidate digest's SBOM is kept per server and reused.
//
// The engine runs over the same seams as ScanImage (scan-image.ts): `remote` (instant_remote_process with throwError
// false) and a store. It answers the `candidates` value to store; the caller writes it, refreshes the summary and runs
// the notifications (scan-notifications.ts). Registry credentials: read from the server's Docker config only after an
// anonymous call failed, only for the image's registry (singleRegistryConfig), kept in this run's memory and sent only in
// the SSH batch of a registry call — never stored, logged, answered or kept in a Workflow step's result.
import { singleRegistryConfig } from "../registries/logins.js";
import { READ_CONFIG } from "../registries/commands.js";
import type { Finding } from "./finding.js";
import { ImageRef } from "./image-ref.js";
import { candidateStatus, type ImageScanRow, type ScanData, type ScanOwner } from "./model.js";
import { dataGet, isRecord, type Json } from "./php.js";
import { findings } from "./resource-scans.js";
import { IgnoreMatcher, RelevanceRules, isRelevant } from "./rules.js";
import { checkDiskSpace, iso8601, ScanFailed, ServerLock, type ScanEnv, type ScanStore } from "./scan-image.js";
import { parseGrypeReport, parseSyftPackages } from "./scan-parsers.js";
import { grypeStepTimeout, parseOutput, readPayload, registrySbomStepTimeout, ScannerCommands } from "./scanner-commands.js";
import { relevanceRulesFor } from "./security-status.js";
import { addedCount, fixedIds, fixedOf, isBetter, isVersionTag, MAX_TAGS, relevantOf, selectTags, severityCounts, sharedOf } from "./tag-selector.js";

/** Scans of other tags per check (the patch and the line tag, or the major); the same-tag build is extra. */
export const MAX_CANDIDATE_SCANS = 2;
export const DAILY_CANDIDATE_SCANS = 20;
/** The information-only scan of the newest major leaves this many daily scans for the checks that can fix. */
export const MAJOR_SCAN_DAILY_RESERVE = 5;
/** A check newer than this is not repeated after a scan. */
export const FRESH_HOURS = 20;
const TIMEOUT_REGISTRY = 90;
const TIMEOUT_PACKAGES = 360;
const TIMEOUT_DEFAULT = 120;
const EXIT_TIMEOUT = [124, 137];
const EXIT_DOCKER_RUN = 125;

/** RefreshCandidates::queuedCacheKey(): a queued or running check of the scan. */
export const versionCheckQueuedKey = (scanId: number): string => `image-scan:version-check-queued:${scanId}`;

// ── what decides whether a check runs ───────────────────────────────────────

const hasEolDistro = (scan: ImageScanRow): boolean => isRecord(dataGet(scan.summary, "eol_distro"));

/** RefreshCandidates::relevantFindings() with the rules of the owner unless given. */
export const relevantFindingsOf = (scan: ImageScanRow, owner: ScanOwner, data: ScanData, rules?: RelevanceRules): Finding[] =>
  findings(scan).filter((f) => isRelevant(f, rules ?? relevanceRulesFor(owner, data)));

/** Images the user does not build in Coolify (a Docker image app, or an image a Compose app pulls), with a relevant finding or an end-of-life distro. */
export function needsImageCandidates(scan: ImageScanRow, owner: ScanOwner | null, data: ScanData): boolean {
  if (scan.status !== "completed" || owner === null) return false;
  if (owner.kind === "application" && owner.buildPack !== "dockerimage" && (owner.buildPack !== "dockercompose" || scan.buildsImage !== false)) return false;
  return hasEolDistro(scan) || relevantFindingsOf(scan, owner, data).length > 0;
}

/** A Dockerfile build with a known base image, on the same trigger. */
export function needsBaseCandidates(scan: ImageScanRow, owner: ScanOwner | null, data: ScanData): boolean {
  return (
    scan.status === "completed" &&
    owner !== null &&
    owner.kind === "application" &&
    owner.buildPack === "dockerfile" &&
    (scan.baseImageRef ?? "").trim() !== "" &&
    (hasEolDistro(scan) || relevantFindingsOf(scan, owner, data).length > 0)
  );
}

export const needsCandidates = (scan: ImageScanRow, owner: ScanOwner | null, data: ScanData): boolean => needsImageCandidates(scan, owner, data) || needsBaseCandidates(scan, owner, data);

const FRESH_STATUSES = ["ok", "no_better", "cannot_compare", "skipped"];

/** RefreshCandidates::isFresh(): the last check finished less than FRESH_HOURS ago with a result that needs no retry, also for the base image. */
export function isFresh(scan: ImageScanRow, owner: ScanOwner | null, data: ScanData): boolean {
  const checkedAt = isRecord(scan.candidates) ? (scan.candidates.checked_at ?? null) : null;
  if (typeof checkedAt !== "string" || !FRESH_STATUSES.includes(candidateStatus(scan) ?? "")) return false;
  if (needsBaseCandidates(scan, owner, data) && !FRESH_STATUSES.includes(dataGet(scan.candidates, "base.status") as string)) return false;
  const at = Date.parse(checkedAt);
  return !Number.isNaN(at) && data.now.getTime() - FRESH_HOURS * 3_600_000 < at;
}

/** RefreshCandidates::shouldRefresh() */
export const shouldRefresh = (scan: ImageScanRow, owner: ScanOwner | null, data: ScanData): boolean => !isFresh(scan, owner, data) && needsCandidates(scan, owner, data);

// ── the check ───────────────────────────────────────────────────────────────

/** What the check reads and writes besides the server: the scan lock's lease and the server's SBOMs and daily count. */
export interface CandidateStore extends Pick<ScanStore, "cacheGet" | "cacheAdd" | "cacheForgetIf" | "findSbomId" | "touchSbom" | "saveSbom"> {
  /** dailyScansLeft(): DAILY_CANDIDATE_SCANS less today's registry scans of the server. */
  dailyScansLeft(): Promise<number>;
  /** reserveDailyScan(): counts a registry scan against today's limit; false when it is reached. */
  reserveDailyScan(): Promise<boolean>;
}

export interface CandidateEnv {
  server: ScanEnv["server"] & { functional: boolean };
  remote: ScanEnv["remote"];
  store: CandidateStore;
  now(): Date;
  runId(): string;
}

/** The scan to check with what it is read with: its owner, the engine's data, its SBOM's platform and the owner's policy. */
export interface CandidateTarget {
  scan: ImageScanRow;
  owner: ScanOwner;
  data: ScanData;
  platform: string | null;
  /** ImageScanPolicyResolver::for($resource, $server)->scanEnabled */
  scanEnabled: boolean;
}

/** handle()'s outcome: the value to store, a busy lock to retry, or no check (`reevaluate`: the notifications look again, `checkGaveUp` with it). */
export type CandidateOutcome = { kind: "stored"; candidates: Record<string, Json> } | { kind: "busy" } | { kind: "skipped"; checkGaveUp: boolean };

class ScanLockBusy extends Error {}

type Entry = Record<string, Json>;
interface CheckResult {
  status: string;
  error: string | null;
  entries: Entry[];
  attributable?: number | null;
  attributable_ids?: string[];
  current_digest?: string | null;
}
interface Step {
  code: number;
  size: number | null;
  payload: string;
}
interface CandidateReport {
  findings: Finding[];
  eol: Json;
  truncated: boolean;
}

/** RefreshCandidates::handle(): never throws for registry or scan problems — they become the status. */
export async function refreshCandidates(env: CandidateEnv, target: CandidateTarget, retryWhenBusy = false): Promise<CandidateOutcome> {
  const { scan, owner, data } = target;
  if (!needsCandidates(scan, owner, data)) return { kind: "skipped", checkGaveUp: false };
  // ImageRescanJob::canRunOn() and the policy: no check runs, so an alert that waits for it is sent now.
  const server = env.server;
  if (!(server.settings.is_image_scan_enabled === true && !server.transferredAway && server.functional) || !target.scanEnabled) return { kind: "skipped", checkGaveUp: true };
  const run = new CandidateRun(env, target, retryWhenBusy);
  try {
    return { kind: "stored", candidates: await run.handle() };
  } catch (e) {
    if (e instanceof ScanLockBusy) return { kind: "busy" };
    throw e;
  }
}

class CandidateRun {
  private readonly commands: ScannerCommands;
  private image!: ImageRef;
  private auth: string | null = null;
  private loginRead = false;
  private authRequired = false;
  private anonymousWorked = false;
  private tagsTruncated = false;
  private currentImageId: string | null = null;
  private currentImageSize: number | null = null;
  private error: string | null = null;

  constructor(
    private readonly env: CandidateEnv,
    private readonly target: CandidateTarget,
    private readonly retryWhenBusy: boolean,
  ) {
    this.commands = new ScannerCommands(env.server, env.runId());
  }

  async handle(): Promise<Record<string, Json>> {
    const { scan, owner, data } = this.target;
    // Coolify passes `$ranOnServer` by reference into an arrow function (`fn () => $this->check(…, $ranOnServer)`), which
    // captures it by value: the flag handle() reads stays false, so its cleanup batch never runs. Kept as Coolify does it
    // (the scratch directories are removed by the next scan's cleanup, after 60 minutes).
    const ranOnServer = { value: false };
    const captured = () => ({ value: ranOnServer.value });
    let result: CheckResult & { tags_truncated: boolean } = { status: "skipped", error: null, entries: [], tags_truncated: false };
    let base: (CheckResult & { tags_truncated: boolean }) | null = null;
    try {
      if (needsImageCandidates(scan, owner, data)) result = await this.guarded(() => this.check(captured()));
      if (needsBaseCandidates(scan, owner, data)) base = await this.guarded(() => this.checkBase(captured()));
    } finally {
      if (ranOnServer.value) await this.env.remote(this.commands.cleanup(), TIMEOUT_DEFAULT);
    }
    const checkedAt = iso8601(this.env.now());
    return {
      status: result.status,
      checked_at: checkedAt,
      error: result.error,
      tags_truncated: result.tags_truncated,
      entries: result.entries,
      ...(base === null
        ? {}
        : {
            base: {
              image: String(scan.baseImageRef ?? ""),
              status: base.status,
              checked_at: checkedAt,
              error: base.error,
              tags_truncated: base.tags_truncated,
              attributable: base.attributable ?? null,
              attributable_ids: base.attributable_ids ?? [],
              current_digest: base.current_digest ?? null,
              entries: base.entries,
            },
          }),
    };
  }

  /** One check with a fresh registry state; an unexpected error is a failed check (report($e)). */
  private async guarded(check: () => Promise<CheckResult>): Promise<CheckResult & { tags_truncated: boolean }> {
    this.auth = null;
    this.loginRead = false;
    this.authRequired = false;
    this.anonymousWorked = false;
    this.tagsTruncated = false;
    this.error = null;
    let result: CheckResult;
    try {
      result = await check();
    } catch (e) {
      if (e instanceof ScanLockBusy) throw e;
      result = { status: "failed", error: "unknown", entries: [], attributable: null, attributable_ids: [], current_digest: null };
    }
    return { ...result, tags_truncated: this.tagsTruncated };
  }

  private async check(ranOnServer: { value: boolean }): Promise<CheckResult> {
    const { scan } = this.target;
    const parsed = ImageRef.tryParse(scan.imageRef);
    if (parsed === null || parsed.digest !== null) return { status: "cannot_compare", error: null, entries: [] };
    this.image = parsed;
    const platform = this.target.platform;
    if (typeof platform !== "string" || platform === "") return { status: "failed", error: "unknown", entries: [] };

    ranOnServer.value = true;
    this.currentImageId = scan.imageId;
    const tag = this.image.tag ?? "latest";
    const isVersion = isVersionTag(tag);
    let selected: ReturnType<typeof selectTags> = { line: null, patch: null, major: null, floating: false };
    if (isVersion) {
      const tags = await this.registry(() => this.commands.tags(this.image.qualifiedName(), this.auth), "tags");
      if (tags === null) return this.failure();
      const list = tags
        .split("\n")
        .map(trim)
        .filter((line) => line !== "");
      this.tagsTruncated = list.length > MAX_TAGS;
      selected = selectTags(tag, list);
    }

    let entries: Entry[] = [];
    const scannedDigests: string[] = [];
    let tagScans = 0;
    if (scan.repoDigest !== null) {
      const digest = await this.digest(tag);
      if (digest === null && (this.authRequired || !isVersion)) return this.failure();
      if (digest !== null && digest !== scan.repoDigest) {
        scannedDigests.push(digest);
        entries = [...entries, ...(await this.evaluate([{ kind: "same_tag", tag, digest }]))];
      }
    }

    for (const lineTag of [selected.patch, selected.line].filter((t): t is string => t !== null && t !== tag)) {
      const digest = await this.digest(lineTag);
      if (digest === null) {
        this.error ??= "registry";
        continue;
      }
      if (digest === scan.repoDigest || scannedDigests.includes(digest)) continue;
      scannedDigests.push(digest);
      tagScans++;
      const lineEntries = await this.evaluate([{ kind: "line", tag: lineTag, digest }]);
      entries = [...entries, ...lineEntries];
      if (lineEntries[0]?.better === true) break;
    }

    if (selected.major !== null) {
      entries.push(await this.majorEntry(selected.major, !entries.some((e) => e.better === true) && tagScans < MAX_CANDIDATE_SCANS));
    }
    const scanned = entries.filter((e) => e.kind !== "major");
    const status = entries.some((e) => e.better === true)
      ? "ok"
      : this.authRequired
        ? "auth_required"
        : this.error !== null
          ? "failed"
          : !isVersion && scanned.length === 0
            ? "cannot_compare"
            : "no_better";
    return { status, error: this.error, entries };
  }

  /** The newest tag of a higher major: never offered as an update; scanned for information when a scan and the daily reserve are left. */
  private async majorEntry(majorTag: string, withScan: boolean): Promise<Entry> {
    const entry: Entry = { ref: this.image.withTag(majorTag).toString(), digest: null, kind: "major", better: false, fixed_ids: [], fixes: null, added: null, left: null, eol: null, scanned_at: null };
    if (!withScan || (await this.env.store.dailyScansLeft()) < MAJOR_SCAN_DAILY_RESERVE) return entry;
    const [error, authRequired] = [this.error, this.authRequired];
    let scanned: Entry[];
    try {
      const digest = await this.digest(majorTag);
      scanned = digest === null ? [] : await this.evaluate([{ kind: "major", tag: majorTag, digest }]);
    } catch (e) {
      if (!(e instanceof ScanLockBusy)) throw e;
      scanned = [];
    }
    [this.error, this.authRequired] = [error, authRequired];
    if (scanned.length === 0) return entry;
    return { ...scanned[0]!, better: false, fixes_problems: scanned[0]!.better ?? false };
  }

  /** The current base image and the newest tag of its line, scanned from the registry (spec 7.4). */
  private async checkBase(ranOnServer: { value: boolean }): Promise<CheckResult> {
    const { scan, owner, data } = this.target;
    const result = (status: string, entries: Entry[] = [], attributable: Finding[] | null = null, currentDigest: string | null = null): CheckResult => ({
      status,
      error: status === "cannot_compare" ? null : this.error,
      entries,
      attributable: attributable === null ? null : attributable.length,
      attributable_ids: attributable === null ? [] : [...new Set(attributable.map((f) => f.id))],
      current_digest: currentDigest,
    });
    const failure = (attributable: Finding[] | null = null, currentDigest: string | null = null): CheckResult => ({ ...result("failed", [], attributable, currentDigest), ...this.failure() });

    const parsed = ImageRef.tryParse(String(scan.baseImageRef ?? ""));
    if (parsed === null) return result("cannot_compare");
    this.image = parsed;
    const tag = this.image.tag ?? "latest";
    const comparable = this.image.digest === null && isVersionTag(tag);
    const platform = this.target.platform;
    if (typeof platform !== "string" || platform === "") {
      this.error = "unknown";
      return result("failed");
    }

    ranOnServer.value = true;
    // The disk check of the registry scans uses the size of the app image, an upper bound of its base image.
    this.currentImageId = scan.imageId;
    this.currentImageSize = null;
    const attributableOf = (currentBase: CandidateReport): Finding[] | null =>
      currentBase.truncated ? null : sharedOf(relevantFindingsOf(scan, owner, data, new RelevanceRules(IgnoreMatcher.forResource(owner, data), true)), currentBase.findings);

    if (!comparable) {
      const currentDigest = this.image.digest ?? (await this.digest(tag));
      if (currentDigest === null) return failure();
      const currentBase = await this.scanCandidate(currentDigest, platform);
      if (currentBase === null) return failure(null, currentDigest);
      return result("cannot_compare", [], attributableOf(currentBase), currentDigest);
    }

    const tags = await this.registry(() => this.commands.tags(this.image.qualifiedName(), this.auth), "tags");
    if (tags === null) return failure();
    const list = tags
      .split("\n")
      .map(trim)
      .filter((line) => line !== "");
    this.tagsTruncated = list.length > MAX_TAGS;
    const line = selectTags(tag, list).line;
    const hasLine = line !== null && line !== tag;

    const currentDigest = await this.digest(tag);
    const lineDigest = currentDigest === null || !hasLine ? null : await this.digest(line);
    if (currentDigest === null || (hasLine && lineDigest === null)) return failure(null, currentDigest);

    const currentBase = await this.scanCandidate(currentDigest, platform);
    if (currentBase === null) return failure(null, currentDigest);

    const rules = relevanceRulesFor(owner, data);
    const attributable = attributableOf(currentBase);
    if (!hasLine || lineDigest === currentDigest) return result("no_better", [], attributable, currentDigest);

    const candidate = await this.scanCandidate(lineDigest!, platform);
    if (candidate === null) return failure(attributable, currentDigest);
    const better = !currentBase.truncated && !candidate.truncated && isBetter(currentBase.findings, candidate.findings, rules, currentBase.eol, candidate.eol);
    const entry: Entry = {
      ref: this.image.withTag(line).toString(),
      digest: lineDigest,
      kind: "line",
      better,
      fixed_ids: fixedIds(attributable ?? [], candidate.findings, rules.withAllMediums()),
      fixes: severityCounts(fixedOf(attributable ?? [], candidate.findings)),
      added: addedCount(relevantOf(currentBase.findings, rules), candidate.findings, rules),
      left: severityCounts(relevantOf(candidate.findings, rules)),
      eol: candidate.eol,
      scanned_at: iso8601(this.env.now()),
    };
    return result(better ? "ok" : "no_better", [entry], attributable, currentDigest);
  }

  private async evaluate(candidates: Array<{ kind: string; tag: string; digest: string }>): Promise<Entry[]> {
    if (candidates.length === 0) return [];
    const { scan, owner, data } = this.target;
    const rules = relevanceRulesFor(owner, data);
    const current = findings(scan);
    const currentRelevant = relevantOf(current, rules);
    const eol = dataGet(scan.summary, "eol_distro");
    const currentEol = isRecord(eol) ? eol : null;
    const entries: Entry[] = [];
    for (const candidate of candidates) {
      const report = await this.scanCandidate(candidate.digest, this.target.platform!);
      if (report === null) continue;
      entries.push({
        ref: this.image.withTag(candidate.tag).toString(),
        digest: candidate.digest,
        kind: candidate.kind,
        better: !report.truncated && isBetter(current, report.findings, rules, currentEol, report.eol),
        fixed_ids: fixedIds(current, report.findings, rules.withAllMediums()),
        fixes: severityCounts(fixedOf(currentRelevant, report.findings)),
        added: addedCount(currentRelevant, report.findings, rules),
        left: severityCounts(relevantOf(report.findings, rules)),
        eol: report.eol,
        scanned_at: iso8601(this.env.now()),
      });
    }
    return entries;
  }

  /** Grype on the SBOM of a candidate digest, made from the registry first when this server has none, under the scan lock. */
  private async scanCandidate(digest: string, platform: string): Promise<CandidateReport | null> {
    const { store, server } = this.env;
    const lock = new ServerLock(store, server);
    if (!(await lock.acquire())) {
      if (this.retryWhenBusy) throw new ScanLockBusy();
      this.error ??= "lock_busy";
      return null;
    }
    try {
      const hex = digest.slice("sha256:".length);
      const sbom = await store.findSbomId(digest);
      if (sbom !== null) {
        const grype = await this.runStep(this.commands.grype(hex), "grype", grypeStepTimeout(server));
        if (grype !== null && grype.code === 0) {
          await store.touchSbom(sbom);
          return this.report(grype);
        }
        if (grype === null || grype.code !== EXIT_DOCKER_RUN) {
          this.error ??= "scan";
          return null;
        }
      }
      if (!(await this.hasDiskSpace())) {
        this.error ??= "disk";
        return null;
      }
      if (!(await store.reserveDailyScan())) {
        this.error ??= "daily_limit";
        return null;
      }
      const created = await this.runStep(this.commands.sbomFromRegistry(`${this.image.qualifiedName()}@${digest}`, platform, hex, this.auth), "sbom", registrySbomStepTimeout(server));
      const packages = created !== null && created.code === 0 ? await this.runStep(this.commands.packages(hex), "packages", TIMEOUT_PACKAGES) : null;
      if (packages === null || packages.code !== 0) {
        this.error ??= "scan";
        return null;
      }
      const [payload, cut] = readPayload(packages);
      const parsed = parseSyftPackages(payload);
      await store.saveSbom({ imageId: digest, platform, packagesJson: JSON.stringify(parsed.packages), packagesTruncated: parsed.truncated || cut });
      const grype = await this.runStep(this.commands.grype(hex), "grype", grypeStepTimeout(server));
      if (grype === null || grype.code !== 0) {
        this.error ??= "scan";
        return null;
      }
      return this.report(grype);
    } finally {
      await lock.release();
    }
  }

  /** The disk rule of local scans with the size of the current image; one that is gone from the server counts as 0 bytes. */
  private async hasDiskSpace(): Promise<boolean> {
    if (this.currentImageSize === null) {
      this.currentImageSize = 0;
      if (typeof this.currentImageId === "string" && /^sha256:[a-f0-9]{64}$/.test(this.currentImageId)) {
        const inspect = await this.runStep(this.commands.inspect(this.currentImageId), "inspect", TIMEOUT_DEFAULT);
        const parts = inspect !== null && inspect.code === 0 ? trim(inspect.payload).split("|") : [];
        if (parts.length === 4 && /^\d{1,18}$/.test(parts[3]!)) this.currentImageSize = Number(parts[3]);
      }
    }
    try {
      await checkDiskSpace(this.env.remote, this.commands, this.currentImageSize);
    } catch (e) {
      if (e instanceof ScanFailed) return false;
      throw e;
    }
    return true;
  }

  private async digest(tag: string): Promise<string | null> {
    const payload = await this.registry(() => this.commands.digest(this.image.withTag(tag).toString(), null, this.auth), "digest");
    const digest = payload === null ? "" : trim(payload);
    return ImageRef.isValidDigest(digest) ? digest : null;
  }

  /** A registry command anonymously first; after a failure, once, with the server's login for the image's registry. */
  private async registry(commands: () => string[], step: string): Promise<string | null> {
    let result = await this.runStep(commands(), step, TIMEOUT_REGISTRY);
    if (result !== null && result.code === 0) {
      this.anonymousWorked = this.anonymousWorked || this.auth === null;
      return readPayload(result)[0];
    }
    if (result === null || EXIT_TIMEOUT.includes(result.code) || this.loginRead || this.anonymousWorked) {
      this.error ??= "registry";
      return null;
    }
    this.loginRead = true;
    const login = singleRegistryConfig(await this.env.remote([READ_CONFIG], TIMEOUT_DEFAULT), this.image.registry);
    if (login.status !== "ok") {
      this.authRequired = login.status === "helper" || !this.image.isDockerOfficial();
      this.error ??= "registry";
      return null;
    }
    this.auth = login.config;
    result = await this.runStep(commands(), step, TIMEOUT_REGISTRY);
    if (result !== null && result.code === 0) return readPayload(result)[0];
    this.authRequired = true;
    this.error ??= "registry";
    return null;
  }

  private failure(): CheckResult {
    return { status: this.authRequired ? "auth_required" : "failed", error: this.authRequired ? "registry_auth" : (this.error ?? "registry"), entries: [] };
  }

  private report(grype: Step): CandidateReport {
    const [payload, cut] = readPayload(grype);
    const report = parseGrypeReport(payload);
    return { findings: report.findings, eol: (report.eol ?? null) as Json, truncated: report.truncated || cut };
  }

  /** Null when the batch did not run or printed no marker for $step. */
  private async runStep(commands: string[], step: string, timeout: number): Promise<Step | null> {
    const parsed = parseOutput(await this.env.remote(commands, timeout));
    if (!(step in parsed.exit_codes)) return null;
    return { code: parsed.exit_codes[step]!, size: parsed.sizes[step] ?? null, payload: parsed.payload };
  }
}

/** PHP's trim() */
const trim = (s: string): string => s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
