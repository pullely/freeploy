// Derived from coollabsio/coolify@91b7e3e:app/Actions/Database/{StartDatabaseProxy,StopDatabaseProxy}.php (a
// ServiceDatabase: its databaseType(), the service's network, the container `<name>-<service uuid>`) and
// app/Models/ServiceDatabase.php (databaseType) (Apache-2.0), modified.
//
// DP-250: the TCP proxy of a service's public database. StartDatabaseProxy of a ServiceDatabase is the standalone
// database's proxy (databases/proxy-plan.ts) with three differences: the port comes from databaseType() (an image
// Coolify does not know throws "Unsupported database type" before anything runs), the network is the service's uuid,
// and the upstream is the part's container `<name>-<service uuid>`. A port that is taken makes the part private again
// (isNonTransientError()); any other failure throws. StopDatabaseProxy removes `<uuid>-proxy`.
import { phpTrim } from "../deployments/php.js";
import type { DeploymentExecutor } from "../deployments/engine.js";
import { instantRemote, RemoteCommandError } from "../databases/content-files.js";
import { serviceDatabaseType } from "../databases/backup-job.js";
import { buildProxyPlan, isNonTransientProxyError, networkIpv6Command, proxyStopCommand, serviceDatabaseInternalPort, type ProxyPlan } from "../databases/proxy-plan.js";

/** What StartDatabaseProxy reads of a ServiceDatabase and its service. */
export interface ServiceDatabaseProxyTarget {
  /** The part's uuid (the proxy's name and directory). */
  uuid: string;
  /** The part's name (its Compose service). */
  name: string;
  image: string | null;
  customType: string | null;
  publicPort: number | null;
  publicPortTimeout: number | null;
  /** The service's uuid: its network, and the suffix of the part's container. */
  serviceUuid: string;
}

/** StartDatabaseProxy's message when a taken port made the database private (its ContainerRestarted). */
export const serviceDatabaseProxyDisabled = (name: string, error: string): string => `TCP Proxy for ${name} database has been disabled due to error: ${error}`;

/** StartDatabaseProxy::handle() of a ServiceDatabase: the plan, once the network's IPv6 is known. Throws for an unknown type. */
export function serviceDatabaseProxyPlan(target: ServiceDatabaseProxyTarget, ipv6Enabled: boolean): ProxyPlan {
  const port = serviceDatabaseInternalPort(serviceDatabaseType(target.image, target.customType));
  return buildProxyPlan({
    upstream: { host: `${target.name}-${target.serviceUuid}`, port },
    uuid: target.uuid,
    network: target.serviceUuid,
    publicPort: target.publicPort ?? 0,
    publicPortTimeout: target.publicPortTimeout,
    enableSsl: false,
    ipv6Enabled,
  });
}

/**
 * StartDatabaseProxy::handle() of a ServiceDatabase over the service's server. `setPrivate` is
 * `$database->update(['is_public' => false])`. Answers the ContainerRestarted message when the port was taken, else null.
 */
export async function startServiceDatabaseProxy(executor: DeploymentExecutor, target: ServiceDatabaseProxyTarget, setPrivate: () => Promise<void>): Promise<string | null> {
  // The match() on the type runs before anything is asked of the server.
  serviceDatabaseInternalPort(serviceDatabaseType(target.image, target.customType));
  const ipv6 = phpTrim((await instantRemote(executor, [networkIpv6Command(target.serviceUuid)], false)) ?? "") === "true";
  const plan = serviceDatabaseProxyPlan(target, ipv6);
  try {
    await instantRemote(executor, plan.commands);
  } catch (e) {
    if (!(e instanceof RemoteCommandError) || !isNonTransientProxyError(e.message)) throw e;
    await setPrivate();
    return serviceDatabaseProxyDisabled(target.name, e.message);
  }
  return null;
}

/** StopDatabaseProxy::handle() of a ServiceDatabase. */
export async function stopServiceDatabaseProxy(executor: DeploymentExecutor, uuid: string): Promise<void> {
  await instantRemote(executor, [proxyStopCommand(uuid)]);
}
