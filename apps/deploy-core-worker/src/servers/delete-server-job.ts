// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/DeleteServer.php (handle, deleteResources) and
// app/Http/Controllers/Api/ServersController.php (delete_server: the dispatch after a forced delete) (Apache-2.0),
// modified.
//
// DP-169: DeleteServer for a server that still has resources (the API's `?force=true`). Each primary resource of the
// server — its applications, databases and services — goes through DeleteResourceJob one after the other
// (dockerCleanup false; with `remove_resources_from_server` false, deleteFromCoolifyOnly: only its rows), then the
// server's rows go, but only when every resource went: a resource that could not be deleted keeps the server, so no
// resource is left without one. It is a "delete-server" instance of the server's Workflow (SERVER_INSTALL_WORKFLOW);
// each resource's DeleteResourceJob runs as the deployment Workflow's runs it (deployments/application-jobs.ts,
// deployments/resource-jobs.ts), its steps named after the resource so that two resources never share a step.
//
// Departures: Coolify soft-deletes the server before it queues the job, so it is gone from every list at once; here
// the server stays until the job ends, because Freeploy's SSH lookups skip a soft-deleted server and the resources'
// jobs need it. Sentinel is not stopped (Freeploy starts no Sentinel), and the cloud server is not deleted (the API
// keeps its 501 for delete_from_provider).
import { deleteApplication, deleteDatabase, deleteServer, findDatabaseByUuid, withOrg } from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import type { DeploymentJobDeps, DeploymentSteps } from "../deployments/job.js";
import { runApplicationJob } from "../deployments/application-jobs.js";
import { runResourceJob } from "../deployments/resource-jobs.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { serviceResourcesContext } from "../handlers/service-configuration.js";

/** One primary resource of the server, as the API found it. */
export type ServerResource = { type: "application"; id: string; name: string } | { type: "database"; uuid: string; name: string } | { type: "service"; uuid: string; name: string };

export interface DeleteServerParams {
  kind: "delete-server";
  orgId: string;
  serverId: string;
  /** primaryResources() when the delete was asked for. */
  resources: ServerResource[];
  /** remove_resources_from_server: false deletes the resources from Freeploy only. */
  removeFromServer: boolean;
}

export interface DeleteServerResult {
  deleted: boolean;
  failed: string[];
}

async function inOrg<T>(deps: DeploymentJobDeps, orgId: string, fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const db = deps.db();
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
}

/** deleteFromCoolifyOnly: DeleteResourceJob's deleteLocalResource() alone. */
async function deleteRowsOnly(deps: DeploymentJobDeps, orgId: string, r: ServerResource): Promise<void> {
  await inOrg(deps, orgId, async (tx) => {
    if (r.type === "application") return deleteApplication(tx, r.id);
    if (r.type === "database") {
      const found = await findDatabaseByUuid(tx, r.uuid);
      return found ? deleteDatabase(tx, found.engine, found.id) : false;
    }
    const ctx = serviceResourcesContext(tx, orgId, deps.secret);
    const row = await ctx.configuration.store.find(r.uuid);
    return row ? ctx.deleteService(row.id) : false;
  });
}

/** DeleteServer::handle() for a server with resources. */
export async function runDeleteServerJob(steps: DeploymentSteps, deps: DeploymentJobDeps, params: DeleteServerParams): Promise<DeleteServerResult> {
  const { orgId } = params;
  const failed: string[] = [];
  for (const [i, resource] of params.resources.entries()) {
    const name = resource.type === "application" ? `application ${resource.id}` : `${resource.type} ${resource.uuid}`;
    // Each resource's steps carry its own name: a Workflow keeps one answer per step name.
    const scoped: DeploymentSteps = { ...steps, do: (step, fn) => steps.do(`resource ${i + 1} (${name}): ${step}`, fn) };
    try {
      if (!params.removeFromServer) {
        await scoped.do("delete rows", async () => (await deleteRowsOnly(deps, orgId, resource), "deleted"));
      } else if (resource.type === "application") {
        await runApplicationJob(scoped, deps, { orgId, job: "delete", applicationId: resource.id, dockerCleanup: false });
      } else {
        await runResourceJob(scoped, deps, { orgId, resource: resource.type, job: "delete", uuid: resource.uuid, dockerCleanup: false, ...(resource.type === "service" ? { pullLatestImages: false } : {}) } as Parameters<typeof runResourceJob>[2]);
      }
    } catch (e) {
      // "Failed to delete a resource of a deleted server"
      console.error(`Failed to delete a resource of a deleted server (${name}): ${e instanceof Error ? e.message : String(e)}`);
      failed.push(resource.name);
    }
  }
  // The server stays when a resource could not be deleted, so no resource is left without a server.
  if (failed.length) return { deleted: false, failed };
  const deleted = await steps.do("delete server", async () =>
    JSON.stringify(
      await inOrg(deps, orgId, async (tx) => {
        await tx.execute("DELETE FROM deploy.additional_destinations WHERE server_id = $1", [params.serverId]);
        return deleteServer(tx, params.serverId);
      }),
    ),
  );
  return { deleted: JSON.parse(deleted) === true, failed };
}

/** What the server's Workflow reaches for the job: a deployment job's dependencies. */
export function deleteServerDeps(env: Env): DeploymentJobDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("Deleting a server's resources needs SSH_SESSION.");
  return {
    db: () => createSqlExecutor(hyperdrive),
    executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid),
    secret: env.DEPLOY_ENCRYPTION_KEY,
    // A cancelled deployment's queue moves on: the next deployment's Workflow.
    dispatch: async (params) => void (await env.DEPLOYMENT_WORKFLOW?.create({ id: params.deploymentUuid, params })),
  };
}

/** DeleteServer::dispatch(…): an instance of the server's Workflow; false where it is not bound. */
export async function dispatchDeleteServer(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "DEPLOYMENT_WORKFLOW">, params: Omit<DeleteServerParams, "kind">, now: Date = new Date()): Promise<boolean> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.DEPLOYMENT_WORKFLOW) return false;
  await env.SERVER_INSTALL_WORKFLOW.create({ id: `delete-server-${params.serverId}-${now.getTime().toString(36)}`, params: { kind: "delete-server", ...params } });
  return true;
}
