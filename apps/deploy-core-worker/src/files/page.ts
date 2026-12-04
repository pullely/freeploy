// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Project/Shared/FileBrowser.php (mount, loadFiles, open, goTo,
// refresh, createDirectory, createFile, chmodEntry, renameEntry, deleteEntry, openEditor, saveEditor, uploadFile,
// download, guard, loadEntries, resolveContainers), app/Services/ContainerFilesystemService.php (list, read, write,
// writeViaUpload, upload, downloadInfo, streamDownload) and app/Http/Controllers/FileBrowserDownloadController.php
// (Apache-2.0), modified.
//
// DP-324: the Files page (experimental, as Coolify's beta file browser) of an application, a standalone database and a
// service. Each action resolves the resource's running containers on its server again and refuses a container that is
// not one of them (FileBrowser::guard()), then runs ContainerFilesystemService's command through the server's SSH
// executor. Modified: the containers come from `docker ps` by the resource's owner labels (as the Terminal and Logs
// pages list them); an image without a shell is reported, not opened through Coolify's helper container; an upload is
// at most MAX_UPLOAD_SIZE (the executor's /upload carries it); a download is written to a temp file of the server and
// streamed by the executor's /download (removed once its first bytes arrive, or at the end), never held in the Worker.
// Coolify writes no audit line for these actions; Freeploy writes one for each change (`ui.<kind>.file_*`).
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { containersOwnedBy } from "../servers/container-logs.js";
import { RemoteProcessError, bytesToBase64 } from "../executor.js";
import { isValidContainerName } from "../terminal/commands.js";
import { loadLogResource, type LogResourceKind } from "../runtime-logs/page.js";
import {
  FILES_MESSAGES,
  FilesError,
  MAX_DOWNLOAD_SIZE,
  MAX_EDIT_SIZE,
  MAX_INLINE_WRITE_SIZE,
  MAX_UPLOAD_SIZE,
  base64Size,
  breadcrumbs,
  buildChmodCommand,
  buildCopyIntoContainerCommand,
  buildCreateFileCommand,
  buildDeleteCommand,
  buildDownloadInfoCommand,
  buildListCommand,
  buildMkdirCommand,
  buildReadCommand,
  buildRenameCommand,
  buildStageDownloadCommand,
  buildWriteCommand,
  childPath,
  defaultRootCommand,
  normalizeDir,
  normalizeMode,
  parseDownloadInfo,
  parseListing,
  parseReadOutput,
  removeServerTempCommand,
  sanitizeUploadName,
  serverTempPath,
  type FileEntry,
} from "./commands.js";

