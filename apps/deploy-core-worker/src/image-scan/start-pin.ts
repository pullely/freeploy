// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/ImageStartPin.php (Apache-2.0), modified.
//
// The exact build of a "Pull latest" security update (DP-219): the digest that was scanned, waiting for the next start of
// the resource that runs it. The start pulls that digest and gives it the configured tag, so the containers keep the tag
// (`mysql:8`) but run the scanned build, even when the publisher pushed another build since. Kept in the org's image scan
// cache (deploy.image_scan_cache, migration 790) under Coolify's key, for six hours. Departure: the "taken" mark of a
// server is keyed by a SHA-256 of the pins' JSON, where Coolify takes md5(serialize($pins)).
import { escapeshellarg } from "../deployments/php.js";
import { ImageRef } from "./image-ref.js";
import { isRecord, phpTrim } from "./php.js";
import type { ScanStore } from "./scan-image.js";

/** A queued deploy can wait; after this the start pulls the tag as usual and the scan after it checks the result. */
const TTL_SECONDS = 6 * 3600;

export interface StartPin {
  /** The image as the start names it (`mysql:8`). */
  ref: string;
  /** `<name>@<digest>` of the scanned build. */
  pull: string;
}

/** Keyed by the normalized image ref. */
export type StartPins = Record<string, StartPin>;

export type PinCache = Pick<ScanStore, "cacheGet" | "cachePut" | "cacheAdd" | "cacheForget">;

/** The owner of pins: an application, a standalone database or a service, by its morph class and id. */
export interface PinOwner {
  morphClass: string;
  id: number | string;
}

export const startPinKey = (owner: PinOwner): string => `image-scan:start-pin:${owner.morphClass}:${owner.id}`;

/** `mysql:8`, `docker.io/library/mysql:8` and `index.docker.io/mysql:8` are the same image. */
export function normalizePinRef(ref: string): string {
  const image = ImageRef.tryParse(phpTrim(ref));
  if (image === null) return phpTrim(ref);
  return image.qualifiedName() + (image.digest !== null ? `@${image.digest}` : `:${image.tag ?? "latest"}`);
}

function pinsOf(value: unknown): StartPins {
  if (!isRecord(value)) return {};
  const pins: StartPins = {};
  for (const [key, pin] of Object.entries(value)) {
    if (isRecord(pin) && typeof pin.ref === "string" && typeof pin.pull === "string") pins[key] = { ref: pin.ref, pull: pin.pull };
  }
  return pins;
}

/** ImageStartPin::put(): a pin needs an image tag and a digest. */
export async function putStartPin(cache: PinCache, owner: PinOwner, ref: string, digest: string): Promise<void> {
  const image = ImageRef.parse(ref);
  if (image.digest !== null || !ImageRef.isValidDigest(digest)) throw new Error("A pin needs an image tag and a digest.");
  const pins = pinsOf(await cache.cacheGet(startPinKey(owner)));
  pins[normalizePinRef(ref)] = { ref, pull: `${image.qualifiedName()}@${digest}` };
  await cache.cachePut(startPinKey(owner), pins, TTL_SECONDS);
}

/**
 * ImageStartPin::take(): the pins the start uses up. With a server, each server gets the same pins once until they expire:
 * an app that deploys to more servers runs one deploy per server, and each pulls the scanned build.
 */
export async function takeStartPins(cache: PinCache, owner: PinOwner, server: number | string | null = null): Promise<StartPins> {
  const key = startPinKey(owner);
  const pins = pinsOf(await cache.cacheGet(key));
  if (server === null) {
    await cache.cacheForget(key);
    return pins;
  }
  if (Object.keys(pins).length === 0) return {};
  // A new pin of the owner changes the set, so every server takes it again.
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(pins))));
  const hash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return (await cache.cacheAdd(`${key}:taken:${server}:${hash}`, true, TTL_SECONDS)) ? pins : {};
}

export async function forgetStartPins(cache: PinCache, owner: PinOwner): Promise<void> {
  await cache.cacheForget(startPinKey(owner));
}

/** ImageStartPin::for(): only the pins of the given images (as a start names them). */
export function startPinsFor(pins: StartPins, images: Iterable<string>): StartPins {
  const names = new Set<string>();
  for (const image of images) names.add(normalizePinRef(String(image)));
  return Object.fromEntries(Object.entries(pins).filter(([key]) => names.has(key)));
}

/**
 * ImageStartPin::commands(): pulls the exact build and gives it the configured tag. When the build cannot be pulled (a
 * registry error, or the publisher removed it), the start pulls the tag as usual and the scan after it checks the result.
 * `prefix` is the server's Docker config prefix.
 */
export function startPinCommands(pins: StartPins, prefix = ""): string[] {
  const commands: string[] = [];
  for (const pin of Object.values(pins)) {
    commands.push(`echo ${escapeshellarg(`Pulling the scanned build of ${pin.ref}.`)}`);
    commands.push(`${prefix}docker pull ${escapeshellarg(pin.pull)} && ${prefix}docker tag ${escapeshellarg(pin.pull)} ${escapeshellarg(pin.ref)} || ${prefix}docker pull ${escapeshellarg(pin.ref)}`);
  }
  return commands;
}
