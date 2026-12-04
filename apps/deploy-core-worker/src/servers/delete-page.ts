// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/Delete.php (delete, deletesCloudServer, removeSshKey,
// render), resources/views/livewire/server/delete.blade.php and app/Models/Server.php (primaryResources,
// additionalApplications, detachAdditionalApplications) (Apache-2.0), modified.
//
// DP-227: the console's server Delete page with its options, over what the API already runs: the checkboxes of
// render() (Delete all resources, remove the containers from the server, remove the SSH key, delete at Hetzner, Vultr,
// DigitalOcean or Hostinger), and delete() with the selected ones — AuthorizedKeys::remove() over the SSH executor
// (DP-150), detachAdditionalApplications() (DP-207), DeleteServer (DP-169) with the cloud server (DP-210), or a
// transferred server's archive (DP-210's deleteArchive()). What needs the SSH executor or the Workflows is refused
// with a 501 before anything changes.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import { deleteServer as deleteServerRows } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { rowsOf } from "../api-v1/context.js";
import { rowValue } from "../api-v1/models.js";
import { definedResources, primaryResources, type Resource } from "../api-v1/servers.js";
import { detachAdditionalApplications } from "../applications/additional-server-stop.js";
import { remove_iip } from "../helpers/remote-process.js";
import { canRunOn, removeServerAuthorizedKey } from "./authorized-keys.js";
import { removeSshKeyAudited, sshKeyRemovedContext, type AuditRecorder } from "../audit/action-lines.js";
import { canDispatchDeleteServer, deleteResourceRows, dispatchDeleteServer, type ServerResource } from "./delete-server-job.js";
import { serverRemoteOf } from "./remote.js";
import { isTransferredAway } from "./service.js";

/** Delete's public booleans: the checkboxes' ids. */
export const DELETE_PAGE_OPTIONS = [
  "delete_from_hetzner",
  "delete_from_vultr",
  "delete_from_digitalocean",
  "delete_from_hostinger",
  "force_delete_resources",
  "remove_resources_from_server",
  "remove_ssh_key",
] as const;
export type DeletePageOption = (typeof DELETE_PAGE_OPTIONS)[number];

/** Coolify's words. */
export const DELETE_PAGE_MESSAGES = {
  coolifyHost: "The Freeploy host server cannot be deleted.",
  hasResources: 'Server has defined resources. Please delete them first or select "Delete all resources".',
  sshKeyResources: "Delete the resources of the server first, then delete the server and remove the SSH key.",
  sshKeyFailed: (error: string) => `The SSH key was not removed from the server, so the server was not deleted. Clear the option to delete the server without removing the key.\n\nError: ${error}`,
  /** Freeploy's: the SSH executor or the Workflows are not bound here. */
  sshKeyUnavailable: "Removing the SSH key from the server needs the SSH executor, which is not available yet.",
  stopAdditionalUnavailable: "Stopping the containers of the applications on the server needs the SSH executor, which is not available yet.",
  deleteServerUnavailable: "Deleting the server's resources or its cloud server needs the SSH executor and the server's Workflow, which are not available yet.",
} as const;

export interface DeleteCheckbox {
  id: DeletePageOption;
  label: string;
  defaultWarning: string;
  /** $this->{$id}: remove_resources_from_server starts checked. */
  checked: boolean;
}

export interface DeletePage {
  checkboxes: DeleteCheckbox[];
  /** $resourcesToDelete->pluck('name') */
  resourcesToDelete: string[];
  /** $detachedApplications: each name and its main server's name. */
  detachedApplications: Array<{ name: string; serverName: string | null }>;
  isCoolifyHost: boolean;
}

interface ServerFacts {
  id: string | number;
  uuid: string;
  ip: string;
  transferred: boolean;
  forceDisabled: boolean;
  hetznerServerId: number | null;
  vultrInstanceId: string | null;
  digitalOceanDropletId: number | null;
  hostingerVirtualMachineId: number | null;
  cloudProviderTokenId: string | null;
}

