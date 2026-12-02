// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ImageScanDigestJob.php (whole) and app/Jobs/ServerManagerJob.php
// (dispatchImageScanDigests, imageScanDigestCron) (Apache-2.0), modified.
//
// DP-218: the daily security digest of one org (spec 15.8), as the "image-scan-digest" kind of the server's Workflow:
// the resources that became update_available or update_now (new problems with an action, or a new fixing version) or
// check_needed, the ignores that end within 7 days (each named once per end date) and the servers whose rescans failed
// 2 days in a row (once per run of failures). One VulnerabilityDigest is sent only when something changed; then what it
// covered is recorded in each scan owner's notification state (ScanNotifications::applyDigest()). A resource whose
// status is check_needed only because its version check did not finish yet is skipped until it did; while a resource
// needs a check, its new problems and fixing versions wait at most MAX_HELD_DIGESTS digests; fixes of problems with an
// exploit signal never wait. The decision is pure (digestOf()); the job reads, sends, then writes each owner's row under
// its lock. The cron starts it at Coolify's per-team slot between 06:00 and 07:59, once per occurrence.
import {
  asPlatformAdmin,
  findDigestState,
  getImageScanCache,
  insertDigestState,
  isApplicationDeploying,
  listEndingImageScanIgnores,
  listImageScanningServers,
  listOrgsToDigest,
  putImageScanCache,
  updateDigestState,
  type DigestStateRow,
} from "@saas/db/deploy";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import type { VulnerabilityDigestResource } from "../notifications/notification.js";
import { listResources, loadScanData } from "./data.js";
import { vulnerabilitiesUrl } from "./fleet-page.js";
import { keyOf, type IgnoreRow, type ScanData, type ScanOwner, type ScanResource } from "./model.js";
import { list, parseTime, str } from "./php.js";
import { currentFor, uncheckedComposeImages } from "./resource-scans.js";
import { failedDays, failuresKey, isFailureNotified, markFailureNotified } from "./rescan-job.js";
import { applyDigestWrite, digestPlan, type DigestMark, type DigestState } from "./scan-notifications.js";
import { badge } from "./security-sentences.js";
import { primaryOf, REASON_VERSIONS_UNCHECKED, type ResourceSecurity } from "./security-status.js";
import { action as teamAction, loadTeamVulnerabilities, STATUS_ORDER, type TeamEntry } from "./team-vulnerabilities.js";
import { decryptor, inOrg, scanEnvOf, type DigestParams, type ImageScanDeps, type ImageScanSteps, type ImageScanWorkflow } from "./scan-jobs.js";

export const IGNORE_WINDOW_DAYS = 7;
/** While a resource needs a check, its new problems without an exploit signal wait at most this many digests. */
export const MAX_HELD_DIGESTS = 3;

export const ignoreCacheKey = (ignoreId: number): string => `image-scan-digest:ignore:${ignoreId}`;
const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

/** ServerManagerJob::imageScanDigestCron(): daily at a stable per-team time between 06:00 and 07:59. */
export function imageScanDigestCron(teamId: number): string {
  const slot = teamId % 120;
  return `${slot % 60} ${6 + Math.floor(slot / 60)} * * *`;
}

/** Freeploy's team id for the slot: an org has a UUID, so its first 32 bits stand for Coolify's team id. */
export const digestTeamNumber = (orgId: string): number => Number.parseInt(orgId.replace(/-/g, "").slice(0, 8), 16) || 0;

/** The digest's resource line, with the email's why-rows. */
export type DigestResource = VulnerabilityDigestResource & { why: ResourceSecurity["why"] };

export interface DigestInput {
  entries: readonly TeamEntry[];
  data: ScanData;
  /** Each scan owner's state row (by keyOf()); missing is no row. */
  states: ReadonlyMap<string, DigestState | null>;
  /** The applications with a queued or running deployment. */
  deploying: ReadonlySet<number>;
  /** The org's resources, to name an ignore's resource. */
  resources: readonly ScanResource[];
  /** endingIgnores(): already without those named with this end date. */
  endingIgnores: readonly IgnoreRow[];
  failingServers: ReadonlyArray<{ name: string; uuid: string }>;
  baseUrl: string;
}

export interface DigestOutcome {
  digest: { resources: DigestResource[]; ignores: Array<{ resource: string | null; id: string | null; package: string | null; expires_at: string }>; servers: Array<{ name: string; url: string }> } | null;
  marks: DigestMark[];
}

/** ScanNotifications::link() of a resource with a page. */
const linkOf = (resource: ScanResource, baseUrl: string): string | null => {
  const path = vulnerabilitiesUrl(resource);
  return path === null ? null : `${baseUrl.replace(/\/+$/, "")}${path}`;
};

