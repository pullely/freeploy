// Derived from coollabsio/coolify@91b7e3e:app/Services/FileDownloadStorageService.php, app/Jobs/PrepareFileDownloadJob.php,
// app/Traits/PreparesBackupDownloads.php (prepareBackupDownload) and app/Livewire/Settings/Advanced.php
// (saveFileDownloadStorageSetting) (Apache-2.0), modified.
//
// DP-326: backup downloads through a "file download" S3 storage. Coolify has one for the instance
// (instance_settings.file_download_s3_storage_id); Freeploy has no instance settings for tenants, so each org picks one
// of its own S3 storages (deploy.team_file_download_storages). With one set, a backup whose file is on its server is
// PUT from the server straight to that storage with a presigned URL (curl on the server), and the browser gets a
// presigned GET link valid 15 minutes, so the file never passes through Freeploy. Without one — or when the local file
// is gone, or larger than one S3 PUT — the download streams through the SSH executor as before (DP-195, DP-220).
//
// Choosing the storage checks, as Coolify does, that anonymous users cannot list the bucket (download links are only
// safe while the object keys stay secret) and adds the lifecycle rule that deletes download objects after one day.
// Departures: Coolify queues PrepareFileDownloadJob and the page polls for the link; here the request waits for the
// upload and answers the link. Coolify also queues DeleteFileDownloadJob six hours later; a Worker has no delayed
// queue here, so the bucket's lifecycle rule (one day, S3's minimum) is what deletes the objects.
import { teamFileDownloadStorage } from "@saas/db/deploy";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { escapeshellarg } from "../deployments/php.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { md5 } from "../helpers/docker.js";
import { newPublicId } from "../helpers/names.js";
import { validateShellSafePath } from "../services/compose-helpers.js";
import { s3Fetch, serviceError, type S3Connection, type S3Http } from "./connection.js";
import { contentDisposition, presignedObjectUrl } from "./curl-transfer.js";
import { deleteObjectRequest } from "./objects.js";
import { amzDate, EMPTY_PAYLOAD_SHA256, sha256Hex, sign, uriEncode } from "./sigv4.js";

/** FileDownloadStorageService's constants. */
export const FILE_DOWNLOAD_PREFIX = "coolify-file-downloads/";
export const FILE_DOWNLOAD_LIFECYCLE_RULE_ID = "coolify-file-downloads";
/** LINK_TTL_MINUTES, in seconds. */
export const FILE_DOWNLOAD_LINK_TTL_SECONDS = 15 * 60;
/** A single S3 PUT accepts at most 5 GiB. */
export const FILE_DOWNLOAD_MAX_SIZE = 5 * 1024 * 1024 * 1024;
/** uploadUrl()'s link: now + 1 hour. */
const UPLOAD_URL_TTL_SECONDS = 60 * 60;
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

export const FILE_DOWNLOAD_MESSAGES = {
  /** saveFileDownloadStorageSetting() */
  notAvailable: "The selected file download storage is not available.",
  /** ensureBucketIsPrivate() */
  listable: (bucket: string) => `Bucket "${bucket}" allows anonymous listing. Make the bucket private before you use it for file downloads.`,
  unreachable: (name: string, error: string) => `Could not connect to "${name}". Check the endpoint. Your servers and browsers must reach it too. Error: ${error}`,
  /** ensureLifecycleRule() */
  lifecycle: (bucket: string, error: string) =>
    `Could not add the auto-delete lifecycle rule to bucket "${bucket}". The S3 provider must support lifecycle rules, and the key must be allowed to change them. Error: ${error}`,
  /** PrepareFileDownloadJob's failure */
  failed: "Download failed. The file could not be uploaded to the download storage. Try again, or ask your administrator to check the storage settings.",
} as const;

/** newObjectKey(): the prefix and 48 random letters and digits (Str::random(48)). */
export const newFileDownloadKey = (): string => FILE_DOWNLOAD_PREFIX + newPublicId(48);

/** The bucket's own URL (no key), its host and the path it signs. */
function bucketRequest(c: S3Connection): { url: string; host: string; path: string } {
  return deleteObjectRequest(c, "");
}

