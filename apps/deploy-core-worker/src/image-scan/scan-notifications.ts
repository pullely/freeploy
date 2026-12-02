// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/ScanNotifications.php (afterScan, reevaluate,
// betterCandidates, checkState, link, pageResource, current, extendsBaseline, createState, capCandidates, merge, idSet,
// isIn, ids) and app/Notifications/ImageScan/ExploitedProblemFound.php (the constructor, mainAction) (Apache-2.0),
// modified.
//
// DP-215: what the image security notifications told a team (spec 15.8), one deploy.image_scan_notification_states row
// per scan owner. After a completed scan (and after its version check) the owner is a baseline when it has no row (the
// row is created from what the current scans have, and nothing is sent), else new relevant findings with an exploit
// signal are alerted at once (ExploitedProblemFound) — unless their fix depends on a version or base check that is still
// outstanding, which holds them at most HOLD_MINUTES after the scan (the "image-scan-alert-check" instance looks again
// when the wait ends). The plan is pure (afterScanPlan); the caller runs it with the row locked and the current scans
// read under the lock, then sends the alert and starts the waits after the transaction.
import type { NotificationInput } from "../notifications/payloads.js";
import { NotificationText } from "../notifications/messages.js";
import type { Finding } from "./finding.js";
import { candidateStatus, SECURITY_ACTION_TYPES, updateCandidates, type AnyModel, type ImageScanRow, type ScanData, type ScanOwner, type SecurityActionType, type ServicePartModel } from "./model.js";
import { dataGet, list, str } from "./php.js";
import { isFresh, needsCandidates } from "./refresh-candidates.js";
import { currentFor, findings } from "./resource-scans.js";
import { exploitSignal, EXPLOITED, isRelevant } from "./rules.js";
import { baseImage, betterBase, blockedReason, forScan as actionsForScan, type SecurityAction } from "./security-actions.js";
import { relevanceRulesFor, versionsChecked } from "./security-status.js";
import { vulnerabilitiesUrl } from "./fleet-page.js";

/** Candidates kept per resource; the oldest go first. */
export const MAX_NOTIFIED_CANDIDATES = 200;
/** How long after its scan an exploited problem without a fix waits for the version check before it is alerted. */
export const HOLD_MINUTES = 60;
/** A baseline that a rescan (not a deploy) continues ends this long after it started. */
export const BASELINE_RESCAN_HOURS = 2;
/** Actions that only the version or base check finds. */
const CHECK_ACTIONS: readonly SecurityActionType[] = ["update_image", "pull_latest", "change_base"];

/** An image_scan_notification_states row as afterScan() reads it. */
export interface NotificationState {
  id: number;
  notifiedIds: string[];
  digestIds: string[];
  notifiedCandidates: string[];
  isBaseline: boolean;
  baselineDeploymentQueueId: number | null;
  createdAt: Date | null;
}

/** What afterScan() writes: a new baseline row (insertOrIgnore), or the columns of the locked row. */
export type StateWrite =
  | { kind: "create"; notifiedIds: string[]; digestIds: string[]; notifiedCandidates: string[]; isBaseline: true; baselineDeploymentQueueId: number | null }
  | { kind: "update"; id: number; isBaseline?: false; notifiedIds: string[]; digestIds: string[]; notifiedCandidates?: string[] };

export interface SignalEntry {
  finding: Finding;
  action: SecurityAction | null;
  held: boolean;
  incomplete: boolean;
  scanId: number;
  scannedAt: string | null;
}

interface Current {
  scans: ImageScanRow[];
  signal: SignalEntry[];
  fixable: Finding[];
  candidates: Map<string, Set<string>>;
  present: Set<string>;
  candidatesChecked: boolean;
}

const mbLower = (s: string): string => s.toLowerCase();
const idSet = (ids: readonly unknown[]): Set<string> => new Set(ids.map((id) => mbLower(str(id))));
const isIn = (finding: Finding, set: ReadonlySet<string>): boolean => [finding.id, ...finding.aliases].some((id) => set.has(mbLower(id)));
const ids = (list: readonly Finding[]): string[] => [...new Set(list.map((f) => f.id))];
const merge = (stored: readonly unknown[], add: readonly string[]): string[] => [...new Set([...stored.map((id) => str(id)), ...add])];

/** capCandidates(): unique keys, the newest last, at most MAX_NOTIFIED_CANDIDATES. */
export function capCandidates(keys: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const key of [...keys.map((k) => str(k))].reverse()) {
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique.reverse().slice(-MAX_NOTIFIED_CANDIDATES);
}

const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

