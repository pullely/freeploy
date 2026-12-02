// Derived from coollabsio/coolify@91b7e3e:app/Traits/HasMaintenancePage.php (syncMaintenancePage),
// app/Models/{Application,Service}.php (maintenanceServers), app/Jobs/ApplicationDeploymentJob.php (post_deployment),
// app/Actions/Service/StartService.php (handle) and app/Jobs/DeleteResourceJob.php (handle) (Apache-2.0), modified.
//
// DP-226: syncMaintenancePage() where Coolify calls it besides the Maintenance page (DP-209): after a deployment of no
// preview, when a service starts and once a resource is deleted. Each is Coolify's "domains can change" refresh of
// the proxy's maintenance routes on every functional server of the resource, and each only logs its failure: none of
// them fails what it follows. The work is DP-209's setupMaintenancePages() (proxy-files.ts) over the server's SshSession.
import { listApplicationMaintenanceServers, listServiceMaintenanceServers, resourceMaintenanceEnabled, withOrg, type DeployMaintenanceServerRow } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import type { ExecutorFetch } from "../executor.js";
import { isFunctionalServer } from "../applications/config-subpages.js";
import { sqlServerSsh } from "./connection-sql.js";
import { proxyDepsOf, proxyFilesDepsOf } from "./proxy-sql.js";
import { syncMaintenancePage } from "./proxy-files.js";

export type MaintenanceResourceKind = "application" | "service";

/**
 * $resource->is_maintenance_enabled ? $resource->maintenanceServers() : null — the servers whose maintenance routes
 * follow the resource, or null when its maintenance mode is off (or it is not the org's).
 */
export async function maintenanceServersIfEnabled(tx: SqlExecutor, kind: MaintenanceResourceKind, id: string | number): Promise<DeployMaintenanceServerRow[] | null> {
  if ((await resourceMaintenanceEnabled(tx, kind, id)) !== true) return null;
  return kind === "application" ? listApplicationMaintenanceServers(tx, id) : listServiceMaintenanceServers(tx, id);
}

/**
 * syncMaintenancePage($servers): setupMaintenancePages() on each functional one, over its SshSession. Throws what the
 * first failing server threw, as Coolify's loop does.
 */
export async function syncMaintenancePageOn(tx: SqlExecutor, orgId: string, secret: string | undefined, fetcherOf: (serverUuid: string) => ExecutorFetch, servers: readonly DeployMaintenanceServerRow[]): Promise<void> {
  const ssh = sqlServerSsh(tx, orgId, secret, fetcherOf);
  await syncMaintenancePage(
    servers.map((s) => ({
      functional: isFunctionalServer(s),
      deps: async () => {
        const deps = await proxyDepsOf(ssh(s.id), tx, s.id);
        return deps ? proxyFilesDepsOf(deps, tx, s.id) : null;
      },
    })),
  );
}

/**
 * DeleteResourceJob's `$this->resource->syncMaintenancePage($maintenanceServers)` once the rows are gone, in a
 * transaction of its own: the deleted resource's route goes. A failure is only logged by Coolify ("Maintenance page
 * cleanup failed while deleting resource."), so nothing is thrown.
 */
export async function syncAfterDelete(deps: { db(): TransactionalSqlExecutor & { dispose(): Promise<void> }; secret: string | undefined; executorFetch(serverUuid: string): ExecutorFetch }, orgId: string, servers: readonly DeployMaintenanceServerRow[] | null): Promise<void> {
  if (!servers || servers.length === 0) return;
  const db = deps.db();
  try {
    await withOrg(db, orgId, (tx) => syncMaintenancePageOn(tx, orgId, deps.secret, (uuid) => deps.executorFetch(uuid), servers));
  } catch {
    // Log::warning() only.
  } finally {
    await db.dispose();
  }
}

/**
 * `if ($resource->is_maintenance_enabled) { try { $resource->syncMaintenancePage(); } catch { Log::warning } }`: what
 * a deployment and a service start do. Answers the failure's message (Coolify logs it), or null.
 */
export async function syncMaintenancePageIfEnabled(tx: SqlExecutor, orgId: string, secret: string | undefined, fetcherOf: (serverUuid: string) => ExecutorFetch, kind: MaintenanceResourceKind, id: string | number): Promise<string | null> {
  try {
    const servers = await maintenanceServersIfEnabled(tx, kind, id);
    if (servers) await syncMaintenancePageOn(tx, orgId, secret, fetcherOf, servers);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
