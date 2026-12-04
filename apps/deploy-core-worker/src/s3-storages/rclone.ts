// Derived from coollabsio/coolify@91b7e3e:app/Services/RcloneTransfer.php, app/Models/S3Storage.php (RCLONE_REMOTE,
// SFTP_HOST_KEY_MISSING_MESSAGE, RCLONE_OBSCURE_KEY, basePath, endpointPort, serverEndpoint, splitServerEndpoint,
// rcloneRemotePath, rcloneConfig, rcloneObscure, testConnection, assertWritable, toUserFriendlyConnectionException),
// app/Enums/BackupStorageType.php and config/constants.php (rclone_image) (Apache-2.0), modified.
//
// DP-313: SFTP, FTPS and WebDAV storages. Coolify copies backup files to them with rclone in a container on the server
// (RcloneTransfer), and so does Freeploy. Coolify's connection test runs on the Coolify host with phpseclib, an FTP
// client and Guzzle; a Worker has no SFTP or FTPS client, so the test runs on one of the org's servers too, with the same
// rclone container: it lists the backup directory, then writes and deletes a small file, as assertWritable() does.
// The storage's config (with its password, obscured as `rclone obscure` does) reaches the container through the stdin
// of one command, never in the arguments of a process; the container is removed afterwards.
//
// The SFTP host key: Coolify saves the key phpseclib saw on the first successful test and pins it from then on. Here the
// first test reads it with `ssh-keyscan` on the server (OpenSSH's client, which the server's sshd depends on), then
// rclone's `host_keys` pins it for that test and every later transfer.
import { escapeshellarg } from "../deployments/php.js";
import { withStdin } from "../deployments/session-executor.js";
import { parseUrl } from "./safe-url.js";

export type RcloneStorageType = "sftp" | "ftps" | "webdav";

/** config/constants.php coolify.rclone_image */
export const RCLONE_IMAGE = "docker.io/rclone/rclone:1.75.2@sha256:2687085f718d3c628f7fdfb77c52a1d344332aed543110bb88088f2c70d43eb5";
/** RcloneTransfer::CONFIG_PATH */
export const RCLONE_CONFIG_PATH = "/tmp/rclone.conf";
/** RcloneTransfer::LABEL */
export const RCLONE_LABEL = "coolify.type=rclone";
/** RcloneTransfer::DEFAULT_LIFETIME_SECONDS, LIFETIME_MARGIN_SECONDS */
const DEFAULT_LIFETIME_SECONDS = 86400;
const LIFETIME_MARGIN_SECONDS = 300;
/** S3Storage::RCLONE_REMOTE */
export const RCLONE_REMOTE = "storage";
/** S3Storage::RCLONE_OBSCURE_KEY: rclone's own fixed key. */
const RCLONE_OBSCURE_KEY = "9c935b48730a554d6bfd7c63c886a92bd390198eb8128afbf4de162b8b95f638";

export const RCLONE_MESSAGES = {
  /** S3Storage::SFTP_HOST_KEY_MISSING_MESSAGE */
  sftpHostKeyMissing: "The SFTP host key of this storage is not saved yet. Validate the connection in the storage settings to save it.",
  noHostKey: "The SFTP server did not present a host key.",
  controlCharacters: (name: string) => `The storage ${name} must not contain control characters.`,
  /** toUserFriendlyConnectionException() */
  couldNotConnect: (label: string, error: string) => `Could not connect to the ${label} server: ${error}`,
  /** assertWritable() */
  cannotWrite: (directory: string, error: string) => `Freeploy cannot write to ${directory} on the storage: ${error}`,
  /** Freeploy's: the test runs on a server of the org. */
  noServer: "Testing an SFTP, FTPS or WebDAV storage runs on one of your servers. Add a server and validate its connection first.",
} as const;

const LABELS: Record<RcloneStorageType, string> = { sftp: "SFTP", ftps: "FTPS", webdav: "WebDAV" };

/** BackupStorageType::endpointSchemes() */
export function endpointSchemes(type: string): string[] {
  return type === "sftp" ? ["sftp"] : type === "ftps" ? ["ftps"] : ["https", "http"];
}

/** BackupStorageType::defaultPort() */
const defaultPort = (type: RcloneStorageType): number | null => (type === "sftp" ? 22 : type === "ftps" ? 21 : null);

/** PHP's rawurlencode(). */
const rawurlencode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s.replace(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return s;
  }
};

const hasControlCharacters = (value: string): boolean => /[\x00-\x1f\x7f]/.test(value);