/** buildResourceDigest(): the digest line of one resource page, or null; its marks (only when the line was built). */
export function resourceDigest(entry: TeamEntry, input: Pick<DigestInput, "data" | "states" | "deploying" | "baseUrl">): { line: DigestResource | null; marks: DigestMark[] } {
  const { data } = input;
  const security = entry.security;
  const owners = new Map<string, ScanOwner>();
  for (const scan of entry.scans) {
    const owner = data.owners.get(scan.id);
    if (owner !== undefined && !owners.has(keyOf(owner))) owners.set(keyOf(owner), owner);
  }
  const plans = [...owners.values()]
    .map((owner) =>
      digestPlan(owner, data, input.states.get(keyOf(owner)) ?? null, {
        deploying: owner.kind === "application" && input.deploying.has(owner.id),
        uncheckedComposeImages: uncheckedComposeImages(owner, currentFor(owner, data), data),
      }),
    )
    .filter((p) => p !== null);
  if (plans.length === 0) return { line: null, marks: [] };
  const needsCheck = security.status === "check_needed";
  if (needsCheck && security.checkReason === REASON_VERSIONS_UNCHECKED && plans.some((p) => p.pending)) return { line: null, marks: [] };

  const active = plans.filter((p) => !p.baseline);
  const holds = (p: (typeof plans)[number]): boolean => p.newFixable.length > p.newSignalFixable.length || p.newCandidates.length > p.newSignalCandidates.length;
  const bypass = needsCheck && active.some((p) => p.newSignalFixable.length > 0 || p.newSignalCandidates.length > 0);
  const release = needsCheck && active.some((p) => p.heldDigests >= MAX_HELD_DIGESTS) && active.some(holds);
  const report =
    security.status === "update_now" || security.status === "update_available"
      ? active.some((p) => p.newFixable.length > 0 || p.newCandidates.length > 0)
      : security.status === "check_needed"
        ? active.length > 0 && (bypass || release || !active.some((p) => p.checkReported))
        : false;

  const marks: DigestMark[] = [];
  for (const plan of plans) {
    const mark: DigestMark = { ...plan.mark, checkReported: needsCheck, heldDigests: 0 };
    if (needsCheck && !plan.baseline && !release) {
      mark.addDigestIds = [...new Set(plan.newSignalFixable.map((f) => f.id))];
      mark.addCandidates = plan.newSignalCandidates;
      mark.heldDigests = holds(plan) ? plan.heldDigests + 1 : 0;
    }
    marks.push(mark);
  }
  if (!report) return { line: null, marks };

  let actionText = teamAction(security, data.now)?.text ?? null;
  const primary = primaryOf(security);
  if (needsCheck && (bypass || release) && primary !== null && primary.sentence.trim() !== "") actionText = primary.sentence;
  return {
    line: {
      name: str(entry.resource.name),
      uuid: entry.resource.uuid,
      url: linkOf(entry.resource, input.baseUrl),
      status: security.status,
      badge: badge(security.status) ?? "",
      action: actionText,
      why: needsCheck && !bypass && !release ? [] : security.why,
    },
    marks,
  };
}

