// Derived from coollabsio/coolify@91b7e3e:routes/web.php (project.application.metrics, project.database.metrics),
// app/Livewire/Project/Shared/Metrics.php, resources/views/livewire/project/shared/metrics.blade.php and
// app/Traits/HasMetrics.php (Apache-2.0), modified.
//
// A resource's Metrics page (DP-212). Dispatched by handleApplications and handleDatabases (what follows /applications
// or /databases):
//
//   GET /{uuid}/metrics?interval=N    the Configuration frame, and what metrics.blade.php shows: "compose" (an
//                                     application built from a Compose file), "disabled" (its server's metrics are off),
//                                     "not_running", or "ready" with loadData()'s series — the container's CPU and memory
//                                     over N minutes from the Sentinel of its server, read over SSH
//
// The page asks for 'view' (deploy.resource.read), as Coolify's Configuration does. A service has no metrics page.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { withOrg } from "@saas/db/deploy";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { authorizeDeploy } from "./cloud-tokens.js";
import { frameOf } from "./image-scan-pages.js";
import { metricsInterval, serverSettingsContextOf } from "./server-settings.js";
import { loadLogResource } from "../runtime-logs/page.js";
import { rowValue } from "../api-v1/models.js";
import { showResourceMetrics, type ResourceMetrics, type ServerSettingsContext } from "../servers/settings.js";

const UUID_RE = /^[A-Za-z0-9-]{1,255}$/;

export type MetricsResourceKind = "application" | "database";

/** Whether handleResourceMetrics serves the route: …/{uuid}/metrics. */
export const isResourceMetricsRoute = (segments: string[]): boolean => segments.length === 2 && segments[1] === "metrics" && UUID_RE.test(segments[0] ?? "");

/** metrics.blade.php's branches, in its order. */
export type ResourceMetricsState = "compose" | "disabled" | "not_running" | "ready";

export interface ResourceMetricsPage {
  metrics: { state: ResourceMetricsState } & Omit<ResourceMetrics, "serverUuid"> & { serverUuid: string | null };
}

/** The resource as the page reads it: its main server, its build pack and its status. */
export interface MetricsResource {
  kind: MetricsResourceKind;
  uuid: string;
  buildPack: string | null;
  status: string;
  serverUuid: string | null;
}

/**
 * metrics.blade.php: a Compose application first, then the server's metrics, then the container's status; only a
 * "ready" page is read from Sentinel (the view's x-init="$wire.loadData()").
 */
export function metricsState(resource: MetricsResource, isMetricsEnabled: boolean): ResourceMetricsState {
  if (resource.kind === "application" && resource.buildPack === "dockercompose") return "compose";
  if (!isMetricsEnabled) return "disabled";
  if (!resource.status.includes("running")) return "not_running";
  return "ready";
}

/** Project/Shared/Metrics over one resource of the org. */
export async function resourceMetricsPage(ctx: ServerSettingsContext, resource: MetricsResource, interval: number, now = new Date()): Promise<ResourceMetricsPage> {
  const none = { serverUuid: resource.serverUuid, isMetricsEnabled: false, interval, series: null, error: null };
  if (resource.kind === "application" && resource.buildPack === "dockercompose") return { metrics: { state: "compose", ...none } };
  const peek = resource.serverUuid ? await showResourceMetrics(ctx, resource.serverUuid, resource.uuid, interval, false, now) : null;
  if (!peek) return { metrics: { state: "disabled", ...none } };
  const state = metricsState(resource, peek.isMetricsEnabled);
  if (state !== "ready") return { metrics: { state, ...peek } };
  const read = await showResourceMetrics(ctx, peek.serverUuid, resource.uuid, interval, true, now);
  return { metrics: { state, ...(read ?? peek) } };
}

/** The resource with its main server (the destination's), from the runtime Logs page's loader. */
export async function loadMetricsResource(tx: SqlExecutor, kind: MetricsResourceKind, uuid: string): Promise<MetricsResource | null> {
  const r = await loadLogResource(tx, kind, uuid);
  if (!r) return null;
  const buildPack = rowValue(r.row, "build_pack");
  return { kind, uuid: r.uuid, buildPack: typeof buildPack === "string" ? buildPack : null, status: String(rowValue(r.row, "status") ?? ""), serverUuid: r.servers[0]?.uuid ?? null };
}

export interface ResourceMetricsDeps {
  /** The Configuration frame (image-scan-pages.ts' frameOf). */
  frame: (kind: MetricsResourceKind, uuid: string, canWrite: boolean) => Promise<Record<string, unknown> | null>;
  resource: (kind: MetricsResourceKind, uuid: string) => Promise<MetricsResource | null>;
  ctx: ServerSettingsContext;
}

/** Runs fn in one transaction confined to the org; replaceable for tests. */
export type ResourceMetricsRunner = <T>(env: Env, orgId: string, fn: (deps: ResourceMetricsDeps) => Promise<T>) => Promise<T>;

export const runResourceMetricsInOrg: ResourceMetricsRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, (tx) =>
      fn({
        frame: (kind, uuid, canWrite) => frameOf(tx, env, orgId, kind, uuid, canWrite),
        resource: (kind, uuid) => loadMetricsResource(tx, kind, uuid),
        ctx: serverSettingsContextOf(tx, orgId, env),
      }),
    );
  } finally {
    await db.dispose();
  }
};

export async function handleResourceMetrics(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  kind: MetricsResourceKind,
  segments: string[],
  request: Request,
  runner: ResourceMetricsRunner = runResourceMetricsInOrg,
): Promise<Response> {
  if (request.method !== "GET") return methodNotAllowed(requestId);
  const auth = await authorizeDeploy(env, requestId, actor, orgId, false);
  if (!auth.ok) return auth.response;
  const uuid = segments[0]!;
  const interval = metricsInterval(new URL(request.url).searchParams);
  try {
    const page = await runner(env, orgId, async (d) => {
      const frame = await d.frame(kind, uuid, auth.canWrite);
      const resource = frame ? await d.resource(kind, uuid) : null;
      return frame && resource ? { ...frame, ...(await resourceMetricsPage(d.ctx, resource, interval)) } : null;
    });
    if (!page) return errorResponse("not_found", "Not found", 404, requestId);
    return successResponse(page, requestId);
  } catch {
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
