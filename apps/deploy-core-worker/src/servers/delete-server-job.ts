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
// jobs need it. Sentinel is not stopped.
//
// DP-210: with `cloud` (delete_from_provider), the server is deleted at its cloud provider after its resources, as
// DeleteServer does (servers/delete-from-provider.ts): the resources are then deleted from Freeploy only, a transferred
// server's cloud server is left alone, each provider is one step, and a Vultr, DigitalOcean or Hostinger failure ends
// the job before the server's rows go (a Hetzner failure is HetznerDeletionFailed, and the rows still go).
import { deleteApplication, deleteDatabase, deleteServer, findDatabaseByUuid, withOrg } from "@saas/db/deploy";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import type { DeploymentJobDeps, DeploymentSteps } from "../deployments/job.js";
import { runApplicationJob } from "../deployments/application-jobs.js";
import { runResourceJob } from "../deployments/resource-jobs.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { serviceResourcesContext } from "../handlers/service-configuration.js";
import { CLOUD_TOKEN_SQL, cloudDeletionError, cloudDeletionSteps, deletesCloudServer, type CloudDeletion, type CloudDeletionDeps } from "./delete-from-provider.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { serverTransferredAway } from "./connection.js";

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
  /** DP-210: delete_from_provider — the cloud server to delete, with the ids the server had. */
  cloud?: CloudDeletion | null;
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

/** deleteFromCoolifyOnly: DeleteResourceJob's deleteLocalResource() alone, in the given transaction. */
export async function deleteResourceRows(tx: SqlExecutor, orgId: string, secret: string | undefined, r: ServerResource): Promise<boolean> {
  if (r.type === "application") return deleteApplication(tx, r.id);
  if (r.type === "database") {
    const found = await findDatabaseByUuid(tx, r.uuid);
    return found ? deleteDatabase(tx, found.engine, found.id) : false;
  }
  const ctx = serviceResourcesContext(tx, orgId, secret);
  const row = await ctx.configuration.store.find(r.uuid);
  return row ? ctx.deleteService(row.id) : false;
}

/** deleteFromCoolifyOnly, in its own transaction. */
async function deleteRowsOnly(deps: DeploymentJobDeps, orgId: string, r: ServerResource): Promise<void> {
  await inOrg(deps, orgId, (tx) => deleteResourceRows(tx, orgId, deps.secret, r));
}

/** DeleteServer::handle(): the server's resources, its cloud server (DP-210), then its rows. */
export async function runDeleteServerJob(steps: DeploymentSteps, deps: DeploymentJobDeps, params: DeleteServerParams, cloudDeps?: (orgId: string) => CloudDeletionDeps): Promise<DeleteServerResult> {
  const { orgId } = params;
  const failed: string[] = [];
  // Another instance manages the cloud server of a transferred server.
  const transferred = params.cloud
    ? JSON.parse(
        await steps.do("transferred", async () =>
          JSON.stringify(await inOrg(deps, orgId, async (tx) => serverTransferredAway((await tx.execute<{ server_metadata: unknown }>("SELECT server_metadata FROM deploy.servers WHERE id = $1", [params.serverId])).rows[0] ?? { server_metadata: null }))),
        ),
      ) === true
    : false;
  const cloud = transferred ? null : (params.cloud ?? null);
  // A deleted cloud server takes its containers with it.
  const removeFromServer = params.removeFromServer && !deletesCloudServer(cloud);
  for (const [i, resource] of params.resources.entries()) {
    const name = resource.type === "application" ? `application ${resource.id}` : `${resource.type} ${resource.uuid}`;
    // Each resource's steps carry its own name: a Workflow keeps one answer per step name.
    const scoped: DeploymentSteps = { ...steps, do: (step, fn) => steps.do(`resource ${i + 1} (${name}): ${step}`, fn) };
    try {
      if (!removeFromServer) {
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
  if (cloud && deletesCloudServer(cloud)) {
    if (!cloudDeps) throw new Error("Deleting the server from its cloud provider needs the provider's token.");
    for (const step of cloudDeletionSteps(cloud, cloudDeps(orgId))) {
      await steps.do(step.name, async () => {
        try {
          await step.run();
        } catch (e) {
          // The job fails here, before the server's rows go; the message carries no token.
          throw new Error(cloudDeletionError(e));
        }
        return "done";
      });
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

/** DP-210: what the provider steps reach — the org's token (decrypted in the step, never returned), the providers, notifyOrg. */
export function cloudDeletionDeps(env: Env, notifyHetznerFailed: (orgId: string, hetznerServerId: number, errorMessage: string) => Promise<void>): (orgId: string) => CloudDeletionDeps {
  const hyperdrive = env.PLATFORM_DB!;
  return (orgId) => ({
    token: async (provider, tokenId) => {
      const db = createSqlExecutor(hyperdrive);
      try {
        return await withOrg(db, orgId, async (tx) => {
          const row = (await tx.execute<{ token: string }>(CLOUD_TOKEN_SQL, [provider, tokenId === null ? null : String(tokenId)])).rows[0];
          return row ? await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "cloud_provider_tokens.token").decrypt(row.token) : null;
        });
      } finally {
        await db.dispose();
      }
    },
    net: { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) },
    notifyHetznerFailed: (id, message) => notifyHetznerFailed(orgId, id, message),
  });
}

/** DeleteServer::dispatch(…): an instance of the server's Workflow; false where it is not bound. */
/** DP-207: whether DeleteServer can be queued here: the SSH executor and both Workflows are bound. */
export const canDispatchDeleteServer = (env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "DEPLOYMENT_WORKFLOW">): boolean => Boolean(env.SSH_SESSION && env.SERVER_INSTALL_WORKFLOW && env.DEPLOYMENT_WORKFLOW);

export async function dispatchDeleteServer(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "DEPLOYMENT_WORKFLOW">, params: Omit<DeleteServerParams, "kind">, now: Date = new Date()): Promise<boolean> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.DEPLOYMENT_WORKFLOW) return false;
  await env.SERVER_INSTALL_WORKFLOW.create({ id: `delete-server-${params.serverId}-${now.getTime().toString(36)}`, params: { kind: "delete-server", ...params } });
  return true;
}