/** handle()'s decision: the digest to send (null: nothing changed) and the marks to record either way. */
export function digestOf(input: DigestInput): DigestOutcome {
  const marks: DigestMark[] = [];
  const resources: DigestResource[] = [];
  for (const entry of input.entries) {
    if (!entry.scanned) continue;
    try {
      const { line, marks: m } = resourceDigest(entry, input);
      marks.push(...m);
      if (line !== null) resources.push(line);
    } catch {
      // report($e)
    }
  }
  if (resources.length === 0 && input.endingIgnores.length === 0 && input.failingServers.length === 0) return { digest: null, marks };
  const order = new Map<string, number>(STATUS_ORDER.map((s, i) => [s, i]));
  resources.sort((a, b) => (order.get(a.status) ?? 99) - (order.get(b.status) ?? 99) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const nameOf = (type: string | null, id: number | null): string | null => {
    if (type === null || id === null) return null;
    for (const r of input.resources) {
      if (r.morphClass === type && r.id === id) return str(r.name);
      // pageResource(): a service's application or database names its service.
      if (r.kind === "service" && [...r.applications, ...r.databases].some((p) => p.morphClass === type && p.id === id)) return str(r.name);
    }
    return null;
  };
  return {
    digest: {
      resources,
      ignores: input.endingIgnores.map((i) => ({ resource: nameOf(i.resourceType, i.resourceId), id: i.vulnerabilityId, package: i.package, expires_at: i.expiresAt!.toISOString().slice(0, 10) })),
      servers: input.failingServers.map((s) => ({ name: s.name, url: `${input.baseUrl.replace(/\/+$/, "")}/server/${s.uuid}` })),
    },
    marks,
  };
}

const stateOf = (r: DigestStateRow | null): DigestState | null =>
  r === null
    ? null
    : { notifiedIds: list(r.notified_ids).map(str), digestIds: list(r.digest_ids).map(str), notifiedCandidates: list(r.notified_candidates).map(str), isBaseline: r.is_baseline, checkReported: r.check_reported, heldDigests: Number(r.held_digests) };

/** ImageScanDigestJob::handle() for one org. */
export async function runImageScanDigest(deps: ImageScanDeps, orgId: string): Promise<{ sent: boolean; marks: number }> {
  const followUp = deps.followUp;
  if (followUp === undefined) return { sent: false, marks: 0 };
  const now = (deps.now ?? (() => new Date()))();
  const loaded = await inOrg(deps, orgId, async (tx) => {
    const resources = await listResources(tx, decryptor(tx, orgId, deps.secret));
    const data = await loadScanData(tx, resources, now, true);
    const entries = loadTeamVulnerabilities(resources, data);
    const states = new Map<string, DigestState | null>();
    const deploying = new Set<number>();
    for (const entry of entries) {
      if (!entry.scanned) continue;
      for (const scan of entry.scans) {
        const owner = data.owners.get(scan.id);
        if (owner === undefined || states.has(keyOf(owner))) continue;
        states.set(keyOf(owner), stateOf(await findDigestState(tx, owner.morphClass, owner.id)));
        if (owner.kind === "application" && (await isApplicationDeploying(tx, owner.id))) deploying.add(owner.id);
      }
    }
    const endingIgnores: IgnoreRow[] = [];
    for (const i of await listEndingImageScanIgnores(tx, now, IGNORE_WINDOW_DAYS)) {
      const expiresAt = parseTime(i.expires_at)!;
      if ((await getImageScanCache(tx, ignoreCacheKey(i.id))) === iso(expiresAt)) continue;
      endingIgnores.push({ id: i.id, uuid: "", resourceType: i.resource_type, resourceId: i.resource_id, vulnerabilityId: i.vulnerability_id, package: i.package, reason: "", expiresAt, createdAt: null });
    }
    const failingServers: Array<{ id: string; name: string; uuid: string }> = [];
    for (const s of await listImageScanningServers(tx)) {
      if (s.transferred) continue;
      const state = await getImageScanCache(tx, failuresKey(s.id));
      if (failedDays(state) >= 2 && !isFailureNotified(state)) failingServers.push({ id: s.id, name: s.name, uuid: s.uuid });
    }
    return { resources, data, entries, states, deploying, endingIgnores, failingServers };
  });
  const outcome = digestOf({ ...loaded, baseUrl: followUp.baseUrl });
  if (outcome.digest !== null) {
    await followUp.notify(orgId, { class: "VulnerabilityDigest", input: { digest: outcome.digest } });
    await inOrg(deps, orgId, async (tx) => {
      for (const i of loaded.endingIgnores) {
        const expiresAt = i.expiresAt!;
        await putImageScanCache(tx, orgId, ignoreCacheKey(i.id), iso(expiresAt), Math.max(1, Math.ceil((expiresAt.getTime() + 86_400_000 - now.getTime()) / 1000)));
      }
    });
    for (const s of loaded.failingServers) {
      const env = await scanEnvOf(deps, orgId, s.id);
      if (env !== null) await markFailureNotified(env.store, s.id);
    }
  }
  for (const mark of outcome.marks) {
    try {
      // applyDigest(): under the row lock.
      await inOrg(deps, orgId, async (tx) => {
        const row = await findDigestState(tx, mark.ownerType, mark.ownerId, true);
        const write = applyDigestWrite(mark, stateOf(row));
        if (write.kind === "create") await insertDigestState(tx, orgId, mark.ownerType, mark.ownerId, write);
        else await updateDigestState(tx, Number(row!.id), write);
      });
    } catch {
      // report($e)
    }
  }
  return { sent: outcome.digest !== null, marks: outcome.marks.length };
}

/** The "image-scan-digest" instance: one step. */
export async function runImageScanDigestJob(steps: ImageScanSteps, deps: ImageScanDeps, params: DigestParams): Promise<"done"> {
  await steps.do("digest", async () => {
    const r = await runImageScanDigest(deps, params.orgId);
    return r.sent ? "sent" : "nothing";
  });
  return "done";
}

/** dispatchImageScanDigests(): each org with a server that scans images, at its slot, once per occurrence. */
export async function dispatchImageScanDigests(orgIds: readonly string[], workflow: ImageScanWorkflow, at: Date): Promise<{ dispatched: number; failed: number }> {
  const summary = { dispatched: 0, failed: 0 };
  for (const orgId of orgIds) {
    // The instance's timezone: Freeploy's is UTC.
    const occurrence = dueCronOccurrence(imageScanDigestCron(digestTeamNumber(orgId)), at, "UTC", CATCH_UP_WINDOW_MINUTES);
    if (occurrence === null) continue;
    try {
      await workflow.create({ id: `image-scan-digest-${orgId}-${occurrence.getTime().toString(36)}`, params: { kind: "image-scan-digest", orgId } });
      summary.dispatched++;
    } catch {
      summary.failed++;
    }
  }
  return summary;
}

/** The scheduled() handler's digests: nothing without the executor and the server's Workflow. */
export async function runImageScanDigestCron(env: Env, at: Date): Promise<{ dispatched: number; failed: number } | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const workflow = env.SERVER_INSTALL_WORKFLOW;
  const db = createSqlExecutor(env.PLATFORM_DB);
  try {
    const orgs = await asPlatformAdmin(db, (tx) => listOrgsToDigest(tx));
    return await dispatchImageScanDigests(orgs, { create: (options) => workflow.create(options) }, at);
  } finally {
    await db.dispose();
  }
}
