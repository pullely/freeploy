// Derived from coollabsio/coolify@91b7e3e:app/Jobs/RefreshCandidatesJob.php, app/Jobs/ImageScanAlertCheckJob.php,
// app/Actions/ImageScan/ScanImage.php (notifyAfterScan, queueCandidateCheck), app/Actions/ImageScan/RefreshCandidates.php
// (markQueued, forgetQueued, store) and app/Services/ImageScan/ScanNotifications.php (afterScan, reevaluate)
// (Apache-2.0), modified.
//
// DP-215: the version check and the scan notifications as kinds of the server's Workflow (SERVER_INSTALL_WORKFLOW):
//
//   "image-scan-candidates"   RefreshCandidatesJob — the check of one scan, one step per attempt; a busy server lock
//                             sleeps 60, 120, then 300 seconds (ten attempts). The result is written to the scan's
//                             `candidates`, its summary refreshed, then ScanNotifications::afterScan(candidateCheck).
//   "image-scan-alert-check"  ImageScanAlertCheckJob — HOLD_MINUTES + 1 minutes after a scan whose exploited problems
//                             wait for their check, afterScan(candidateCheck) once more (three attempts).
//
// After every completed scan of an "image-scan" instance, afterCompletedScan() runs ScanImage's notifyAfterScan() and
// queueCandidateCheck(). A step's result is a word; no registry credential, finding or notification text is in it.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  addImageScanCache,
  candidateScansToday,
  findImageScanCheckTarget,
  forgetImageScanCache,
  getImageScanCache,
  insertImageScanNotificationState,
  isPreviewDeployment,
  lockImageScanNotificationState,
  putImageScanCache,
  reserveCandidateScan,
  saveImageScanCandidates,
  updateImageScanNotificationState,
  type ImageScanNotificationStateRow,
} from "@saas/db/deploy";
import { findResource, loadScanData, phpArrayJson, refreshScanSummary } from "./data.js";
import type { ImageScanRow, ScanData, ScanOwner, ScanResource } from "./model.js";
import { list, parseTime, str } from "./php.js";
import { policyFor } from "./policy.js";
import { DAILY_CANDIDATE_SCANS, isFresh, MAX_CANDIDATE_SCANS, refreshCandidates, shouldRefresh, versionCheckQueuedKey, type CandidateEnv } from "./refresh-candidates.js";
import { afterScanPlan, exploitedProblemFound, HOLD_MINUTES, ownerHasTeam, type NotificationState } from "./scan-notifications.js";
import { decryptor, inOrg, lockRetryDelay, MAX_ATTEMPTS, scanEnvOf, type AlertCheckParams, type CandidateCheckParams, type ImageScanDeps, type ImageScanSteps } from "./scan-jobs.js";
import { MAX_GRYPE_TIMEOUT, MAX_SYFT_TIMEOUT } from "./scanner-commands.js";

/** ScanImage::MAX_SCANNER_STEPS_SECONDS: the registry SBOM, the packages and two Grype runs at the highest limits. */
const MAX_SCANNER_STEPS_SECONDS = MAX_SYFT_TIMEOUT + 60 + 360 + 2 * (MAX_GRYPE_TIMEOUT + 60);
/** RefreshCandidatesJob::$uniqueFor: two candidate scans and the current base image's, plus the registry calls. */
export const CANDIDATE_CHECK_SECONDS = (MAX_CANDIDATE_SCANS + 1) * MAX_SCANNER_STEPS_SECONDS + 1800;
/** The Workflow step time limit of a check's attempt. */
export const CANDIDATE_STEP_MINUTES = Math.ceil(CANDIDATE_CHECK_SECONDS / 60) + 5;
const ALERT_CHECK_TRIES = 3;
const ALERT_CHECK_BACKOFF = [60, 300];

const now = (deps: ImageScanDeps): Date => (deps.now ?? (() => new Date()))();

interface Loaded {
  scan: ImageScanRow;
  owner: ScanOwner;
  resource: ScanResource;
  data: ScanData;
  platform: string | null;
  serverId: string;
}

