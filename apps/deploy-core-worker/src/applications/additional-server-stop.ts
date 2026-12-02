// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (detachAdditionalApplications) and
// app/Actions/Application/StopApplicationOneServer.php (Apache-2.0), modified.
//
// DP-207: the applications that use a server only as an additional destination, when that server is deleted: their
// containers there stopped and removed (StopApplicationOneServer, inline over the request's SSH executor, as Coolify
// runs it in the request), then their pivots to that server deleted. They keep running on their other servers. A stop
// that fails is only logged by Coolify; the pivots go all the same.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { findDeploymentApplicationById, findDeploymentServer } from "@saas/db/deploy";
import type { ServerRemoteOf } from "../servers/remote.js";
import { stopApplicationOneServer, type InstantRemote } from "./stop.js";

/**
 * StopApplicationOneServer::run($application, $server) over a request's SSH executor. Answers the error, or null; null
 * also when the application or the server is not the org's.
 */
export async function stopApplicationOnServer(tx: SqlExecutor, remoteOf: ServerRemoteOf, applicationId: string | number, serverId: string | number): Promise<string | null> {
  const application = await findDeploymentApplicationById(tx, applicationId);
  const server = await findDeploymentServer(tx, serverId, null);
  if (!application || !server) return null;
  const remote = await remoteOf(serverId);
  if (!remote) return null;
  const instant: InstantRemote = (commands, throwError = true) => remote.run(commands, throwError);
  return stopApplicationOneServer(instant, application, server);
}

/**
 * Server::detachAdditionalApplications($stopContainers): with a ServerRemoteOf, each application's containers on the server
 * are stopped first; then the application's pivots to the server are deleted.
 */
export async function detachAdditionalApplications(tx: SqlExecutor, serverId: string | number, applicationIds: ReadonlyArray<string | number>, remoteOf: ServerRemoteOf | null): Promise<void> {
  if (remoteOf) {
    for (const applicationId of applicationIds) {
      try {
        await stopApplicationOnServer(tx, remoteOf, applicationId, serverId);
      } catch {
        // "Could not stop the containers of an application on a deleted server." — logged by Coolify, nothing else.
      }
    }
  }
  if (applicationIds.length === 0) return;
  await tx.execute("DELETE FROM deploy.additional_destinations WHERE server_id = $1 AND application_id = ANY($2::bigint[])", [serverId, applicationIds.map(String)]);
}
