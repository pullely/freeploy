// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/DockerImages.php (load, delete, containersByImage,
// diskUsage, summarize, sizeToBytes) (Apache-2.0), modified.
//
// DP-302: the Docker images of a server over the SSH executor, as Server → Images lists and deletes them.
// Where it differs from Coolify:
// - Coolify reads the image list with throwError false, so a failed read shows as an empty list. Here the list's
//   read throws, so the page shows the error instead of "No images found". The container usage and the disk usage
//   may fail as in Coolify (no containers, no usage).
// - Coolify checks a deletion against the list it read (a #[Locked] property). The API keeps no state between
//   requests, so delete() reads the list again and checks against that.
import { escapeshellarg } from "../deployments/php.js";
import { remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { dockerJsonLines } from "./container-logs.js";

/** instant_remote_process($commands, $server, $throwError, timeout: $timeout): the trimmed output, or null. */
export type ImagesRemote = (commands: string[], throwError: boolean, timeout?: number) => Promise<string | null>;

export interface DockerImage {
  id: string;
  short_id: string;
  repository: string;
  tag: string;
  dangling: boolean;
  reference: string;
  size: string | null;
  size_bytes: number;
  created: string | null;
  created_at: number;
  containers: string[];
}

export interface DockerImagesUsage {
  size: string | null;
  reclaimable: string | null;
}

export const DOCKER_IMAGES_MESSAGES = {
  unknown: "Unknown image, refresh the page and try again.",
  inUse: (containers: string[]) => `This image is used by ${containers.join(", ")}. Remove those containers first.`,
  deleted: (reference: string) => `Deleted ${reference}.`,
} as const;

export class DockerImagesError extends Error {}

export const IMAGE_LS_COMMAND = remoteCommandWithTimeout("docker image ls --no-trunc --format '{{json .}}'", 30);
export const SYSTEM_DF_COMMAND = remoteCommandWithTimeout("docker system df --format '{{json .}}'", 30);
export const CONTAINERS_BY_IMAGE_COMMAND =
  remoteCommandWithTimeout("docker ps -a --no-trunc --format '{{.ID}}'", 30) + " | xargs -r " + remoteCommandWithTimeout("docker container inspect --format '{{.Image}}#{{.Name}}'", 30) + " 2>/dev/null || true";

const text = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const objects = (output: string | null): Array<Record<string, unknown>> => dockerJsonLines(output).filter((v): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v));

/** sizeToBytes(): Docker prints sizes with decimal units ("512kB", "52.5MB", "1.2GB"). */
export function sizeToBytes(size: string): number {
  const m = /^([\d.]+)\s*([kKMGTP]?)B$/.exec(size.trim());
  if (!m) return 0;
  const unit = m[2] ?? "";
  const exponent = unit === "" ? 0 : "KMGTP".indexOf(unit.toUpperCase()) + 1;
  const n = Number.parseFloat(m[1] ?? "");
  return Number.isFinite(n) ? Math.round(n * 1000 ** exponent) : 0;
}

/** strtotime() of Docker's "2024-05-01 10:00:00 +0000 UTC" without the zone name: seconds, or 0. */
function createdAt(v: unknown): number {
  const s = text(v).replace(/ [A-Z]+$/, "");
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/.exec(s);
  const ms = m ? Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`) : Date.parse(s);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** summarize() */
export function summarize(image: Record<string, unknown>, containersByImage: Map<string, string[]>): DockerImage {
  const repository = text(image.Repository);
  const tag = text(image.Tag);
  const id = text(image.ID);
  const dangling = repository === "<none>" || tag === "<none>";
  const afterSha = id.includes("sha256:") ? id.slice(id.indexOf("sha256:") + 7) : id;
  return {
    id,
    short_id: afterSha.slice(0, 12),
    repository,
    tag,
    dangling,
    // An image ID with several tags cannot be removed by ID: Docker refuses with "image is referenced in multiple repositories".
    reference: dangling ? id : `${repository}:${tag}`,
    size: image.Size === undefined || image.Size === null ? null : text(image.Size),
    size_bytes: sizeToBytes(text(image.Size)),
    created: image.CreatedSince === undefined || image.CreatedSince === null ? null : text(image.CreatedSince),
    created_at: createdAt(image.CreatedAt),
    containers: containersByImage.get(id) ?? [],
  };
}

/** containersByImage(): every image ID and the containers using it, by `docker container inspect`. */
async function containersByImage(remote: ImagesRemote): Promise<Map<string, string[]>> {
  const output = await remote([CONTAINERS_BY_IMAGE_COMMAND], false, 45);
  const map = new Map<string, string[]>();
  for (const line of (output ?? "").split("\n")) {
    const trimmed = line.trim();
    const at = trimmed.indexOf("#");
    if (at <= 0) continue;
    const id = trimmed.slice(0, at);
    const name = trimmed.slice(at + 1).replace(/^\/+/, "");
    map.set(id, [...(map.get(id) ?? []), name]);
  }
  for (const [id, names] of map) map.set(id, names.sort());
  return map;
}

/** diskUsage(): Docker's own total and reclaimable size of the images. */
async function diskUsage(remote: ImagesRemote): Promise<DockerImagesUsage | null> {
  const row = objects(await remote([SYSTEM_DF_COMMAND], false, 45)).find((r) => r.Type === "Images");
  if (!row) return null;
  return { size: row.Size === undefined ? null : text(row.Size), reclaimable: row.Reclaimable === undefined ? null : text(row.Reclaimable) };
}

/** load() on a functional server: the images, newest first as `docker image ls` lists them, and the disk usage. */
export async function loadDockerImages(remote: ImagesRemote): Promise<{ images: DockerImage[]; usage: DockerImagesUsage | null }> {
  const byImage = await containersByImage(remote);
  const images = objects(await remote([IMAGE_LS_COMMAND], true, 45)).map((image) => summarize(image, byImage));
  return { images, usage: await diskUsage(remote) };
}

/** delete($reference): an image no container uses, by its reference. */
export async function deleteDockerImage(remote: ImagesRemote, reference: string): Promise<string> {
  const { images } = await loadDockerImages(remote);
  const image = images.find((i) => i.reference === reference);
  if (!image) throw new DockerImagesError(DOCKER_IMAGES_MESSAGES.unknown);
  if (image.containers.length > 0) throw new DockerImagesError(DOCKER_IMAGES_MESSAGES.inUse(image.containers));
  await remote([`docker image rm ${escapeshellarg(reference)}`], true);
  return DOCKER_IMAGES_MESSAGES.deleted(reference);
}