const filled = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === "" || v === "0");
const numberOrNull = (v: unknown): number | null => (filled(v) ? Number(v) : null);

async function facts(tx: SqlExecutor, uuid: string): Promise<ServerFacts | null> {
  const r = await tx.execute<Record<string, unknown>>(
    `SELECT s.id, s.uuid, s.ip, s.server_metadata, s.hetzner_server_id, s.vultr_instance_id, s.digitalocean_droplet_id,
            s.hostinger_virtual_machine_id, s.cloud_provider_token_id, ss.force_disabled
       FROM deploy.servers s LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
      WHERE s.uuid = $1 AND s.deleted_at IS NULL`,
    [uuid],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: row.id as string | number,
    uuid: String(row.uuid),
    ip: String(row.ip ?? ""),
    transferred: isTransferredAway({ server_metadata: row.server_metadata }),
    forceDisabled: row.force_disabled === true,
    hetznerServerId: numberOrNull(row.hetzner_server_id),
    vultrInstanceId: filled(row.vultr_instance_id) ? String(row.vultr_instance_id) : null,
    digitalOceanDropletId: numberOrNull(row.digitalocean_droplet_id),
    hostingerVirtualMachineId: numberOrNull(row.hostinger_virtual_machine_id),
    cloudProviderTokenId: row.cloud_provider_token_id === null || row.cloud_provider_token_id === undefined ? null : String(row.cloud_provider_token_id),
  };
}

/** additionalApplications(): those that use the server as an additional destination and not as their main one. */
async function additionalApplications(tx: SqlExecutor, serverId: string | number, primaryIds: string[]): Promise<Array<{ id: string; name: string; serverName: string | null }>> {
  const r = await tx.execute<{ id: string | number; name: string; server_name: string | null }>(
    `SELECT a.id, a.name, s.name AS server_name
       FROM deploy.applications a
       LEFT JOIN deploy.standalone_dockers sd ON sd.id = a.destination_id
       LEFT JOIN deploy.servers s ON s.id = sd.server_id AND s.deleted_at IS NULL
      WHERE a.deleted_at IS NULL AND a.id IN (SELECT application_id FROM deploy.additional_destinations WHERE server_id = $1)
        AND NOT (a.id = ANY($2::bigint[]))
      ORDER BY a.id`,
    [serverId, primaryIds],
  );
  return r.rows.map((row) => ({ id: String(row.id), name: row.name, serverName: row.server_name }));
}

const resourceName = (r: Resource): string => String(rowValue(r.row, "name") ?? "");
const primaryIdsOf = (resources: Resource[]): string[] => resources.filter((r) => r.kind === "application").map((r) => String(rowValue(r.row, "id")));

/** A primary resource as DeleteServer's job names it. */
function serverResourceOf(r: Resource): ServerResource {
  const name = resourceName(r);
  return r.kind === "application" ? { type: "application", id: String(rowValue(r.row, "id")), name } : { type: r.kind as "database" | "service", uuid: String(rowValue(r.row, "uuid")), name };
}

