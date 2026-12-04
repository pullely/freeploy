// Derived from coollabsio/coolify@91b7e3e:app/Services/ContainerFilesystemService.php (MAX_INLINE_WRITE_SIZE,
// MAX_DOWNLOAD_SIZE, buildListCommand, read, buildWriteCommand, buildMkdirCommand, buildCreateFileCommand,
// buildChmodCommand, normalizeMode, buildRenameCommand, buildDeleteCommand, defaultRoot, parseListing, normalizeType,
// upload, downloadInfo, buildDownloadCommand, escapePath, dockerExecShell), app/Data/FileEntry.php (sort),
// app/Livewire/Project/Shared/FileBrowser.php (childPath, sanitizeUploadName, breadcrumbs, the messages),
// app/Models/LocalFileVolume.php (MAX_CONTENT_SIZE) and bootstrap/helpers/shared.php (validateShellSafePath,
// formatBytes) (Apache-2.0), modified.
//
// DP-324: the Files page's commands, pure. Coolify's experimental file browser runs each action as one `docker exec
// <container> sh -c '<script>'` on the resource's server; every path is checked by validateShellSafePath() and quoted
// with escapeshellarg(), and a name is one path segment (childPath()). The same commands run here through the server's
// SSH executor. Modified: no helper container for an image without a shell (the page says the files cannot be opened),
// a NUL byte is refused in every path (PHP's escapeshellarg() throws on it), and a download is staged in a file of the
// server that apps/ssh-executor's /download streams (it cannot pipe a command's output), then removed.
import { escapeshellarg } from "../deployments/php.js";
import { isValidContainerName } from "../terminal/commands.js";
import { isNonRootUser } from "../helpers/sudo.js";

/** LocalFileVolume::MAX_CONTENT_SIZE: the largest file the editor opens (5 MB). */
export const MAX_EDIT_SIZE = 5_242_880;
/** ContainerFilesystemService::MAX_INLINE_WRITE_SIZE: larger content goes through an uploaded file. */
export const MAX_INLINE_WRITE_SIZE = 64 * 1024;
/** ContainerFilesystemService::MAX_DOWNLOAD_SIZE: the largest file, or uncompressed folder, to download (1 GB). */
export const MAX_DOWNLOAD_SIZE = 1024 * 1024 * 1024;
/**
 * Freeploy's: the largest upload (Coolify's is 1 GB). The file travels in the request's JSON and in the SSH executor's
 * /upload body (64 MB at most) as base64, within a Worker's memory.
 */
export const MAX_UPLOAD_SIZE = 16 * 1024 * 1024;

export const FILES_MESSAGES = {
  unavailable: "Browsing the files of a container needs the SSH executor, which is not available yet.",
  notRunning: "Container is not running.",
  /** file-browser.blade.php's empty states. */
  notRunningTitle: "Container is not running",
  notRunningDescription: "Start the container to browse its files.",
  shellUnavailable: "Freeploy cannot open the files of this container: it has no shell (sh) or no find and stat.",
  invalidName: "Invalid file name.",
  invalidPath: "Invalid path.",
  invalidMode: "Invalid permission mode. Use octal like 644 or 0755.",
  notEditable: "Can't edit this file - it's binary or larger than 5 MB. Download it instead.",
  couldNotRead: "Could not read file.",
  notFound: "File not found.",
  tooLargeToSave: "The content is larger than 5 MB and cannot be saved here. Upload the file instead.",
  uploadTooLarge: `This file is larger than ${formatBytes(MAX_UPLOAD_SIZE)} and cannot be uploaded here. Use the terminal or a volume instead.`,
  invalidUpload: "The uploaded file could not be read.",
  downloadTooLarge: (isDir: boolean) => `${isDir ? "This folder" : "This file"} is larger than ${formatBytes(MAX_DOWNLOAD_SIZE)} and cannot be downloaded here. Use the terminal or a volume backup instead.`,
  /** FileBrowser's success toasts. */
  done: {
    write: "Saved.",
    mkdir: "Folder created.",
    create: "File created.",
    chmod: "Permissions updated.",
    rename: "Renamed.",
    delete: "Deleted.",
    upload: "Uploaded.",
  },
} as const;

/** A refused input or action: its message is shown as it is (FileBrowser's handleError toast). */
export class FilesError extends Error {}

