// Derived from coollabsio/coolify@91b7e3e:app/Models/S3Storage.php (usesCurlTransfer, prepareCurlUpload,
// prepareCurlDownload, prepareCurlTransfer, curlConfigValue, CURL_TRANSFER_URL_TTL_HOURS, CURL_TRANSFER_CONFIG_PATH) and
// what its disk does through Laravel's AwsS3V3Adapter (temporaryUploadUrl, temporaryUrl) and the AWS SDK for PHP
// (createPresignedRequest: S3SignatureV4::presign) (Apache-2.0), modified.
//
// DP-167: an S3 endpoint with a path (Supabase Storage's https://<project>.supabase.co/storage/v1/s3) is one the MinIO
// client cannot use, so Coolify moves a backup file to or from it with curl and a presigned URL: the URL is signed
// here (query-string Signature Version 4, UNSIGNED-PAYLOAD, valid 24 hours), written with curl's other options into a
// config file in the helper container through the stdin of one command, and `curl --config` runs the transfer. The
// URL never stands in the arguments of a process, and the storage's keys never reach the server.
//
// Departure: Coolify's `resolve = "<host>:<port>:<ip>,…"` line pins the endpoint to the addresses its validation
// resolved; a Worker cannot resolve them, so the line is left out (as the MinIO client's --resolve is).
import type { S3Connection } from "./connection.js";
import { deleteObjectRequest } from "./objects.js";
import { amzDate, sign, uriEncode } from "./sigv4.js";
import { escapeshellarg } from "../deployments/php.js";

/** CURL_TRANSFER_URL_TTL_HOURS, in seconds (X-Amz-Expires). */
export const CURL_TRANSFER_URL_TTL_SECONDS = 24 * 60 * 60;
/** CURL_TRANSFER_CONFIG_PATH */
export const CURL_TRANSFER_CONFIG_PATH = "/tmp/s3-transfer.curl";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

/** usesCurlTransfer(): an S3 storage whose endpoint has a path. */
export function usesCurlTransfer(type: string | null | undefined, endpoint: string | null): boolean {
  if ((type ?? "s3") !== "s3") return false;
  let path: string;
  try {
    path = new URL((endpoint ?? "").trim()).pathname;
  } catch {
    return false;
  }
  return path.replace(/^\/+|\/+$/g, "") !== "";
}

/**
 * temporaryUploadUrl() (PUT, PutObject) and temporaryUrl() (GET, GetObject) of the S3 disk: the object's URL with the
 * query of a presigned request, in the SDK's order, signed for the storage's region at `now`.
 */
export async function presignedObjectUrl(c: S3Connection, method: "PUT" | "GET", key: string, now: Date, expiresSeconds = CURL_TRANSFER_URL_TTL_SECONDS, requestQuery: Array<[string, string]> = []): Promise<string> {
  const req = deleteObjectRequest(c, key);
  const date = amzDate(now);
  const region = c.region ?? "";
  const credential = `${c.key}/${date.slice(0, 8)}/${region}/s3/aws4_request`;
  const query: Array<[string, string]> = [
    // The operation's own query (GetObject's ResponseContentDisposition) stands before the signature's.
    ...requestQuery,
    ["X-Amz-Content-Sha256", UNSIGNED_PAYLOAD],
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", credential],
    ["X-Amz-Date", date],
    ["X-Amz-SignedHeaders", "host"],
    ["X-Amz-Expires", String(expiresSeconds)],
  ];
  const signature = await sign({ method, path: req.path, query, headers: [["host", req.host]], payloadHash: UNSIGNED_PAYLOAD }, { accessKeyId: c.key, secretAccessKey: c.secret }, region, "s3", date);
  const search = [...query, ["X-Amz-Signature", signature.signature] as [string, string]].map(([k, v]) => `${k}=${uriEncode(v)}`).join("&");
  return `${req.url}?${search}`;
}

/** FileDownloadStorageService::LINK_TTL_MINUTES, in seconds. */
export const DOWNLOAD_LINK_TTL_SECONDS = 15 * 60;