/** S3Storage::serverEndpoint(): the endpoint URL of an SFTP or FTPS storage, from the form's host, port and directory. */
export function serverEndpoint(type: "sftp" | "ftps", host: string, port = "", path = ""): string {
  let h = host.trim();
  if (h.includes(":") && !h.startsWith("[")) h = `[${h}]`;
  const p = port.trim();
  const dir = path
    .trim()
    .split("/")
    .filter((segment) => segment !== "")
    .map(rawurlencode)
    .join("/");
  return `${endpointSchemes(type)[0]}://${h}${p !== "" ? `:${p}` : ""}${dir !== "" ? `/${dir}` : ""}`;
}

/** S3Storage::splitServerEndpoint() */
export function splitServerEndpoint(endpoint: string | null): { host: string; port: string; path: string } {
  const parts = parseUrl(endpoint ?? "") ?? {};
  return { host: (parts.host ?? "").replace(/^\[|\]$/g, ""), port: parts.port !== undefined ? String(parts.port) : "", path: decode(parts.path ?? "").replace(/^\/+|\/+$/g, "") };
}

/** What rclone needs of a storage: its decrypted username and password, and the SFTP host key. */
export interface RcloneStorage {
  type: RcloneStorageType;
  endpoint: string;
  /** The username. */
  key: string;
  /** The password. */
  secret: string;
  sftpHostKey: string | null;
  /**
   * DP-325: the private key (PEM) an SFTP storage logs in with, decrypted (S3Storage::sftpPrivateKey()); null or absent
   * logs in with the password.
   */
  privateKeyPem?: string | null;
}

/** S3Storage::basePath(): the endpoint's path, decoded, without its trailing slash; '' is the login directory. */
export function basePath(endpoint: string): string {
  const path = decode(parseUrl(endpoint)?.path ?? "").replace(/\/+$/, "");
  if (hasControlCharacters(path)) throw new Error("The storage path must not contain control characters.");
  return path;
}

/** S3Storage::endpointPort() */
export function endpointPort(s: Pick<RcloneStorage, "type" | "endpoint">): number {
  const port = parseUrl(s.endpoint)?.port;
  return port !== undefined && Number(port) > 0 ? Number(port) : (defaultPort(s.type) ?? 0);
}

const endpointHost = (endpoint: string): string => (parseUrl(endpoint)?.host ?? "").replace(/^\[|\]$/g, "");

/** S3Storage::rcloneRemotePath(): the file's full local path below the base path (SFTP, FTPS) or the base URL (WebDAV). */
export function rcloneRemotePath(s: Pick<RcloneStorage, "type" | "endpoint">, file: string): string {
  const f = file.replace(/^\/+/, "");
  const base = s.type === "webdav" ? "" : basePath(s.endpoint);
  return `${RCLONE_REMOTE}:${base === "" ? f : `${base}/${f}`}`;
}

const hex = (h: string): Uint8Array<ArrayBuffer> => new Uint8Array(h.match(/../g)!.map((b) => parseInt(b, 16)));

