// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/databases.php (deleteBackupsS3) and app/Models/S3Storage.php
// (s3Filesystem: the disk's bucket, endpoint and URL style) (Apache-2.0), modified.
//
// DP-145: deleting backup files from an S3 storage, as deleteBackupsS3() does through Flysystem's S3 adapter — one
// DeleteObject for each file, the key the file's path without its leading slash (the adapter's empty prefix), signed
// with AWS Signature Version 4 (sigv4.ts). A file that is gone already counts as deleted (S3 answers 204 either way).
// Any failure is Coolify's one message.
import { s3Fetch, type S3Connection, type S3Http } from "./connection.js";
import { amzDate, EMPTY_PAYLOAD_SHA256, sign, uriEncode } from "./sigv4.js";

/** deleteBackupsS3()'s RuntimeException. */
export const S3_DELETE_FAILED = "One or more S3 backup files could not be deleted.";

/** The S3 endpoint rules' isVirtualHostableS3Bucket(bucket, false), as connection.ts reads it. */
const virtualHostable = (bucket: string): boolean => /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) && !/^\d+\.\d+\.\d+\.\d+$/.test(bucket);

/** The DeleteObject request of one key: its URL, the host and the path it signs. */
export function deleteObjectRequest(c: S3Connection, key: string): { url: string; host: string; path: string } {
  const parsed = new URL((c.endpoint ?? "").trim());
  const bucket = c.bucket ?? "";
  const base = parsed.pathname.replace(/\/+$/, "");
  const objectKey = key.replace(/^[\\/]+/, "");
  const virtual = !c.usePathStyleEndpoint && virtualHostable(bucket);
  const hostname = virtual ? `${bucket}.${parsed.hostname}` : parsed.hostname;
  const host = parsed.port ? `${hostname}:${parsed.port}` : hostname;
  const path = virtual ? `${base}/${objectKey}` : `${base}/${bucket}/${objectKey}`;
  return { url: `${parsed.protocol}//${host}${uriEncode(path, true)}`, host, path };
}

/**
 * DP-148: $disk->exists($key) and $disk->size($key) of StartDatabaseImport — one HeadObject, signed as DeleteObject is.
 * The object's size, null when it does not exist; a failed request throws.
 */
export async function s3ObjectSize(c: S3Connection, key: string, http: S3Http = s3Fetch, now: () => Date = () => new Date()): Promise<number | null> {
  const req = deleteObjectRequest(c, key);
  const date = amzDate(now());
  const headers: Array<[string, string]> = [["host", req.host], ["x-amz-content-sha256", EMPTY_PAYLOAD_SHA256], ["x-amz-date", date]];
  const signature = await sign({ method: "HEAD", path: req.path, query: [], headers, payloadHash: EMPTY_PAYLOAD_SHA256 }, { accessKeyId: c.key, secretAccessKey: c.secret }, c.region ?? "", "s3", date);
  const answer = await http(req.url, { method: "HEAD", headers: { "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": date, authorization: signature.authorization }, timeoutMs: 15_000 });
  if (answer.status === 404) return null;
  if (answer.status < 200 || answer.status >= 300) throw new Error(`The S3 endpoint answered ${answer.status}.`);
  const size = Number.parseInt(answer.headers.get("content-length") ?? "", 10);
  return Number.isFinite(size) ? size : 0;
}

/** deleteBackupsS3(): every file deleted, or S3_DELETE_FAILED. */
export async function deleteS3Objects(c: S3Connection, filenames: string[], http: S3Http = s3Fetch, now: () => Date = () => new Date()): Promise<void> {
  for (const filename of filenames) {
    let ok = false;
    try {
      const req = deleteObjectRequest(c, filename);
      const date = amzDate(now());
      const headers: Array<[string, string]> = [["host", req.host], ["x-amz-content-sha256", EMPTY_PAYLOAD_SHA256], ["x-amz-date", date]];
      const signature = await sign({ method: "DELETE", path: req.path, query: [], headers, payloadHash: EMPTY_PAYLOAD_SHA256 }, { accessKeyId: c.key, secretAccessKey: c.secret }, c.region ?? "", "s3", date);
      const answer = await http(req.url, { method: "DELETE", headers: { "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256, "x-amz-date": date, authorization: signature.authorization }, timeoutMs: 15_000 });
      ok = (answer.status >= 200 && answer.status < 300) || answer.status === 404;
    } catch {
      ok = false;
    }
    if (!ok) throw new Error(S3_DELETE_FAILED);
  }
}