/** PHP's rawurlencode(): every byte but the unreserved ones, as %XX. */
const rawurlencode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

/** FileDownloadStorageService::contentDisposition(): an ASCII fallback (each other byte as "_") and the UTF-8 name. */
export function contentDisposition(name: string): string {
  const bytes = Array.from(new TextEncoder().encode(name), (byte) => String.fromCharCode(byte)).join("");
  const fallback = bytes.replace(/[^A-Za-z0-9._-]/g, "_") || "download";
  return `attachment; filename="${fallback}"; filename*=UTF-8''${rawurlencode(name)}`;
}

/**
 * DP-195: HasS3Replicas::s3Download()'s link — temporaryUrl($filename, now + LINK_TTL_MINUTES, ['ResponseContentDisposition'
 * => contentDisposition(basename($filename))]) of the storage's disk: a presigned GetObject valid 15 minutes.
 */
export function presignedDownloadUrl(c: S3Connection, filename: string, now: Date): Promise<string> {
  const base = filename.replace(/\/+$/, "").split("/").pop() ?? filename;
  return presignedObjectUrl(c, "GET", filename, now, DOWNLOAD_LINK_TTL_SECONDS, [["response-content-disposition", contentDisposition(base)]]);
}

/** curlConfigValue() */
export const curlConfigValue = (value: string): string => `"${value.replace(/[\\"]/g, (ch) => `\\${ch}`)}"`;

/** prepareCurlTransfer()'s config: the URL, curl's options, `insecure` when the TLS check is off. */
export function curlTransferConfig(url: string, options: string[], skipTlsVerification: boolean): string {
  return [`url = ${curlConfigValue(url)}`, "silent", "show-error", ...options, ...(skipTlsVerification ? ["insecure"] : [])].join("\n") + "\n";
}

/** prepareCurlUpload()'s options: the file, and an S3 error's XML body on stderr. */
export const curlUploadOptions = (localPath: string): string[] => [`upload-file = ${curlConfigValue(localPath)}`, "fail-with-body", 'output = "/dev/stderr"'];

/** prepareCurlDownload()'s options. */
export const curlDownloadOptions = (localPath: string): string[] => [`output = ${curlConfigValue(localPath)}`, "fail"];

/** The remote command that writes the config (its stdin) into the container. */
export const curlConfigWriteCommand = (container: string, nonRoot = false): string =>
  `${nonRoot ? "sudo " : ""}docker exec -i ${escapeshellarg(container)} sh -c ${escapeshellarg(`umask 077 && cat > ${CURL_TRANSFER_CONFIG_PATH}`)}`;

/** The command that runs the transfer. */
export const curlTransferCommand = (container: string): string => `docker exec ${escapeshellarg(container)} curl --config ${CURL_TRANSFER_CONFIG_PATH}`;

/** What prepareCurlUpload() / prepareCurlDownload() run and answer: the config's write (with its stdin) and the transfer. */
export interface CurlTransfer {
  write: { command: string; stdin: string };
  command: string;
}

export interface CurlStorage extends S3Connection {
  skipTlsVerification: boolean;
}

/** prepareCurlUpload(): $localPath in $container to $key. */
export async function prepareCurlUpload(s: CurlStorage, container: string, localPath: string, key: string, now: Date, nonRoot = false): Promise<CurlTransfer> {
  const url = await presignedObjectUrl(s, "PUT", key, now);
  return { write: { command: curlConfigWriteCommand(container, nonRoot), stdin: curlTransferConfig(url, curlUploadOptions(localPath), s.skipTlsVerification) }, command: curlTransferCommand(container) };
}

/** prepareCurlDownload(): $key to $localPath in $container. */
export async function prepareCurlDownload(s: CurlStorage, container: string, key: string, localPath: string, now: Date, nonRoot = false): Promise<CurlTransfer> {
  const url = await presignedObjectUrl(s, "GET", key, now);
  return { write: { command: curlConfigWriteCommand(container, nonRoot), stdin: curlTransferConfig(url, curlDownloadOptions(localPath), s.skipTlsVerification) }, command: curlTransferCommand(container) };
}