/** S3Storage::rcloneObscure(): AES-256-CTR with rclone's key and a random IV, in URL-safe base64 without padding. */
export async function rcloneObscure(value: string, iv: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(16))): Promise<string> {
  const key = await crypto.subtle.importKey("raw", hex(RCLONE_OBSCURE_KEY), { name: "AES-CTR" }, false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CTR", counter: iv, length: 128 }, key, new TextEncoder().encode(value)));
  const all = new Uint8Array(iv.length + cipher.length);
  all.set(iv);
  all.set(cipher, iv.length);
  let binary = "";
  for (const byte of all) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * S3Storage::rcloneConfig(): the [storage] remote; the password obscured, or (DP-325) an SFTP storage's private key as
 * key_pem. SFTP needs its host key: rclone 1.75's `host_keys` ("algo base64-key" entries, as ssh-keyscan prints them)
 * refuses any other key the server offers.
 */
export async function rcloneConfig(s: RcloneStorage, iv?: Uint8Array<ArrayBuffer>): Promise<string> {
  const host = endpointHost(s.endpoint);
  let options: Array<[string, string]>;
  if (s.type === "sftp") {
    if (!s.sftpHostKey || s.sftpHostKey.trim() === "") throw new Error(RCLONE_MESSAGES.sftpHostKeyMissing);
    // host_keys makes rclone refuse another host key, and offer only the algorithm of the saved key.
    options = [["type", "sftp"], ["host", host], ["port", String(endpointPort(s))], ["shell_type", "none"], ["host_keys", s.sftpHostKey]];
  } else if (s.type === "ftps") {
    options = [["type", "ftp"], ["host", host], ["port", String(endpointPort(s))], ["explicit_tls", "true"]];
  } else {
    options = [["type", "webdav"], ["url", s.endpoint], ["vendor", "other"]];
  }
  options.push(["user", s.key]);
  const privateKey = s.type === "sftp" && s.privateKeyPem ? s.privateKeyPem : null;
  if (privateKey !== null) {
    // DP-325: rclone reads key_pem from one line, with \n for each line break.
    options.push(["key_pem", privateKey.replace(/\r\n/g, "\n").trim().replace(/\n/g, "\\n")]);
  } else {
    options.push(["pass", await rcloneObscure(s.secret, iv)]);
  }
  const lines = [`[${RCLONE_REMOTE}]`];
  for (const [name, value] of options) {
    if (hasControlCharacters(value)) throw new Error(RCLONE_MESSAGES.controlCharacters(name));
    lines.push(`${name} = ${value}`);
  }
  return lines.join("\n") + "\n";
}

/** RcloneTransfer::removeCommand() */
export const rcloneRemoveCommand = (container: string): string => `docker rm -f ${escapeshellarg(container)} >/dev/null 2>&1 || true`;

/** RcloneTransfer::start()'s batch: a leftover container removed, the container started (it stops itself after its lifetime). */
export function rcloneStartCommands(container: string, opts: { files?: Record<string, string>; network?: string | null; timeout?: number | null } = {}): string[] {
  let options = Object.entries(opts.files ?? {})
    .map(([source, target]) => ` --mount ${escapeshellarg(`type=bind,source=${source},target=${target},readonly`)}`)
    .join("");
  if (opts.network) options += ` --network ${escapeshellarg(opts.network)}`;
  const lifetime = opts.timeout === undefined || opts.timeout === null ? DEFAULT_LIFETIME_SECONDS : opts.timeout + LIFETIME_MARGIN_SECONDS;
  return [rcloneRemoveCommand(container), `docker run -d --rm --name ${escapeshellarg(container)} --label ${RCLONE_LABEL}${options} --entrypoint sleep ${escapeshellarg(RCLONE_IMAGE)} ${lifetime} >/dev/null`];
}

/** RcloneTransfer::writeConfig(): the command whose stdin is the config. */
export const rcloneConfigWriteCommand = (container: string): string => `docker exec -i ${escapeshellarg(container)} sh -c ${escapeshellarg(`umask 077 && cat > ${RCLONE_CONFIG_PATH}`)}`;

/** RcloneTransfer::rcloneCommand() */
export const rcloneCommand = (container: string, ...args: string[]): string =>
  `docker exec ${escapeshellarg(container)} rclone --config ${RCLONE_CONFIG_PATH} --contimeout 15s${args.map((a) => ` ${escapeshellarg(a)}`).join("")}`;

/** RcloneTransfer::uploadCommand() */
export const rcloneUploadCommand = (s: Pick<RcloneStorage, "type" | "endpoint">, container: string, localPath: string, remoteFile: string): string =>
  rcloneCommand(container, "copyto", localPath, rcloneRemotePath(s, remoteFile));

/** RcloneTransfer::downloadCommand() */
export const rcloneDownloadCommand = (s: Pick<RcloneStorage, "type" | "endpoint">, container: string, remoteFile: string, localPath: string): string =>
  rcloneCommand(container, "copyto", rcloneRemotePath(s, remoteFile), localPath);

/** RcloneTransfer::upload()'s cleanup after a failure: the upload stopped, then this file's partial files deleted (no other file). */
export function rclonePartialCleanupCommands(s: Pick<RcloneStorage, "type" | "endpoint">, container: string, remoteFile: string): string[] {
  const remotePath = rcloneRemotePath(s, remoteFile);
  const separator = remotePath.lastIndexOf("/");
  const directory = separator === -1 ? `${RCLONE_REMOTE}:` : remotePath.slice(0, separator);
  const name = separator === -1 ? remotePath.slice(RCLONE_REMOTE.length + 1) : remotePath.slice(separator + 1);
  const pattern = `/${name.replace(/[\\*?[\]{}]/g, (ch) => `\\${ch}`)}.${"[0-9a-f]".repeat(8)}.partial`;
  return [`docker exec ${escapeshellarg(container)} pkill -x rclone >/dev/null 2>&1 || true`, rcloneCommand(container, "delete", directory, "--max-depth", "1", "--include", pattern)];
}

/** instant_remote_process() on the server that runs the container. */
export type RcloneRemote = (commands: string[], throwError: boolean, timeout?: number) => Promise<{ output: string | null }>;

/** RcloneTransfer::start(): the container, then its config through the stdin of one command. */
export async function startRclone(remote: RcloneRemote, s: RcloneStorage, container: string, opts: { files?: Record<string, string>; network?: string | null; timeout?: number | null } = {}): Promise<void> {
  const config = await rcloneConfig(s);
  await remote(rcloneStartCommands(container, opts), true, opts.timeout ?? undefined);
  await remote([withStdin(rcloneConfigWriteCommand(container), config)], true);
}

/** RcloneTransfer::upload(): a failed upload leaves no partial file of this file behind. */
export async function rcloneUpload(remote: RcloneRemote, s: RcloneStorage, container: string, localPath: string, remoteFile: string, timeout?: number): Promise<void> {
  try {
    await remote([rcloneUploadCommand(s, container, localPath, remoteFile)], true, timeout);
  } catch (e) {
    await remote(rclonePartialCleanupCommands(s, container, remoteFile), false).catch(() => undefined);
    throw e;
  }
}

/** The preferred algorithms of the key ssh-keyscan reads, first the one phpseclib would negotiate first. */
const HOST_KEY_ORDER = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"];

/** `ssh-keyscan` on the server: the SFTP server's host key ("<algorithm> <base64>"), the preferred one. */
export const sshKeyscanCommand = (host: string, port: number): string => `ssh-keyscan -T 15 -p ${port} ${escapeshellarg(host)} 2>/dev/null`;

export function pickHostKey(output: string | null): string | null {
  const keys = (output ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => line.split(/\s+/))
    .filter((parts) => parts.length >= 3 && /^[A-Za-z0-9+/=]+$/.test(parts[2]!))
    .map((parts) => ({ algorithm: parts[1]!, key: `${parts[1]} ${parts[2]}` }));
  const rank = (a: string) => (HOST_KEY_ORDER.indexOf(a) === -1 ? HOST_KEY_ORDER.length : HOST_KEY_ORDER.indexOf(a));
  return keys.sort((a, b) => rank(a.algorithm) - rank(b.algorithm))[0]?.key ?? null;
}

export interface RcloneTestResult {
  /** The SFTP host key the test pinned: the saved one, or the one read on this test. */
  sftpHostKey: string | null;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).trim();

/**
 * S3Storage::testConnection() for an SFTP, FTPS or WebDAV storage, on a server: the backup directory listed (created
 * first on SFTP and FTPS), then a small file written and deleted. `acceptNewHostKey`: an SFTP storage without a saved
 * host key saves the one the server presents (only when an admin tests it, as in Coolify).
 */
export async function testRcloneStorage(remote: RcloneRemote, s: RcloneStorage, opts: { acceptNewHostKey: boolean; container: string; testFile: string }): Promise<RcloneTestResult> {
  const label = LABELS[s.type];
  let hostKey = s.sftpHostKey && s.sftpHostKey.trim() !== "" ? s.sftpHostKey.trim() : null;
  if (s.type === "sftp" && hostKey === null) {
    if (!opts.acceptNewHostKey) throw new Error(RCLONE_MESSAGES.sftpHostKeyMissing);
    const scanned = await remote([sshKeyscanCommand(endpointHost(s.endpoint), endpointPort(s))], false);
    hostKey = pickHostKey(scanned.output);
    if (hostKey === null) throw new Error(RCLONE_MESSAGES.couldNotConnect(label, RCLONE_MESSAGES.noHostKey));
  }
  const storage: RcloneStorage = { ...s, sftpHostKey: hostKey };
  const base = s.type === "webdav" ? "" : basePath(s.endpoint);
  const root = `${RCLONE_REMOTE}:${base}`;
  const container = opts.container;
  try {
    await startRclone(remote, storage, container, { timeout: 60 });
    try {
      if (base !== "") await remote([rcloneCommand(container, "mkdir", root)], true);
      await remote([rcloneCommand(container, "lsf", "--max-depth", "1", root)], true);
    } catch (e) {
      throw new Error(RCLONE_MESSAGES.couldNotConnect(label, errorText(e)));
    }
    const file = rcloneRemotePath(storage, opts.testFile);
    try {
      await remote([`printf coolify | docker exec -i ${escapeshellarg(container)} rclone --config ${RCLONE_CONFIG_PATH} --contimeout 15s rcat ${escapeshellarg(file)}`], true);
    } catch (e) {
      throw new Error(RCLONE_MESSAGES.cannotWrite(base === "" ? "the login directory" : `"${base}"`, errorText(e)));
    }
    // Some servers allow uploads but not deletes. Backups still work there.
    await remote([`${rcloneCommand(container, "deletefile", file)} || true`], false).catch(() => undefined);
  } finally {
    await remote([rcloneRemoveCommand(container)], false).catch(() => undefined);
  }
  return { sftpHostKey: s.type === "sftp" ? hostKey : null };
}