/** The scan with its owner and the engine's data (ResourceScans' relations), read in the transaction; null when it is gone. */
async function loadScan(tx: SqlExecutor, deps: ImageScanDeps, orgId: string, scanId: number): Promise<Loaded | null> {
  const row = await findImageScanCheckTarget(tx, scanId);
  if (row === null || row.page_type === null || row.page_uuid === null) return null;
  const resource = await findResource(tx, row.page_type, row.page_uuid, decryptor(tx, orgId, deps.secret));
  if (resource === null) return null;
  const data = await loadScanData(tx, [resource], now(deps), true);
  const scan = data.scans.find((s) => s.id === scanId);
  const owner = scan === undefined ? undefined : data.owners.get(scan.id);
  if (scan === undefined || owner === undefined) return null;
  return { scan, owner, resource, data, platform: row.platform, serverId: row.server_id };
}

const stateOf = (r: ImageScanNotificationStateRow): NotificationState => ({
  id: Number(r.id),
  notifiedIds: list(r.notified_ids).map(str),
  digestIds: list(r.digest_ids).map(str),
  notifiedCandidates: list(r.notified_candidates).map(str),
  isBaseline: r.is_baseline,
  baselineDeploymentQueueId: r.baseline_deployment_queue_id === null ? null : Number(r.baseline_deployment_queue_id),
  createdAt: parseTime(r.created_at),
});

/**
 * ScanNotifications::afterScan(): under the owner's state row lock, a baseline is created or extended, or new exploited
 * problems are alerted; after the transaction the alert is sent and the waits start. Errors are reported, never thrown
 * (notifyAfterScan(), reevaluate()), unless `rethrow` (ImageScanAlertCheckJob retries).
 */
export async function afterScan(deps: ImageScanDeps, orgId: string, scanId: number, options: { candidateCheck?: boolean; checkGaveUp?: boolean; rethrow?: boolean } = {}): Promise<void> {
  const followUp = deps.followUp;
  if (followUp === undefined) return;
  try {
    const outcome = await inOrg(deps, orgId, async (tx) => {
      const first = await loadScan(tx, deps, orgId, scanId);
      if (first === null || first.scan.status !== "completed" || !ownerHasTeam(first.owner)) return null;
      if (first.scan.deploymentQueueId !== null && (await isPreviewDeployment(tx, first.scan.deploymentQueueId))) return null;
      // The current scans are read under the lock, so a scan that lands meanwhile is not recorded without notice.
      const locked = await lockImageScanNotificationState(tx, first.owner.morphClass, first.owner.id);
      const loaded = (await loadScan(tx, deps, orgId, scanId)) ?? first;
      const plan = afterScanPlan({ scan: loaded.scan, owner: loaded.owner, data: loaded.data, state: locked === null ? null : stateOf(locked), candidateCheck: options.candidateCheck === true, checkGaveUp: options.checkGaveUp === true });
      const write = plan.write;
      if (write?.kind === "create") {
        await insertImageScanNotificationState(tx, orgId, { resourceType: loaded.owner.morphClass, resourceId: loaded.owner.id, ...write });
      } else if (write?.kind === "update") {
        await updateImageScanNotificationState(tx, write.id, write);
      }
      return { plan, owner: loaded.owner };
    });
    if (outcome === null) return;
    const { plan, owner } = outcome;
    if (plan.alert.length > 0) await followUp.notify(orgId, exploitedProblemFound(owner, plan.alert, followUp.baseUrl));
    // After the alert, so a failed dispatch cannot lose an alert whose IDs are recorded already.
    for (const [heldScanId, scannedAt] of plan.held) {
      await dispatchOnce(followUp.workflow, `image-scan-alert-${heldScanId}-${(Date.parse(scannedAt ?? "") || 0).toString(36)}`, { kind: "image-scan-alert-check", orgId, scanId: heldScanId, scannedAt });
    }
  } catch (e) {
    if (options.rethrow) throw e;
    // report($e)
  }
}