/** checkState(): whether the scan's version check is outstanding, and whether it is incomplete. */
export function checkState(scan: ImageScanRow, owner: ScanOwner, data: ScanData): { outstanding: boolean; incomplete: boolean } {
  if (!needsCandidates(scan, owner, data)) return { outstanding: false, incomplete: false };
  const raw = dataGet(scan.candidates, "checked_at");
  const parsed = typeof raw === "string" ? Date.parse(raw) : NaN;
  const checkedAt = Number.isNaN(parsed) ? null : parsed;
  const scannedAt = scan.scannedAt === null ? null : Math.floor(scan.scannedAt.getTime() / 1000) * 1000;
  const afterScan = checkedAt !== null && (scannedAt === null || checkedAt >= scannedAt);
  return { outstanding: !afterScan && !isFresh(scan, owner, data), incomplete: !afterScan || !versionsChecked(scan, owner, false) };
}

/** betterCandidates(): the better images the resource can switch to (`ref@digest`) and a better base image (`base:{ref}`), each with the IDs it fixes. */
export function betterCandidates(scan: ImageScanRow, owner: ScanOwner, data: ScanData): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  if (owner.id === 0) return out;
  if (blockedReason(scan, owner, data) === null) {
    for (const entry of updateCandidates(scan)) {
      if (entry.kind === "line" || entry.kind === "same_tag") out.set(`${str(entry.ref)}@${str(entry.digest ?? "")}`, idSet(list(entry.fixed_ids ?? [])));
    }
  }
  const base = baseImage(scan, relevanceRulesFor(owner, data), data);
  if (base !== null) out.set(`base:${base.to}`, idSet(list(betterBase(scan)?.entry.fixed_ids ?? [])));
  return out;
}

/** current(): the current scans of the owner (or $only), decoded once. */
function current(owner: ScanOwner, data: ScanData, only: ImageScanRow[] | null, released: number | null): Current {
  const scans = only ?? currentFor(owner, data);
  const rules = relevanceRulesFor(owner, data);
  const out: Current = { scans, signal: [], fixable: [], candidates: new Map(), present: new Set(), candidatesChecked: true };
  const holdFrom = data.now.getTime() - HOLD_MINUTES * 60_000;
  for (const scan of scans) {
    data.owners.set(scan.id, owner);
    const byFinding = actionsForScan(scan, rules, data).byFinding;
    let check: { outstanding: boolean; incomplete: boolean } | null = null;
    for (const finding of findings(scan)) {
      for (const id of [finding.id, ...finding.aliases]) out.present.add(mbLower(id));
      if (!isRelevant(finding, rules)) continue;
      const action = byFinding.get(finding.id) ?? null;
      if (action !== null) out.fixable.push(finding);
      if (exploitSignal(finding) === null) continue;
      check ??= checkState(scan, owner, data);
      const waits = action === null || CHECK_ACTIONS.includes(action.type);
      out.signal.push({
        finding,
        action,
        held: waits && check.outstanding && scan.id !== released && scan.scannedAt !== null && scan.scannedAt.getTime() > holdFrom,
        incomplete: check.incomplete,
        scanId: scan.id,
        scannedAt: scan.scannedAt === null ? null : iso(scan.scannedAt),
      });
    }
    // PHP's `+=`: a key already there keeps its IDs.
    for (const [key, fixed] of betterCandidates(scan, owner, data)) if (!out.candidates.has(key)) out.candidates.set(key, fixed);
    const status = candidateStatus(scan);
    if (status === "failed" || dataGet(scan.candidates, "base.status") === "failed" || (status === null && needsCandidates(scan, owner, data))) out.candidatesChecked = false;
  }
  return out;
}

/** extendsBaseline(): a scan of the deployment that started the baseline adds to it — on a rescan only within BASELINE_RESCAN_HOURS. */
function extendsBaseline(state: NotificationState, deploymentId: number | null, explicit: boolean, now: Date): boolean {
  if (deploymentId === null || deploymentId !== state.baselineDeploymentQueueId) return false;
  return explicit || (state.createdAt !== null && state.createdAt.getTime() > now.getTime() - BASELINE_RESCAN_HOURS * 3_600_000);
}

export interface AfterScanInput {
  scan: ImageScanRow;
  owner: ScanOwner;
  /** Read under the state row's lock. */
  data: ScanData;
  state: NotificationState | null;
  /** The deployment that ran the scan (deploy path; null for rescans, Scan now and scans after a start). */
  deploymentId?: number | null;
  candidateCheck?: boolean;
  checkGaveUp?: boolean;
}

export interface AfterScanPlan {
  write: StateWrite | null;
  alert: SignalEntry[];
  /** The scans whose problems wait for their check: scan id → its scan time when the wait started. */
  held: Map<number, string | null>;
}

