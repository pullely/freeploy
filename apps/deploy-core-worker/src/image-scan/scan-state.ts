// Derived from coollabsio/coolify@91b7e3e:app/Livewire/ImageScan/Vulnerabilities.php (progress, checkpoints,
// errorMessages, CHECKPOINTS, STAGE_CHECKPOINT, scanNow) (Apache-2.0), modified.
//
// What the resource's Security page reads of a running or failed scan (DP-181): the progress and last error each owner's
// scan keeps in deploy.image_scan_cache (ScanImage::progressCacheKey(), lastErrorCacheKey()), and Scan now's rate limit.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { addImageScanCache, getImageScanCacheMany } from "@saas/db/deploy";
import type { ScanOwner } from "./model.js";
import { lastErrorKey, progressKey } from "./scan-image.js";
import { errorCodeMessage } from "./server-scanning.js";

const CHECKPOINTS = ["Start scan", "Update database", "Read image", "Find vulnerabilities"];
const STAGE_CHECKPOINT: Record<string, number> = { queued: 0, database: 1, pull: 2, inspect: 2, sbom: 2, vulnerabilities: 3 };

export const SCAN_NOW_MESSAGES = { tooSoon: "A scan started less than a minute ago. Try again later." } as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** progress(): the first owner's running scan. */
export async function progressOf(tx: SqlExecutor, owners: readonly ScanOwner[]): Promise<Record<string, unknown> | null> {
  const entries = await getImageScanCacheMany(tx, owners.map(progressKey));
  for (const owner of owners) {
    const progress = entries.get(progressKey(owner));
    if (isObject(progress)) return progress;
  }
  return null;
}

/** checkpoints(): the checkpoint list of a running scan. */
export function checkpoints(progress: Record<string, unknown> | null): Array<{ title: string; status: string }> {
  if (progress === null) return [];
  const current = STAGE_CHECKPOINT[String(progress.stage ?? "")] ?? 0;
  return CHECKPOINTS.map((title, index) => ({ title, status: index < current ? "success" : index === current ? "running" : "pending" }));
}

/** errorMessages(): the owners' last scan errors as their fixed messages, with the error log for who may update. */
export async function errorMessages(tx: SqlExecutor, owners: readonly ScanOwner[], showDetail: boolean): Promise<Array<{ message: string; detail: string | null }>> {
  const entries = await getImageScanCacheMany(tx, owners.map(lastErrorKey));
  const messages = new Map<string, { message: string; detail: string | null }>();
  for (const owner of owners) {
    const error = entries.get(lastErrorKey(owner));
    if (!isObject(error)) continue;
    const context = isObject(error.context) ? error.context : {};
    const message = errorCodeMessage(String(error.code ?? ""), context);
    if (message === null) continue;
    const detail = showDetail && typeof context.detail === "string" ? context.detail : null;
    messages.set(`${message}\n${detail ?? ""}`, { message, detail });
  }
  return [...messages.values()];
}

/** RateLimiter::attempt("image-scan-now:{morph}:{id}", 1, …, 60): true when this is the minute's first Scan now. */
export const scanNowAttempt = (tx: SqlExecutor, orgId: string, resource: { morphClass: string; id: number }): Promise<boolean> =>
  addImageScanCache(tx, orgId, `image-scan-now:${resource.morphClass}:${resource.id}`, 1, 60);