/** ShouldBeUnique: a second dispatch while one of the same id exists is dropped. */
async function dispatchOnce(workflow: NonNullable<ImageScanDeps["followUp"]>["workflow"], id: string, params: CandidateCheckParams | AlertCheckParams): Promise<void> {
  try {
    await workflow.create({ id, params });
  } catch {
    // Queued already.
  }
}

/** RefreshCandidatesJob::queueCheck(): the check marked as queued, then dispatched (once while it is queued or running). */
export async function queueCandidateCheck(deps: ImageScanDeps, orgId: string, scanId: number): Promise<boolean> {
  const followUp = deps.followUp;
  if (followUp === undefined) return false;
  const queued = await inOrg(deps, orgId, async (tx) => {
    if ((await getImageScanCache(tx, versionCheckQueuedKey(scanId))) !== null) return false;
    await putImageScanCache(tx, orgId, versionCheckQueuedKey(scanId), true, CANDIDATE_CHECK_SECONDS);
    return true;
  });
  if (!queued) return false;
  await dispatchOnce(followUp.workflow, `image-scan-candidates-${scanId}-${now(deps).getTime().toString(36)}`, { kind: "image-scan-candidates", orgId, scanId });
  return true;
}

/** ScanImage::run() after a completed scan, outside the lock: notifyAfterScan(), then queueCandidateCheck() when shouldRefresh(). */
export async function afterCompletedScan(deps: ImageScanDeps, orgId: string, scanId: number): Promise<void> {
  await afterScan(deps, orgId, scanId);
  try {
    const refresh = await inOrg(deps, orgId, async (tx) => {
      const loaded = await loadScan(tx, deps, orgId, scanId);
      return loaded !== null && shouldRefresh(loaded.scan, loaded.owner, loaded.data);
    });
    if (refresh) await queueCandidateCheck(deps, orgId, scanId);
  } catch {
    // report($e)
  }
}

const forgetQueued = (deps: ImageScanDeps, orgId: string, scanId: number) => inOrg(deps, orgId, (tx) => forgetImageScanCache(tx, versionCheckQueuedKey(scanId)));

/**
 * DP-216: ImageRescanJob::refreshCandidates() for one rescanned scan — the check run here, under RefreshCandidatesJob's
 * unique lock (the queued mark: a queued or running check of the scan does it instead); a busy server lock moves it to a
 * queued check. "skipped" when nothing was run.
 */
export async function refreshCandidatesNow(deps: ImageScanDeps, orgId: string, scanId: number): Promise<"skipped" | "checked" | "queued"> {
  const refresh = await inOrg(deps, orgId, async (tx) => {
    const loaded = await loadScan(tx, deps, orgId, scanId);
    return loaded !== null && shouldRefresh(loaded.scan, loaded.owner, loaded.data);
  });
  if (!refresh) return "skipped";
  if (!(await inOrg(deps, orgId, (tx) => addImageScanCache(tx, orgId, versionCheckQueuedKey(scanId), true, CANDIDATE_CHECK_SECONDS)))) return "skipped";
  let busy = false;
  try {
    busy = (await candidateCheckOnce(deps, { kind: "image-scan-candidates", orgId, scanId }, false)) === "busy";
  } finally {
    // A check that ran forgot the mark itself.
    if (busy) await forgetQueued(deps, orgId, scanId);
  }
  if (!busy) return "checked";
  await queueCandidateCheck(deps, orgId, scanId);
  return "queued";
}