/** The locked part of afterScan(): what to write, what to alert, what to hold. The caller checked the team and the preview. */
export function afterScanPlan(input: AfterScanInput): AfterScanPlan {
  const { scan, owner, data, state } = input;
  const explicit = input.deploymentId !== undefined && input.deploymentId !== null;
  const deploymentId = explicit ? input.deploymentId! : scan.deploymentQueueId;
  const released = input.checkGaveUp ? scan.id : null;
  const none: AfterScanPlan = { write: null, alert: [], held: new Map() };
  const now = current(owner, data, null, released);
  if (now.scans.length === 0) return none;
  if (state === null) {
    return {
      ...none,
      write: { kind: "create", notifiedIds: ids(now.signal.map((e) => e.finding)), digestIds: ids(now.fixable), notifiedCandidates: capCandidates([...now.candidates.keys()]), isBaseline: true, baselineDeploymentQueueId: deploymentId },
    };
  }
  if (state.isBaseline && (input.candidateCheck || extendsBaseline(state, deploymentId, explicit, data.now))) {
    // A version check adds only what the checked scan has; a redeploy meanwhile is not part of the baseline.
    const recorded = input.candidateCheck ? current(owner, data, [scan], released) : now;
    return {
      ...none,
      write: {
        kind: "update",
        id: state.id,
        notifiedIds: merge(state.notifiedIds, ids(recorded.signal.map((e) => e.finding))),
        digestIds: merge(state.digestIds, ids(recorded.fixable)),
        notifiedCandidates: capCandidates([...state.notifiedCandidates, ...recorded.candidates.keys()]),
      },
    };
  }
  const notified = idSet(state.notifiedIds);
  const alert: SignalEntry[] = [];
  const held = new Map<number, string | null>();
  for (const entry of now.signal) {
    if (isIn(entry.finding, notified)) continue;
    if (entry.held) {
      held.set(entry.scanId, entry.scannedAt);
      continue;
    }
    alert.push(entry);
    for (const id of [entry.finding.id, ...entry.finding.aliases]) notified.add(mbLower(id));
  }
  const withAction = alert.filter((e) => e.action !== null);
  return {
    write: { kind: "update", id: state.id, isBaseline: false, notifiedIds: merge(state.notifiedIds, ids(alert.map((e) => e.finding))), digestIds: merge(state.digestIds, ids(withAction.map((e) => e.finding))) },
    alert,
    held,
  };
}

/** The team that owns the resource (Coolify: `$owner->team()`): none for a service's part without its service, or a resource outside an environment. */
export function ownerHasTeam(owner: ScanOwner): boolean {
  if (isPart(owner)) return owner.service !== null && owner.service.environment !== null;
  return owner.environment !== null;
}

const isPart = (m: AnyModel): m is ServicePartModel => m.kind === "serviceApplication" || m.kind === "serviceDatabase";

/** pageResource() and link(): the resource with a page (the service of a service's part) and its Security page's URL. */
export function pageOf(owner: ScanOwner, baseUrl: string): { name: string; uuid: string; url: string | null } {
  const resource: AnyModel = isPart(owner) && owner.service !== null ? owner.service : owner;
  if (isPart(resource)) return { name: str(resource.name), uuid: resource.uuid, url: null };
  const path = vulnerabilitiesUrl(resource);
  return { name: str(resource.name), uuid: resource.uuid, url: path === null ? null : `${baseUrl.replace(/\/+$/, "")}${path}` };
}

/** ExploitedProblemFound's constructor: the count, the KEV signal, the main action, whether the check is incomplete. */
export function exploitedProblemFound(owner: ScanOwner, problems: readonly SignalEntry[], baseUrl: string): Extract<NotificationInput, { class: "ExploitedProblemFound" }> {
  const page = pageOf(owner, baseUrl);
  const action = mainAction(problems);
  return {
    class: "ExploitedProblemFound",
    input: {
      resourceName: page.name,
      resourceUuid: page.uuid,
      url: page.url,
      count: problems.length,
      exploited: problems.some((p) => exploitSignal(p.finding) === EXPLOITED),
      action,
      checkIncomplete: action === null && problems.some((p) => p.incomplete),
    },
  };
}

/** mainAction(): the sentence of the action that fixes the most problems; on a tie the first in the order of the action types. */
function mainAction(problems: readonly SignalEntry[]): string | null {
  const tally = new Map<string, { count: number; order: number; first: number }>();
  for (const p of problems) {
    const a = p.action;
    if (a === null || a.sentence === "") continue;
    const t = tally.get(a.sentence) ?? { count: 0, order: SECURITY_ACTION_TYPES.indexOf(a.type), first: tally.size };
    t.count++;
    tally.set(a.sentence, t);
  }
  if (tally.size === 0) return null;
  const [sentence] = [...tally].sort(([, x], [, y]) => y.count - x.count || x.order - y.order || x.first - y.first)[0]!;
  return NotificationText.plain(sentence);
}