/** Delete::render(): the checkboxes and the lists of the page. Null when the server is not the org's. */
export async function deletePage(tx: SqlExecutor, uuid: string): Promise<DeletePage | null> {
  const s = await facts(tx, uuid);
  if (!s) return null;
  const rows = rowsOf(tx);
  const server = (await rows("servers", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0]!;
  const resources = await primaryResources(rows, server);
  const detached = await additionalApplications(tx, s.id, primaryIdsOf(resources));
  const checkboxes: DeleteCheckbox[] = [];
  const box = (id: DeletePageOption, label: string, defaultWarning: string) => checkboxes.push({ id, label, defaultWarning, checked: id === "remove_resources_from_server" });
  if (resources.length > 0 && !s.transferred) {
    box("force_delete_resources", `Delete all resources (${resources.length} total): ${resources.map(resourceName).join(", ")}`, "Server cannot be deleted while it has resources.");
    box(
      "remove_resources_from_server",
      "Also remove the containers, volumes, and files of these resources from the server",
      "The resources are deleted only from Freeploy. Their containers, volumes, and files stay on the server and keep running.",
    );
  }
  const canDeleteFromProvider = !s.transferred;
  if (canDeleteFromProvider && (await definedResources(rows, server)).length === 0 && canRunOn({ ip: s.ip, transferredAway: s.transferred, forceDisabled: s.forceDisabled })) {
    box("remove_ssh_key", "Remove the public key of this server's SSH key from ~/.ssh/authorized_keys on the server", "The public key stays on the server, so this SSH key can still log in.");
  }
  if (canDeleteFromProvider && s.hetznerServerId !== null) box("delete_from_hetzner", "Also delete server from Hetzner Cloud", "The actual server on Hetzner Cloud will NOT be deleted.");
  if (canDeleteFromProvider && s.vultrInstanceId !== null) box("delete_from_vultr", "Also delete server from Vultr", "The actual server on Vultr will NOT be deleted.");
  if (canDeleteFromProvider && s.digitalOceanDropletId !== null) box("delete_from_digitalocean", "Also delete droplet from DigitalOcean", "The actual droplet on DigitalOcean will NOT be deleted.");
  if (canDeleteFromProvider && s.hostingerVirtualMachineId !== null) {
    box("delete_from_hostinger", "Also delete VPS from Hostinger (at the end of the paid period)", "The VPS on Hostinger will NOT be deleted, and Hostinger will keep billing for it.");
  }
  return {
    checkboxes,
    resourcesToDelete: resources.map(resourceName),
    detachedApplications: detached.map((a) => ({ name: a.name, serverName: a.serverName })),
    isCoolifyHost: Number(s.id) === 0,
  };
}

/** What delete() answers: the server is gone (redirectRoute('server.index')), or the toast that stopped it. */
export type DeleteOutcome = { deleted: true } | { deleted: false; status: 422 | 501; message: string };

const refused = (message: string, status: 422 | 501 = 422): DeleteOutcome => ({ deleted: false, status, message });

/**
 * Delete::delete($password, $selectedActions): the selected options (none selected keeps the defaults: only
 * remove_resources_from_server), a transferred server's forced ones, Coolify's refusals in its order, then the SSH
 * key, the additional destinations and DeleteServer. Null when the server is not the org's.
 */
export async function deleteFromPage(
  tx: SqlExecutor,
  orgId: string,
  env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "DEPLOYMENT_WORKFLOW" | "DEPLOY_ENCRYPTION_KEY">,
  uuid: string,
  selectedActions: readonly string[],
  /** DP-340: removeSshKey()'s `ui.server.ssh_key_removed` lines. */
  record?: AuditRecorder,
): Promise<DeleteOutcome | null> {
  const s = await facts(tx, uuid);
  if (!s) return null;
  const o: Record<DeletePageOption, boolean> = {
    delete_from_hetzner: false,
    delete_from_vultr: false,
    delete_from_digitalocean: false,
    delete_from_hostinger: false,
    force_delete_resources: false,
    remove_resources_from_server: true,
    remove_ssh_key: false,
  };
  if (selectedActions.length > 0) for (const id of DELETE_PAGE_OPTIONS) o[id] = selectedActions.includes(id);
  // Another instance manages a transferred server: only this instance's records go.
  if (s.transferred) {
    Object.assign(o, { delete_from_hetzner: false, delete_from_vultr: false, delete_from_digitalocean: false, delete_from_hostinger: false, force_delete_resources: true, remove_resources_from_server: false, remove_ssh_key: false });
  }
  if (Number(s.id) === 0) return refused(DELETE_PAGE_MESSAGES.coolifyHost);
  const rows = rowsOf(tx);
  const server = (await rows("servers", "t.deleted_at IS NULL AND t.uuid = $1", [uuid]))[0]!;
  const resources = await primaryResources(rows, server);
  if (resources.length > 0 && !o.force_delete_resources) return refused(DELETE_PAGE_MESSAGES.hasResources);
  const deletesCloudServer = o.delete_from_hetzner || o.delete_from_vultr || o.delete_from_digitalocean || o.delete_from_hostinger;
  const removeKey = o.remove_ssh_key && !deletesCloudServer;
  if (removeKey && (await definedResources(rows, server)).length > 0) return refused(DELETE_PAGE_MESSAGES.sshKeyResources);
  const detached = await additionalApplications(tx, s.id, primaryIdsOf(resources));
  const remoteOf = serverRemoteOf(tx, orgId, env);
  const queues = !s.transferred && (resources.length > 0 || deletesCloudServer);
  // Freeploy's: what cannot run here is refused before anything changes.
  if (removeKey && !remoteOf) return refused(DELETE_PAGE_MESSAGES.sshKeyUnavailable, 501);
  if (detached.length > 0 && o.remove_resources_from_server && !remoteOf) return refused(DELETE_PAGE_MESSAGES.stopAdditionalUnavailable, 501);
  if (queues && !canDispatchDeleteServer(env)) return refused(DELETE_PAGE_MESSAGES.deleteServerUnavailable, 501);

  if (removeKey) {
    // removeSshKey(): the key goes before the server's rows, while the connection still works.
    const remote = await remoteOf!(s.id);
    if (remote) {
      const context = await sshKeyRemovedContext(tx, s.id);
      try {
        await removeSshKeyAudited("ui.server.ssh_key_removed", context, record, () => removeServerAuthorizedKey(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, remote, s.id));
      } catch (e) {
        return refused(DELETE_PAGE_MESSAGES.sshKeyFailed(remove_iip(e instanceof Error ? e.message : String(e))));
      }
    }
  }
  if (s.transferred) {
    // ServerTransferClaimer::deleteArchive(): each resource's rows (deleteFromCoolifyOnly), then the server's.
    for (const r of resources) await deleteResourceRows(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverResourceOf(r));
    await tx.execute("DELETE FROM deploy.additional_destinations WHERE server_id = $1", [s.id]);
    await deleteServerRows(tx, s.id);
    return { deleted: true };
  }
  // detachAdditionalApplications(stopContainers: $this->remove_resources_from_server)
  if (detached.length > 0) await detachAdditionalApplications(tx, s.id, detached.map((a) => a.id), o.remove_resources_from_server ? remoteOf : null);
  if (queues) {
    // DeleteServer::dispatch(): the resources, the cloud server, then the rows (servers/delete-server-job.ts).
    await dispatchDeleteServer(env, {
      orgId,
      serverId: String(s.id),
      removeFromServer: o.remove_resources_from_server,
      resources: resources.map(serverResourceOf),
      cloud: deletesCloudServer
        ? {
            hetzner: o.delete_from_hetzner,
            vultr: o.delete_from_vultr,
            digitalocean: o.delete_from_digitalocean,
            hostinger: o.delete_from_hostinger,
            hetznerServerId: s.hetznerServerId,
            vultrInstanceId: s.vultrInstanceId,
            digitalOceanDropletId: s.digitalOceanDropletId,
            hostingerVirtualMachineId: s.hostingerVirtualMachineId,
            cloudProviderTokenId: s.cloudProviderTokenId,
          }
        : null,
    });
    return { deleted: true };
  }
  // A server without resources and no cloud server: DeleteServer has only the rows to delete.
  await tx.execute("DELETE FROM deploy.additional_destinations WHERE server_id = $1", [s.id]);
  await deleteServerRows(tx, s.id);
  return { deleted: true };
}
