// Derived from coollabsio/coolify@91b7e3e:routes/web.php (project.application.files, project.database.files,
// project.service.files and project.files.download — middleware can.access.terminal),
// app/Providers/AuthServiceProvider.php (canAccessTerminal: admin or owner), app/Livewire/Project/Shared/FileBrowser.php
// (authorizeFileAccess) and app/Http/Controllers/FileBrowserDownloadController.php (Apache-2.0), modified.
//
// DP-324: the Files page's routes (Coolify's experimental file browser of a container). Dispatched by
// handleApplications, handleDatabases and handleServices (what follows /applications, /databases or /services):
//
//   GET   /{uuid}/files                                   the page: the frame, the running containers, the limits
//   POST  /{uuid}/files  { action, container, path, name, … }
//                                                         list | read | write | mkdir | create | chmod | rename | delete
//                                                         | upload: FileBrowser's methods (files/page.ts)
//   GET   /{uuid}/files/download?container=&path=&name=   the file, or the folder as .tar.gz (octet-stream, attachment)
//
// Every route asks for canAccessTerminal — deploy.resource.write (Coolify's admin and owner), reading included: a
// container's files hold its secrets, and Coolify gates the whole page, its reads and its download the same way. A
// denial answers 404 as every denial does. Each change writes an audit line (ui.<kind>.file_*) once it succeeded.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { findServerSshState, withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { frameOf } from "./image-scan-pages.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { downloadFile, instantRemoteProcess, RemoteProcessError, uploadBase64, type ExecutorConn } from "../executor.js";
import { SERVER_CONNECTION_MESSAGES } from "../servers/connection.js";
import { contentDisposition } from "../s3-storages/curl-transfer.js";
import { hyperdriveAuditSink, type AuditSink } from "../audit/audit-log.js";
import type { LogResourceKind } from "../runtime-logs/page.js";
import { FILES_MESSAGES, FilesError } from "../files/commands.js";
import { downloadFiles, runFilesAction, showFiles, type FilesContext, type FilesHost } from "../files/page.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

/** Whether handleFiles serves the route: …/{uuid}/files or …/{uuid}/files/download. */
export const isFilesRoute = (segments: string[]): boolean =>
  UUID_RE.test(segments[0] ?? "") && segments[1] === "files" && (segments.length === 2 || (segments.length === 3 && segments[2] === "download"));

/** Runs fn in one transaction confined to the org, with the org's servers over the SSH executor; replaceable for tests. */
export type FilesRunner = <T>(env: Env, orgId: string, fn: (ctx: FilesContext) => Promise<T>) => Promise<T>;

/** A server's FilesHost over its SshSession: instant_remote_process(), /upload and /download with its connection. */
export function filesHostOf(tx: Parameters<typeof findServerSshState>[0], orgId: string, env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">): FilesContext["host"] {
  const namespace = env.SSH_SESSION;
  if (!namespace) return null;
  return async (serverId) => {
    const uuid = (await findServerSshState(tx, serverId))?.uuid;
    if (uuid === undefined) return null;
    const fetcher = sessionFetch(namespace, uuid);
    let loaded: Promise<ExecutorConn | null> | null = null;
    const conn = async (): Promise<ExecutorConn> => {
      const c = await (loaded ??= loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverId).then((l) => l?.conn ?? null));
      if (!c) throw new RemoteProcessError(SERVER_CONNECTION_MESSAGES.noPrivateKey, 255);
      return c;
    };
    const host: FilesHost = {
      async run(commands, opts = {}) {
        const { throwError, timeout, noSudo } = opts;
        return (
          await instantRemoteProcess(fetcher, await conn(), commands, {
            ...(throwError !== undefined ? { throwError } : {}),
            ...(timeout !== undefined ? { timeout } : {}),
            ...(noSudo !== undefined ? { noSudo } : {}),
          })
        ).output;
      },
      user: async () => (await conn()).user,
      upload: async (path, b64) => uploadBase64(fetcher, await conn(), path, b64),
      download: async (path) => downloadFile(fetcher, await conn(), path),
    };
    return host;
  };
}

export const runFilesInOrg: FilesRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn({ tx, host: filesHostOf(tx, orgId, env) }));
  } finally {
    await db.dispose();
  }
};

/** The resource's Configuration frame for the heading and the sidebar; replaceable for tests. */
export type FilesFrameLoader = (env: Env, orgId: string, ctx: FilesContext, kind: LogResourceKind, uuid: string) => Promise<Record<string, unknown> | null>;

export interface FilesDeps {
  runner?: FilesRunner;
  frame?: FilesFrameLoader;
  audit?: AuditSink;
}

/** A refusal's message as FileBrowser's error toast (422); anything else is the service's. */
function refusal(e: unknown, requestId: string): Response {
  if (e instanceof FilesError || e instanceof RemoteProcessError) return errorResponse("validation_failed", e.message, 422, requestId);
  return errorResponse("internal_error", "Service unavailable", 503, requestId);
}

export async function handleFiles(env: Env, requestId: string, actor: ActorContext, orgId: string, kind: LogResourceKind, segments: string[], request: Request, deps: FilesDeps = {}): Promise<Response> {
  const uuid = segments[0]!;
  const download = segments.length === 3;
  const method = request.method;
  if (method !== "GET" && (download || method !== "POST")) return methodNotAllowed(requestId);
  // canAccessTerminal, for every route: reading included.
  const auth = await authorizeDeploy(env, requestId, actor, orgId, true);
  if (!auth.ok) return auth.response;
  const runner = deps.runner ?? runFilesInOrg;
  const frame = deps.frame ?? ((e, o, ctx, k, u) => frameOf(ctx.tx, e, o, k, u, true));
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  try {
    if (method === "GET" && !download) {
      const page = await runner(env, orgId, async (ctx) => {
        const resource = await frame(env, orgId, ctx, kind, uuid);
        const files = resource ? await showFiles(ctx, kind, uuid) : null;
        return resource && files ? { ...resource, ...files, canUpdate: true } : null;
      });
      return page ? successResponse(page, requestId) : notFound();
    }
    if (!env.SSH_SESSION && !deps.runner) return errorResponse("unsupported", FILES_MESSAGES.unavailable, 501, requestId);
    if (download) {
      const q = new URL(request.url).searchParams;
      const file = await runner(env, orgId, (ctx) => downloadFiles(ctx, kind, uuid, { container: q.get("container"), path: q.get("path"), name: q.get("name") }));
      if (!file) return notFound();
      const plain = /^[\x20-\x7e]*$/.test(file.filename) && !file.filename.includes('"');
      const headers: Record<string, string> = {
        "content-type": "application/octet-stream",
        "content-disposition": plain ? `attachment; filename="${file.filename}"` : contentDisposition(file.filename),
        "x-request-id": requestId,
      };
      if (file.size > 0) headers["content-length"] = String(file.size);
      return new Response(file.body, { status: 200, headers });
    }
    const body = await readJson(request);
    const result = await runner(env, orgId, (ctx) => runFilesAction(ctx, kind, uuid, body));
    if (!result) return notFound();
    if ("audit" in result) {
      const { audit, ...rest } = result;
      await (deps.audit ?? hyperdriveAuditSink(env))({ orgId, subjectId: actor.subjectId, subjectType: actor.subjectType, requestId }, audit.event, audit.context);
      return successResponse(rest, requestId);
    }
    return successResponse(result, requestId);
  } catch (e) {
    return refusal(e, requestId);
  }
}