/** A signed request to the bucket: `query` in the URL's order, the headers signed with host, the payload hash and the date. */
async function signedBucketRequest(c: S3Connection, method: string, query: Array<[string, string]>, body: string, extra: Array<[string, string]>, now: Date) {
  const req = bucketRequest(c);
  const date = amzDate(now);
  const payloadHash = body === "" ? EMPTY_PAYLOAD_SHA256 : await sha256Hex(body);
  const headers: Array<[string, string]> = [...extra, ["host", req.host], ["x-amz-content-sha256", payloadHash], ["x-amz-date", date]];
  const signature = await sign({ method, path: req.path, query, headers, payloadHash }, { accessKeyId: c.key, secretAccessKey: c.secret }, c.region ?? "", "s3", date);
  const search = query.map(([k, v]) => (v === "" ? uriEncode(k) : `${uriEncode(k)}=${uriEncode(v)}`)).join("&");
  return {
    url: `${req.url}${search ? `?${search}` : ""}`,
    headers: Object.fromEntries([...extra, ["x-amz-content-sha256", payloadHash], ["x-amz-date", date], ["authorization", signature.authorization]]) as Record<string, string>,
  };
}

/** ensureBucketIsPrivate(): an anonymous ListObjectsV2 of the prefix must be refused. */
export async function ensureBucketIsPrivate(c: S3Connection & { name: string }, http: S3Http = s3Fetch): Promise<void> {
  const req = bucketRequest(c);
  let status: number;
  try {
    status = (await http(`${req.url}?list-type=2&max-keys=1&prefix=${uriEncode(FILE_DOWNLOAD_PREFIX)}`, { method: "GET", headers: {}, timeoutMs: 15_000 })).status;
  } catch (e) {
    throw new Error(FILE_DOWNLOAD_MESSAGES.unreachable(c.name, e instanceof Error ? e.message : String(e)));
  }
  if (status >= 200 && status < 300) throw new Error(FILE_DOWNLOAD_MESSAGES.listable(c.bucket ?? ""));
}

const RULE = `<Rule><ID>${FILE_DOWNLOAD_LIFECYCLE_RULE_ID}</ID><Filter><Prefix>${FILE_DOWNLOAD_PREFIX}</Prefix></Filter><Status>Enabled</Status><Expiration><Days>1</Days></Expiration></Rule>`;

/** The bucket's lifecycle configuration with the download rule added or replaced; the other rules kept as they are. */
export function lifecycleWithDownloadRule(existing: string | null): string {
  const rules = (existing ?? "").match(/<Rule>[\s\S]*?<\/Rule>/g) ?? [];
  const kept = rules.filter((r) => !new RegExp(`<ID>\\s*${FILE_DOWNLOAD_LIFECYCLE_RULE_ID}\\s*</ID>`).test(r));
  return `<LifecycleConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${[...kept, RULE].join("")}</LifecycleConfiguration>`;
}

const hexToBase64 = (hex: string): string => btoa(String.fromCharCode(...hex.match(/../g)!.map((b) => parseInt(b, 16))));

/** ensureLifecycleRule(): GetBucketLifecycleConfiguration, then PutBucketLifecycleConfiguration with the rule. */
export async function ensureLifecycleRule(c: S3Connection, http: S3Http = s3Fetch, now: () => Date = () => new Date()): Promise<void> {
  try {
    const get = await signedBucketRequest(c, "GET", [["lifecycle", ""]], "", [], now());
    const current = await http(get.url, { method: "GET", headers: get.headers, timeoutMs: 15_000 });
    let existing: string | null = null;
    if (current.status >= 200 && current.status < 300) existing = current.body;
    else if (!(current.status === 404 && current.body.includes("NoSuchLifecycleConfiguration"))) throw new Error(serviceError(current.status, current.headers, current.body));
    const body = lifecycleWithDownloadRule(existing);
    const put = await signedBucketRequest(c, "PUT", [["lifecycle", ""]], body, [["content-md5", hexToBase64(md5(body))], ["content-type", "application/xml"]], now());
    const answer = await http(put.url, { method: "PUT", headers: put.headers, body, timeoutMs: 15_000 });
    if (answer.status < 200 || answer.status >= 300) throw new Error(serviceError(answer.status, answer.headers, answer.body));
  } catch (e) {
    throw new Error(FILE_DOWNLOAD_MESSAGES.lifecycle(c.bucket ?? "", e instanceof Error ? e.message : String(e)));
  }
}