/** One server's commands, uploads and downloads over the SSH executor. */
export interface FilesHost {
  /** instant_remote_process(): the trimmed output, or RemoteProcessError (with sudo for a non-root SSH user unless noSudo). */
  run(commands: string[], opts?: { throwError?: boolean | undefined; timeout?: number | undefined; noSudo?: boolean | undefined }): Promise<string | null>;
  /** The SSH user (Server::isNonRoot()). */
  user(): Promise<string>;
  /** The executor's /upload: base64 content written to a file of the server (as the SSH user, mode 0600). */
  upload(path: string, contentBase64: string): Promise<void>;
  /** The executor's /download: a file of the server as a stream, or null when it is not a file. */
  download(path: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
}

export interface FilesContext {
  tx: SqlExecutor;
  /** The server's FilesHost by its id; null when the worker has no SSH executor. */
  host: ((serverId: string) => Promise<FilesHost | null>) | null;
}

export interface FilesResourceRef {
  kind: LogResourceKind;
  uuid: string;
  name: string;
}

export interface FilesPage {
  resource: FilesResourceRef;
  server: { uuid: string; name: string } | null;
  /** resolveContainers(): the running containers, by name. */
  containers: string[];
  container: string | null;
  containerRunning: boolean;
  /** Why the files cannot be browsed (no executor, the server is not functional, nothing runs), or null. */
  unavailable: string | null;
  /** Coolify's beta badge. */
  experimental: true;
  limits: { edit: number; upload: number; download: number };
}

interface Resolved {
  resource: FilesResourceRef;
  server: { id: string; uuid: string; name: string } | null;
  host: FilesHost | null;
  containers: string[];
  unavailable: string | null;
}

/** mount() and resolveContainers(): the resource, its server (the main one) and the running containers there. */
async function resolve(ctx: FilesContext, kind: LogResourceKind, uuid: string): Promise<Resolved | null> {
  const r = await loadLogResource(ctx.tx, kind, uuid);
  if (!r) return null;
  const resource = { kind, uuid: r.uuid, name: r.name };
  const main = r.servers[0];
  if (!main) return { resource, server: null, host: null, containers: [], unavailable: FILES_MESSAGES.notRunning };
  const server = { id: main.id, uuid: main.uuid, name: main.name };
  // The sidebar hides Files on a Swarm server (configuration-sidebar.blade.php: ! isSwarm()).
  if (main.swarm || !main.functional) return { resource, server, host: null, containers: [], unavailable: FILES_MESSAGES.notRunning };
  const host = ctx.host ? await ctx.host(main.id) : null;
  if (!host) return { resource, server, host: null, containers: [], unavailable: FILES_MESSAGES.unavailable };
  const owned = await containersOwnedBy((commands, throwError, timeout) => host.run(commands, { throwError, timeout }), kind, r.uuid);
  const containers = owned
    .filter((c) => String(c.State ?? "").toLowerCase() === "running")
    .map((c) => String(c.Names ?? ""))
    .filter(isValidContainerName)
    .sort();
  return { resource, server, host, containers, unavailable: containers.length === 0 ? FILES_MESSAGES.notRunning : null };
}

export async function showFiles(ctx: FilesContext, kind: LogResourceKind, uuid: string): Promise<FilesPage | null> {
  const r = await resolve(ctx, kind, uuid);
  if (!r) return null;
  return {
    resource: r.resource,
    server: r.server ? { uuid: r.server.uuid, name: r.server.name } : null,
    containers: r.containers,
    container: r.containers[0] ?? null,
    containerRunning: r.containers.length > 0,
    unavailable: r.unavailable,
    experimental: true,
    limits: { edit: MAX_EDIT_SIZE, upload: MAX_UPLOAD_SIZE, download: MAX_DOWNLOAD_SIZE },
  };
}

/** guard(): the container must be one of the resource's running containers now. */
async function guard(ctx: FilesContext, kind: LogResourceKind, uuid: string, container: unknown): Promise<{ r: Resolved; host: FilesHost; container: string } | null> {
  const r = await resolve(ctx, kind, uuid);
  if (!r) return null;
  if (r.unavailable === FILES_MESSAGES.unavailable) throw new FilesError(FILES_MESSAGES.unavailable);
  if (!r.host || typeof container !== "string" || !r.containers.includes(container)) throw new FilesError(FILES_MESSAGES.notRunning);
  return { r, host: r.host, container };
}

/** An audit line of a change (written by the handler once the action succeeded). */
export interface FilesAuditLine {
  event: string;
  context: Record<string, unknown>;
}

export type FilesActionResult =
  | { action: "list"; path: string; breadcrumbs: Array<{ label: string; path: string }>; entries: FileEntry[]; shellUnavailable: boolean; message?: string }
  | { action: "read"; path: string; content: string }
  | { action: "write" | "mkdir" | "create" | "chmod" | "rename" | "delete" | "upload"; path: string; message: string; audit: FilesAuditLine };

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** upload()/writeViaUpload(): the content to a temp file of the server, `docker cp` into the container, the temp file removed. */
async function copyIn(host: FilesHost, container: string, dest: string, contentBase64: string): Promise<void> {
  const tmp = serverTempPath("upload");
  const copy = buildCopyIntoContainerCommand(container, tmp, dest);
  try {
    await host.upload(tmp, contentBase64);
    await host.run([copy]);
  } finally {
    await host.run([removeServerTempCommand(tmp)], { throwError: false }).catch(() => null);
  }
}

const AUDIT_VERBS = { write: "saved", mkdir: "folder_created", create: "created", chmod: "permissions_changed", rename: "renamed", delete: "deleted", upload: "uploaded" } as const;
const AUDIT_TEXT = { write: "saved", mkdir: "created (folder)", create: "created", chmod: "permissions changed", rename: "renamed", delete: "deleted", upload: "uploaded" } as const;

function auditLine(r: Resolved, container: string, action: keyof typeof AUDIT_VERBS, path: string, extra: Record<string, unknown> = {}): FilesAuditLine {
  const kind = r.resource.kind;
  return {
    event: `ui.${kind}.file_${AUDIT_VERBS[action]}`,
    context: {
      resource: kind,
      [`${kind}_uuid`]: r.resource.uuid,
      [`${kind}_name`]: r.resource.name,
      server_uuid: r.server?.uuid ?? null,
      container,
      path,
      ...extra,
      audit_description: `File ${path} ${AUDIT_TEXT[action]} in ${container}`,
    },
  };
}

/** The list (shell unavailable on exit 126 or 127; any other failure lists an empty folder, as list()). */
async function list(host: FilesHost, container: string, path: string): Promise<{ entries: FileEntry[]; shellUnavailable: boolean }> {
  try {
    return { entries: parseListing(await host.run([buildListCommand(container, path)], { timeout: 30 })), shellUnavailable: false };
  } catch (e) {
    if (e instanceof RemoteProcessError && (e.exitCode === 126 || e.exitCode === 127)) return { entries: [], shellUnavailable: true };
    return { entries: [], shellUnavailable: false };
  }
}

/** One of FileBrowser's actions on a running container of the resource; null when the resource is not the org's. */
export async function runFilesAction(ctx: FilesContext, kind: LogResourceKind, uuid: string, body: Record<string, unknown>): Promise<FilesActionResult | null> {
  const g = await guard(ctx, kind, uuid, body.container);
  if (!g) return null;
  const { r, host, container } = g;
  const action = str(body.action);
  switch (action) {
    case "list": {
      // loadFiles()/selectContainer(): the working directory first; open()/goTo()/refresh(): the folder asked for.
      let path: string;
      if (body.path === undefined || body.path === null || body.path === "") {
        const wd = ((await host.run([defaultRootCommand(container)], { throwError: false, timeout: 30 })) ?? "").trim();
        path = wd.startsWith("/") ? normalizeDir(wd) : "/";
      } else path = normalizeDir(body.path);
      const listed = await list(host, container, path);
      return { action, path, breadcrumbs: breadcrumbs(path), ...listed, ...(listed.shellUnavailable ? { message: FILES_MESSAGES.shellUnavailable } : {}) };
    }
    case "read": {
      const path = childPath(body.path, body.name);
      let raw: string | null;
      try {
        raw = await host.run([buildReadCommand(container, path)], { timeout: 30 });
      } catch (e) {
        if (e instanceof RemoteProcessError) throw new FilesError(FILES_MESSAGES.notEditable);
        throw e;
      }
      return { action, path, content: parseReadOutput(raw) };
    }
    case "write": {
      const path = childPath(body.path, body.name);
      if (typeof body.content !== "string") throw new FilesError(FILES_MESSAGES.couldNotRead);
      const bytes = new TextEncoder().encode(body.content);
      if (bytes.length > MAX_EDIT_SIZE) throw new FilesError(FILES_MESSAGES.tooLargeToSave);
      const b64 = bytesToBase64(bytes);
      if (bytes.length > MAX_INLINE_WRITE_SIZE) await copyIn(host, container, path, b64);
      else await host.run([buildWriteCommand(container, path, b64)]);
      return { action, path, message: FILES_MESSAGES.done.write, audit: auditLine(r, container, action, path, { size: bytes.length }) };
    }
    case "mkdir":
    case "create":
    case "delete": {
      const path = childPath(body.path, body.name);
      const command = action === "mkdir" ? buildMkdirCommand(container, path) : action === "create" ? buildCreateFileCommand(container, path) : buildDeleteCommand(container, path);
      await host.run([command]);
      return { action, path, message: FILES_MESSAGES.done[action], audit: auditLine(r, container, action, path) };
    }
    case "chmod": {
      const path = childPath(body.path, body.name);
      const mode = normalizeMode(body.mode);
      await host.run([buildChmodCommand(container, path, mode)]);
      return { action, path, message: FILES_MESSAGES.done.chmod, audit: auditLine(r, container, action, path, { mode }) };
    }
    case "rename": {
      const from = childPath(body.path, body.name);
      const to = childPath(body.path, body.newName);
      await host.run([buildRenameCommand(container, from, to)]);
      return { action, path: to, message: FILES_MESSAGES.done.rename, audit: auditLine(r, container, action, from, { target: to }) };
    }
    case "upload": {
      const path = childPath(body.path, sanitizeUploadName(body.name));
      const b64 = typeof body.contentBase64 === "string" ? body.contentBase64 : "";
      const size = base64Size(b64);
      if (size === null) throw new FilesError(FILES_MESSAGES.invalidUpload);
      if (size > MAX_UPLOAD_SIZE) throw new FilesError(FILES_MESSAGES.uploadTooLarge);
      await copyIn(host, container, path, b64);
      return { action, path, message: FILES_MESSAGES.done.upload, audit: auditLine(r, container, action, path, { size }) };
    }
    default:
      throw new FilesError("Unknown action.");
  }
}

export interface FilesDownload {
  body: ReadableStream<Uint8Array>;
  size: number;
  filename: string;
}

/** The stream, with the server's temp file removed once its first bytes arrived (the reader holds it open) or at its end. */
export function removeAfterFirstChunk(body: ReadableStream<Uint8Array>, remove: () => Promise<unknown>): ReadableStream<Uint8Array> {
  let removed: Promise<unknown> | null = null;
  const once = () => (removed ??= remove().catch(() => undefined));
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        void once();
      },
      async flush() {
        await once();
      },
    }),
  );
}

