// Derived from coollabsio/coolify@91b7e3e:routes/web.php (project.application.logs, project.database.logs,
// project.service.logs), app/Livewire/Project/Shared/{Logs,GetLogs}.php and app/Policies/{Application,Service,
// Database}Policy.php (view, update) (Apache-2.0), modified.
//
// The runtime Logs page (DP-172). Dispatched by handleApplications, handleDatabases and handleServices (what follows
// /applications, /databases or /services):
//
//   GET   /{uuid}/logs?pull_request_id=&service=   Logs: the servers, their containers (docker ps over SSH), the
//                                                  deployment and service shown, the primary container, the switch
//   POST  /{uuid}/logs  { mode: show|copy|all, server, container, sources, lines, showTimeStamps, since }
//                                                  GetLogs::getLogs($since) | copyLogs() | downloadAllLogs(): { logs }
//   PATCH /{uuid}/logs  { showTimeStamps, container }   GetLogs::toggleTimestamps() → instantSave()
//
// The page asks for 'view' (deploy.resource.read); reading the logs and the switch ask for 'update'
// (deploy.resource.write): container output can hold secrets, so a reader sees Coolify's "Hidden (only admins can
// view)" (`canReadLogs: false`) and a POST or PATCH without the write answers 404, as every denial does.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { serverRemoteOf } from "../servers/remote.js";
import { frameOf } from "./image-scan-pages.js";
import { readRuntimeLogs, saveShowTimeStamps, showRuntimeLogs, RUNTIME_LOGS_MESSAGES, type LogResourceKind, type RuntimeLogsContext } from "../runtime-logs/page.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

/** Whether handleRuntimeLogs serves the route: …/{uuid}/logs. */
export const isRuntimeLogsRoute = (segments: string[]): boolean => segments.length === 2 && segments[1] === "logs" && UUID_RE.test(segments[0] ?? "");

/** Runs fn in one transaction confined to the org, with the org's servers over the SSH executor; replaceable for tests. */
export type RuntimeLogsRunner = <T>(env: Env, orgId: string, fn: (ctx: RuntimeLogsContext) => Promise<T>) => Promise<T>;

export const runRuntimeLogsInOrg: RuntimeLogsRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) => fn({ tx, orgId, env, remote: serverRemoteOf(tx, orgId, env) }));
  } finally {
    await db.dispose();
  }
};

/** The resource's Configuration frame for the heading and the sidebar (image-scan-pages.ts' frameOf); replaceable for tests. */
export type FrameLoader = (env: Env, orgId: string, ctx: RuntimeLogsContext, kind: LogResourceKind, uuid: string, canWrite: boolean) => Promise<Record<string, unknown> | null>;

export async function handleRuntimeLogs(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  kind: LogResourceKind,
  segments: string[],
  request: Request,
  runner: RuntimeLogsRunner = runRuntimeLogsInOrg,
  frame: FrameLoader = (e, o, ctx, k, u, canWrite) => frameOf(ctx.tx, e, o, k, u, canWrite),
): Promise<Response> {
  const uuid = segments[0]!;
  const method = request.method;
  if (method !== "GET" && method !== "POST" && method !== "PATCH") return methodNotAllowed(requestId);
  const write = method !== "GET";
  const auth = await authorizeDeploy(env, requestId, actor, orgId, write);
  if (!auth.ok) return auth.response;
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  try {
    if (method === "GET") {
      const query = new URL(request.url).searchParams;
      const page = await runner(env, orgId, async (ctx) => {
        // The heading and the sidebar (the resource's Configuration frame), then Logs::mount() and loadAllContainers().
        const resource = await frame(env, orgId, ctx, kind, uuid, auth.canWrite);
        const logs = resource ? await showRuntimeLogs(ctx, kind, uuid, { pullRequestId: query.get("pull_request_id") ?? "0", service: query.get("service") ?? "" }) : null;
        return resource && logs ? { ...resource, ...logs } : null;
      });
      if (!page) return notFound();
      return successResponse({ ...page, canReadLogs: auth.canWrite, canUpdate: auth.canWrite }, requestId);
    }
    const body = await readJson(request);
    if (method === "PATCH") {
      const saved = await runner(env, orgId, (ctx) => saveShowTimeStamps(ctx, kind, uuid, body));
      return saved ? successResponse(saved, requestId) : notFound();
    }
    if (!env.SSH_SESSION) return errorResponse("unsupported", RUNTIME_LOGS_MESSAGES.unavailable, 501, requestId);
    const read = await runner(env, orgId, (ctx) => readRuntimeLogs(ctx, kind, uuid, body));
    return read ? successResponse(read, requestId) : notFound();
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