/** One attempt of RefreshCandidatesJob::handle(): "busy" when the server lock was taken and a later attempt retries. */
export async function candidateCheckOnce(deps: ImageScanDeps, params: CandidateCheckParams, lastAttempt: boolean): Promise<"busy" | "done"> {
  const { orgId, scanId } = params;
  const loaded = await inOrg(deps, orgId, (tx) => loadScan(tx, deps, orgId, scanId));
  if (loaded === null) {
    await forgetQueued(deps, orgId, scanId);
    return "done";
  }
  // The daily rescan checked it meanwhile.
  if (isFresh(loaded.scan, loaded.owner, loaded.data)) {
    await forgetQueued(deps, orgId, scanId);
    return "done";
  }
  try {
    const env = await scanEnvOf(deps, orgId, loaded.serverId);
    if (env === null) {
      await afterScan(deps, orgId, scanId, { candidateCheck: true, checkGaveUp: true });
      await forgetQueued(deps, orgId, scanId);
      return "done";
    }
    const server = loaded.data.servers.get(loaded.scan.serverId) ?? null;
    const candidateEnv: CandidateEnv = {
      server: env.server,
      remote: env.remote,
      now: env.now,
      runId: env.runId,
      store: {
        ...env.store,
        dailyScansLeft: async () => Math.max(0, DAILY_CANDIDATE_SCANS - (await inOrg(deps, orgId, (tx) => candidateScansToday(tx, loaded.serverId)))),
        reserveDailyScan: () => inOrg(deps, orgId, (tx) => reserveCandidateScan(tx, loaded.serverId, DAILY_CANDIDATE_SCANS)),
      },
    };
    const outcome = await refreshCandidates(candidateEnv, { scan: loaded.scan, owner: loaded.owner, data: loaded.data, platform: loaded.platform, scanEnabled: policyFor(loaded.owner, loaded.data, server).scanEnabled }, !lastAttempt);
    if (outcome.kind === "busy") return "busy";
    if (outcome.kind === "skipped") {
      await afterScan(deps, orgId, scanId, { candidateCheck: true, checkGaveUp: outcome.checkGaveUp });
    } else {
      // store(): the result on the current row, its summary recomputed, then the alert that waited for the check.
      const stored = await inOrg(deps, orgId, async (tx) => {
        if (!(await saveImageScanCandidates(tx, scanId, phpArrayJson(outcome.candidates)))) return false;
        await refreshScanSummary(tx, scanId, now(deps), decryptor(tx, orgId, deps.secret));
        return true;
      });
      if (stored) await afterScan(deps, orgId, scanId, { candidateCheck: true });
    }
    await forgetQueued(deps, orgId, scanId);
    return "done";
  } catch {
    // failed(): the check stored no result, so an alert that waits for it is sent now.
    await forgetQueued(deps, orgId, scanId);
    await afterScan(deps, orgId, scanId, { candidateCheck: true, checkGaveUp: true });
    return "done";
  }
}

/** RefreshCandidatesJob over its attempts: a busy lock retries after 60, 120, then 300 seconds. */
export async function runCandidateCheckJob(steps: ImageScanSteps, deps: ImageScanDeps, params: CandidateCheckParams): Promise<"done"> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const result = await steps.do(`check attempt ${attempt}`, () => candidateCheckOnce(deps, params, attempt >= MAX_ATTEMPTS));
    if (result !== "busy") break;
    await steps.sleep(`lock busy ${attempt}`, lockRetryDelay(attempt));
  }
  return "done";
}

/** ImageScanAlertCheckJob: delayed HOLD_MINUTES + 1 minutes, three tries with a backoff of 60 and 300 seconds. */
export async function runAlertCheckJob(steps: ImageScanSteps, deps: ImageScanDeps, params: AlertCheckParams): Promise<"done"> {
  await steps.sleep("hold", (HOLD_MINUTES + 1) * 60);
  for (let attempt = 1; attempt <= ALERT_CHECK_TRIES; attempt++) {
    const result = await steps.do(`alert check ${attempt}`, async () => {
      try {
        await afterScan(deps, params.orgId, params.scanId, { candidateCheck: true, rethrow: true });
        return "done";
      } catch {
        return "failed";
      }
    });
    if (result === "done" || attempt === ALERT_CHECK_TRIES) break;
    await steps.sleep(`alert check backoff ${attempt}`, ALERT_CHECK_BACKOFF[attempt - 1]!);
  }
  return "done";
}