/** formatBytes(): base 1024, two decimals at most. */
export function formatBytes(bytes: number | null, precision = 2): string {
  if (bytes === null || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const pow = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** pow;
  return `${Number(value.toFixed(precision))} ${units[pow]}`;
}

/** validateShellSafePath()'s forbidden characters. */
const DANGEROUS: ReadonlyArray<[string, string]> = [
  ["`", "backtick (command substitution)"],
  ["$(", "command substitution"],
  ["${", "variable substitution with potential command injection"],
  ["|", "pipe operator"],
  ["&", "background/AND operator"],
  [";", "command separator"],
  ["\n", "newline (command separator)"],
  ["\r", "carriage return"],
  ["\t", "tab (token separator)"],
  [">", "output redirection"],
  ["<", "input redirection"],
];

/** validateShellSafePath() of a container path, and Freeploy's: absolute, no NUL byte. */
export function validatePath(input: unknown, label = "path"): string {
  if (typeof input !== "string" || !input.startsWith("/")) throw new FilesError(FILES_MESSAGES.invalidPath);
  if (input.includes("\0")) throw new FilesError(`Invalid ${label}: contains null byte.`);
  for (const [char, description] of DANGEROUS) {
    if (input.includes(char)) throw new FilesError(`Invalid ${label}: contains forbidden character '${char}' (${description}). Shell metacharacters are not allowed for security reasons.`);
  }
  return input;
}

/** goTo(): an absolute folder; "/" stays, a trailing slash goes. */
export function normalizeDir(input: unknown): string {
  const path = validatePath(input, "path");
  return path === "/" ? "/" : path.replace(/\/+$/, "") || "/";
}

/** childPath(): one path segment below the folder. */
export function childPath(dir: unknown, name: unknown): string {
  if (typeof name !== "string" || name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    throw new FilesError(FILES_MESSAGES.invalidName);
  }
  validatePath(`/${name}`, "file name");
  return `${normalizeDir(dir).replace(/\/$/, "")}/${name}`;
}

/** sanitizeUploadName(): the client's name reduced to one safe basename. */
export function sanitizeUploadName(name: unknown): string {
  const base = (typeof name === "string" ? name : "").replaceAll("\\", "/").split("/").pop() ?? "";
  if (base === "" || /^\.+$/.test(base)) throw new FilesError(FILES_MESSAGES.invalidName);
  return base;
}

/** normalizeMode(): octal, three or four digits. */
export function normalizeMode(mode: unknown): string {
  const m = typeof mode === "string" ? mode.trim() : typeof mode === "number" ? String(mode) : "";
  if (!/^[0-7]{3,4}$/.test(m)) throw new FilesError(FILES_MESSAGES.invalidMode);
  return m;
}

/** breadcrumbs() */
export function breadcrumbs(path: string): Array<{ label: string; path: string }> {
  const crumbs = [{ label: "/", path: "/" }];
  let acc = "";
  for (const segment of path.split("/").filter((s) => s !== "")) {
    acc += `/${segment}`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

/** escapePath(): checked, then quoted. */
const escapePath = (path: string, label: string): string => escapeshellarg(validatePath(path, label));

/** dockerExecShell() without the helper container. */
export function dockerExecShell(container: string, inner: string): string {
  if (!isValidContainerName(container)) throw new FilesError("The container name is not valid.");
  return `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg(inner)}`;
}

/** buildListCommand(): one batched stat of the folder; exit 127 when find or stat is missing. */
export function buildListCommand(container: string, path: string): string {
  const escaped = escapePath(path, "list path");
  const tab = "\t";
  const format = `%F${tab}%s${tab}%Y${tab}%a${tab}%U${tab}%G${tab}%n`;
  const inner =
    "command -v find >/dev/null && command -v stat >/dev/null || exit 127; " +
    `cd ${escaped} 2>/dev/null || exit 0; ` +
    `find . ! -name . -prune -exec stat -c "${format}" -- {} + 2>/dev/null; exit 0`;
  return dockerExecShell(container, inner);
}

/** defaultRoot()'s command: the container's working directory. */
export const defaultRootCommand = (container: string): string => {
  if (!isValidContainerName(container)) throw new FilesError("The container name is not valid.");
  return `docker inspect --format '{{.Config.WorkingDir}}' ${escapeshellarg(container)}`;
};

/** read()'s one round trip: TOOBIG, BINARY, or OK and the base64 of the file. */
export function buildReadCommand(container: string, path: string): string {
  const e = escapePath(path, "read path");
  const cmd =
    `[ -f ${e} ] && [ -r ${e} ] || exit 1; ` +
    `sz=$(stat -Lc %s -- ${e}) || exit 1; ` +
    `if [ "$sz" -gt ${MAX_EDIT_SIZE} ]; then echo TOOBIG; exit 0; fi; ` +
    `if [ -s ${e} ] && ! grep -qI '' -- ${e}; then echo BINARY; exit 0; fi; ` +
    `echo OK; base64 -- ${e} || exit 1`;
  return dockerExecShell(container, cmd);
}

/** buildWriteCommand(): small content inline, as base64. */
export function buildWriteCommand(container: string, path: string, contentBase64: string): string {
  const e = escapePath(path, "write path");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(contentBase64)) throw new FilesError(FILES_MESSAGES.invalidUpload);
  return dockerExecShell(container, `echo ${contentBase64} | base64 -d > ${e}`);
}

export const buildMkdirCommand = (container: string, path: string): string => dockerExecShell(container, `mkdir -p -- ${escapePath(path, "mkdir path")}`);

/** buildCreateFileCommand(): only when absent, so an existing file is never truncated. */
export function buildCreateFileCommand(container: string, path: string): string {
  const e = escapePath(path, "create file path");
  return dockerExecShell(container, `[ -e ${e} ] || : > ${e}`);
}

export const buildChmodCommand = (container: string, path: string, mode: string): string =>
  dockerExecShell(container, `chmod ${normalizeMode(mode)} -- ${escapePath(path, "chmod path")}`);

export const buildRenameCommand = (container: string, from: string, to: string): string =>
  dockerExecShell(container, `mv -- ${escapePath(from, "rename source")} ${escapePath(to, "rename target")}`);

export const buildDeleteCommand = (container: string, path: string): string => dockerExecShell(container, `rm -rf -- ${escapePath(path, "delete path")}`);

/** upload()'s copy of the server's temp file into the container. */
export function buildCopyIntoContainerCommand(container: string, serverTmp: string, dest: string): string {
  validatePath(dest, "upload path");
  if (!isValidContainerName(container)) throw new FilesError("The container name is not valid.");
  return `docker cp ${escapeshellarg(serverTmp)} ${escapeshellarg(`${container}:${dest}`)}`;
}

/** downloadInfo(): "dir <KiB>" or "file <bytes>". */
export function buildDownloadInfoCommand(container: string, path: string): string {
  const e = escapePath(path, "download path");
  return dockerExecShell(container, `if [ -d ${e} ]; then echo "dir $(du -sk ${e} | cut -f1)"; elif [ -e ${e} ]; then echo "file $(stat -L -c %s ${e})"; fi`);
}

export function parseDownloadInfo(raw: string | null): { isDir: boolean; size: number } {
  const [kind, size = ""] = (raw ?? "").trim().split(" ", 2);
  if ((kind !== "dir" && kind !== "file") || !/^\d+$/.test(size)) throw new FilesError(FILES_MESSAGES.notFound);
  return { isDir: kind === "dir", size: kind === "dir" ? Number(size) * 1024 : Number(size) };
}

/** A temp file of the server for an upload or a download: /tmp/freeploy-files-<32 hex>. */
export function serverTempPath(kind: "upload" | "download"): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `/tmp/freeploy-files-${kind}-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export const SERVER_TEMP_RE = /^\/tmp\/freeploy-files-(upload|download)-[0-9a-f]{32}$/;

/**
 * buildDownloadCommand() written to the server's temp file instead of a pipe: the file's bytes, or the folder as
 * .tar.gz. Runs without instant_remote_process()'s sudo rewrite (no_sudo): the docker command carries its own sudo, and
 * the redirect is the SSH user's, so /download (which reads as that user) can read the file; umask 077 keeps it the
 * user's alone. Temp files of earlier downloads that were never removed (an hour old) are removed first.
 */
export function buildStageDownloadCommand(sshUser: string, container: string, path: string, isDir: boolean, serverTmp: string): string {
  const e = escapePath(path, "download path");
  if (!SERVER_TEMP_RE.test(serverTmp)) throw new FilesError(FILES_MESSAGES.invalidPath);
  if (!isValidContainerName(container)) throw new FilesError("The container name is not valid.");
  const sudo = isNonRootUser(sshUser) ? "sudo " : "";
  const tmp = escapeshellarg(serverTmp);
  const read = isDir ? `tar czf - -C ${e} .` : `cat -- ${e}`;
  return (
    "umask 077; " +
    "find /tmp -maxdepth 1 -name 'freeploy-files-*' -mmin +60 -delete 2>/dev/null; " +
    `${sudo}docker exec ${escapeshellarg(container)} ${read} > ${tmp} || { rm -f ${tmp}; exit 1; }`
  );
}

export const removeServerTempCommand = (serverTmp: string): string => {
  if (!SERVER_TEMP_RE.test(serverTmp)) throw new FilesError(FILES_MESSAGES.invalidPath);
  return `rm -f ${escapeshellarg(serverTmp)}`;
};

// ── the listing ─────────────────────────────────────────────────────────────

export interface FileEntry {
  name: string;
  type: "dir" | "file" | "symlink";
  size: number;
  mtime: number;
  perms: string;
  owner: string;
  group: string;
}

/** normalizeType(): stat's %F, or an already tokenized type. */
export function normalizeType(raw: string): FileEntry["type"] {
  const t = raw.trim().toLowerCase();
  if (t === "dir" || t.includes("directory")) return "dir";
  if (t === "symlink" || t.includes("symbolic link")) return "symlink";
  return "file";
}

/** PHP's strcasecmp(): ASCII case folded, then byte order. */
function strcasecmp(a: string, b: string): number {
  const x = a.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const y = b.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return x < y ? -1 : x > y ? 1 : 0;
}

/** FileEntry::sort(): folders first, then by name without case. */
export const sortEntries = (entries: FileEntry[]): FileEntry[] =>
  [...entries].sort((a, b) => (a.type === "dir") !== (b.type === "dir") ? (a.type === "dir" ? -1 : 1) : strcasecmp(a.name, b.name));

const toInt = (s: string): number => {
  const n = Number.parseInt(s.trim(), 10);
  return Number.isFinite(n) ? n : 0;
};

/** parseListing(): the 7-field lines (and the legacy 5- and 4-field ones). */
export function parseListing(raw: string | null): FileEntry[] {
  if (!raw || raw.trim() === "") return [];
  const entries: FileEntry[] = [];
  for (const line of raw.trim().split("\n")) {
    if (line === "") continue;
    const all = line.split("\t");
    const parts = all.length > 7 ? [...all.slice(0, 6), all.slice(6).join("\t")] : all;
    let type: string, size: string, mtime: string, name: string;
    let perms = "";
    let owner = "";
    let group = "";
    if (parts.length === 7) [type, size, mtime, perms, owner, group, name] = parts as [string, string, string, string, string, string, string];
    else if (parts.length === 5) [type, size, mtime, perms, name] = parts as [string, string, string, string, string];
    else if (parts.length === 4) [type, size, mtime, name] = parts as [string, string, string, string];
    else continue;
    if (name.startsWith("./")) name = name.slice(2);
    if (name === "" || name === "." || name === "..") continue;
    entries.push({ name, type: normalizeType(type), size: toInt(size), mtime: toInt(mtime), perms: perms.trim(), owner: owner.trim(), group: group.trim() });
  }
  return sortEntries(entries);
}

/** read()'s answer: the text, or FilesError (binary, too large, unreadable). */
export function parseReadOutput(raw: string | null): string {
  const out = raw ?? "";
  const nl = out.indexOf("\n");
  const status = (nl === -1 ? out : out.slice(0, nl)).trim();
  if (status === "TOOBIG" || status === "BINARY") throw new FilesError(FILES_MESSAGES.notEditable);
  if (status !== "OK") throw new FilesError(FILES_MESSAGES.couldNotRead);
  const payload = (nl === -1 ? "" : out.slice(nl + 1)).replace(/\s+/g, "");
  let bytes: Uint8Array;
  try {
    const bin = atob(payload);
    bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    throw new FilesError(FILES_MESSAGES.couldNotRead);
  }
  if (bytes.length > MAX_EDIT_SIZE) throw new FilesError(FILES_MESSAGES.couldNotRead);
  // BusyBox grep ignores -I, so a binary file can pass the remote probe; text that is not UTF-8 cannot be edited
  // without changing its bytes on save.
  if (bytes.includes(0)) throw new FilesError(FILES_MESSAGES.notEditable);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new FilesError(FILES_MESSAGES.notEditable);
  }
}

/** The decoded size of valid base64, without decoding it; null when it is not base64. */
export function base64Size(b64: string): number | null {
  if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}