/** uploadUrl(): a presigned PutObject valid one hour, its Content-Disposition signed; the headers curl must send. */
export async function fileDownloadUploadUrl(c: S3Connection, key: string, downloadName: string, now: Date): Promise<{ url: string; headers: Record<string, string> }> {
  const req = deleteObjectRequest(c, key);
  const date = amzDate(now);
  const region = c.region ?? "";
  const disposition = contentDisposition(downloadName);
  const query: Array<[string, string]> = [
    ["X-Amz-Content-Sha256", UNSIGNED_PAYLOAD],
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${c.key}/${date.slice(0, 8)}/${region}/s3/aws4_request`],
    ["X-Amz-Date", date],
    ["X-Amz-SignedHeaders", "content-disposition;host"],
    ["X-Amz-Expires", String(UPLOAD_URL_TTL_SECONDS)],
  ];
  const signature = await sign(
    { method: "PUT", path: req.path, query, headers: [["content-disposition", disposition], ["host", req.host]], payloadHash: UNSIGNED_PAYLOAD },
    { accessKeyId: c.key, secretAccessKey: c.secret },
    region,
    "s3",
    date,
  );
  const search = [...query, ["X-Amz-Signature", signature.signature] as [string, string]].map(([k, v]) => `${k}=${uriEncode(v)}`).join("&");
  return { url: `${req.url}?${search}`, headers: { "Content-Disposition": disposition } };
}

/** downloadUrl(): a presigned GetObject valid LINK_TTL_MINUTES. */
export const fileDownloadUrl = (c: S3Connection, key: string, now: Date): Promise<string> => presignedObjectUrl(c, "GET", key, now, FILE_DOWNLOAD_LINK_TTL_SECONDS);

/** buildHostFileSizeCommand(): the size of a file on the server host, nothing when it is not a file. */
export function hostFileSizeCommand(path: string): string {
  validateShellSafePath(path, "download path");
  const escaped = escapeshellarg(path);
  return `sh -c ${escapeshellarg(`if [ -f ${escaped} ]; then stat -L -c %s ${escaped}; fi`)}`;
}

/** buildHostFileUploadCommand(): curl PUTs the host file to the presigned URL with its signed headers. */
export function hostFileUploadCommand(path: string, url: string, headers: Record<string, string>): string {
  validateShellSafePath(path, "download path");
  const headerArgs = Object.entries(headers)
    .map(([name, value]) => `-H ${escapeshellarg(`${name}: ${value}`)}`)
    .join(" ");
  return `sh -c ${escapeshellarg(`curl -fsS --retry 2 ${headerArgs} -T ${escapeshellarg(path)} ${escapeshellarg(url)}`)}`;
}

/** DP-326: configuredStorage() of the org, decrypted to sign its links; null when its downloads stream. */
export async function orgFileDownloadStorage(tx: SqlExecutor, orgId: string, secret: string | undefined): Promise<(S3Connection & { name: string }) | null> {
  const s = await teamFileDownloadStorage(tx);
  if (!s) return null;
  return {
    name: s.name,
    endpoint: s.endpoint,
    bucket: s.bucket,
    region: s.region,
    key: await columnCipher(tx, orgId, secret, "s3_storages.key").decrypt(s.key),
    secret: await columnCipher(tx, orgId, secret, "s3_storages.secret").decrypt(s.secret),
    usePathStyleEndpoint: s.use_path_style_endpoint,
  };
}

/** instant_remote_process() on the server that holds the backup. */
export type DownloadRemote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;

/**
 * prepareBackupDownload() with PrepareFileDownloadJob's work: null when the org has no download storage, or the file is
 * not on the server, or it is larger than one S3 PUT (the caller streams it then); else the presigned link after the
 * server uploaded the file. An upload that fails throws FILE_DOWNLOAD_MESSAGES.failed (the details stay out of it: they
 * can hold the endpoint or a presigned URL).
 */
export async function prepareBackupDownloadLink(storage: S3Connection | null, remote: DownloadRemote, path: string, now: () => Date = () => new Date()): Promise<string | null> {
  if (!storage) return null;
  const size = ((await remote([hostFileSizeCommand(path)], true)).output ?? "").trim();
  if (!/^\d+$/.test(size) || Number(size) > FILE_DOWNLOAD_MAX_SIZE) return null;
  try {
    const key = newFileDownloadKey();
    const upload = await fileDownloadUploadUrl(storage, key, path.replace(/\/+$/, "").split("/").pop() ?? path, now());
    await remote([hostFileUploadCommand(path, upload.url, upload.headers)], true, 3600);
    return await fileDownloadUrl(storage, key, now());
  } catch {
    throw new Error(FILE_DOWNLOAD_MESSAGES.failed);
  }
}