/** download() and FileBrowserDownloadController: the file, or the folder as .tar.gz, streamed. */
export async function downloadFiles(ctx: FilesContext, kind: LogResourceKind, uuid: string, query: { container: unknown; path: unknown; name: unknown }): Promise<FilesDownload | null> {
  const g = await guard(ctx, kind, uuid, query.container);
  if (!g) return null;
  const { host, container } = g;
  const name = str(query.name) ?? "";
  const path = childPath(query.path, name);
  let info: { isDir: boolean; size: number };
  try {
    info = parseDownloadInfo(await host.run([buildDownloadInfoCommand(container, path)], { timeout: 60 }));
  } catch (e) {
    if (e instanceof RemoteProcessError) throw new FilesError(FILES_MESSAGES.notFound);
    throw e;
  }
  if (info.size > MAX_DOWNLOAD_SIZE) throw new FilesError(FILES_MESSAGES.downloadTooLarge(info.isDir));
  const tmp = serverTempPath("download");
  const remove = () => host.run([removeServerTempCommand(tmp)], { throwError: false, noSudo: true });
  await host.run([buildStageDownloadCommand(await host.user(), container, path, info.isDir, tmp)], { noSudo: true, timeout: 3600 });
  const file = await host.download(tmp).catch(async (e: unknown) => {
    await remove().catch(() => null);
    throw e;
  });
  if (!file) {
    await remove().catch(() => null);
    throw new FilesError(FILES_MESSAGES.notFound);
  }
  return { body: removeAfterFirstChunk(file.body, remove), size: file.size, filename: info.isDir ? `${name}.tar.gz` : name };
}
