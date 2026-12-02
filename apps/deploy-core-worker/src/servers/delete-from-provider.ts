// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/DeleteServer.php (handle's provider part,
// deleteFromHetznerById, deleteFromVultrById, deleteFromDigitalOceanById, deleteFromHostingerById) and
// app/Services/{HetznerService,VultrService,DigitalOceanService,HostingerService}.php (deleteServer, deleteInstance,
// deleteDroplet, getVirtualMachine, disableAutoRenewal) (Apache-2.0), modified.
//
// DP-210: deleting a server at its cloud provider, as DeleteServer does after the server's resources: Hetzner, then
// Vultr, DigitalOcean and Hostinger (whose VPS is not deleted: its auto-renewal is turned off, so Hostinger deletes it
// at the end of the paid period). The org's token is the server's (`cloud_provider_token_id`, of the same provider),
// else the org's first of that provider. A Hetzner failure is logged and sent as HetznerDeletionFailed, and the server
// is still deleted; Vultr, DigitalOcean and Hostinger failures (and a missing token) end the job, so the server stays.
// The requests go through DP-90's provider clients (api-v1/cloud-providers.ts) with their retries. No token is logged,
// thrown or returned.
import { at, CloudProviderApiError, digitalOceanClient, hetznerClient, hostingerClient, vultrClient, type ProviderClient, type ProviderNetwork } from "../api-v1/cloud-providers.js";
import { phpCastString } from "../api-v1/cloud-providers.js";
import { rawurlencode } from "../deployments/php.js";
import { remove_iip } from "../helpers/remote-process.js";

export type CloudProviderName = "hetzner" | "vultr" | "digitalocean" | "hostinger";

/** DeleteServer::dispatch()'s cloud arguments: what to delete, and the ids the server had. */
export interface CloudDeletion {
  hetzner: boolean;
  vultr: boolean;
  digitalocean: boolean;
  hostinger: boolean;
  hetznerServerId: number | null;
  vultrInstanceId: string | null;
  digitalOceanDropletId: number | null;
  hostingerVirtualMachineId: number | null;
  cloudProviderTokenId: string | number | null;
}

export interface CloudDeletionDeps {
  /** The token's value: the one with this id and provider, else the org's first of the provider; null when none. */
  token(provider: CloudProviderName, tokenId: string | number | null): Promise<string | null>;
  net: ProviderNetwork;
  /** HetznerDeletionFailed to the org. */
  notifyHetznerFailed(hetznerServerId: number, errorMessage: string): Promise<void>;
}

/** Coolify's messages. */
export const CLOUD_DELETION_MESSAGES = {
  noToken: (name: string) => `No ${name} token found for the server team.`,
  noSubscription: "The Hostinger VPS has no subscription.",
} as const;

/** $e->getMessage() of what a provider service throws. */
const messageOf = (e: unknown): string => (e instanceof CloudProviderApiError ? e.fullMessage() : e instanceof Error ? e.message : String(e));

/** Whether DeleteServer deletes a cloud server (and so deletes the resources from Freeploy only). */
export const deletesCloudServer = (c: CloudDeletion | null | undefined): boolean => Boolean(c && (c.hetzner || c.vultr || c.digitalocean || c.hostinger));

async function clientOf(deps: CloudDeletionDeps, provider: CloudProviderName, tokenId: string | number | null): Promise<ProviderClient | null> {
  const token = await deps.token(provider, tokenId);
  if (token === null) return null;
  if (provider === "hetzner") return hetznerClient(deps.net, token);
  if (provider === "vultr") return vultrClient(deps.net, token);
  if (provider === "digitalocean") return digitalOceanClient(deps.net, token);
  return hostingerClient(deps.net, token);
}

/** deleteFromHetznerById(): never throws. */
export async function deleteFromHetzner(deps: CloudDeletionDeps, id: number, tokenId: string | number | null): Promise<void> {
  try {
    const client = await clientOf(deps, "hetzner", tokenId);
    if (!client) return;
    await client.request("delete", `/servers/${id}`);
  } catch (e) {
    const message = messageOf(e);
    console.error(`Failed to delete server from Hetzner (hetzner_server_id ${id}): ${remove_iip(message)}`);
    await deps.notifyHetznerFailed(id, remove_iip(message));
  }
}

/** deleteFromVultrById(): throws. */
export async function deleteFromVultr(deps: CloudDeletionDeps, id: string, tokenId: string | number | null): Promise<void> {
  const client = await clientOf(deps, "vultr", tokenId);
  if (!client) throw new Error(CLOUD_DELETION_MESSAGES.noToken("Vultr"));
  await client.request("delete", `/instances/${rawurlencode(id)}`);
}

/** deleteFromDigitalOceanById(): throws. */
export async function deleteFromDigitalOcean(deps: CloudDeletionDeps, id: number, tokenId: string | number | null): Promise<void> {
  const client = await clientOf(deps, "digitalocean", tokenId);
  if (!client) throw new Error(CLOUD_DELETION_MESSAGES.noToken("DigitalOcean"));
  await client.request("delete", `/droplets/${id}`);
}

/** deleteFromHostingerById(): the VPS's subscription without auto-renewal; throws. */
export async function deleteFromHostinger(deps: CloudDeletionDeps, id: number, tokenId: string | number | null): Promise<void> {
  const client = await clientOf(deps, "hostinger", tokenId);
  if (!client) throw new Error(CLOUD_DELETION_MESSAGES.noToken("Hostinger"));
  const vm = await client.request("get", `/api/vps/v1/virtual-machines/${id}`);
  const subscription = at(vm, "subscription_id");
  const subscriptionId = subscription === undefined || subscription === null ? null : phpCastString(subscription);
  if (!subscriptionId) throw new Error(CLOUD_DELETION_MESSAGES.noSubscription);
  await client.request("delete", `/api/billing/v1/subscriptions/${subscriptionId}/auto-renewal/disable`);
}

/** The provider steps of DeleteServer::handle(), in Coolify's order: each that is asked for and has an id. */
export function cloudDeletionSteps(c: CloudDeletion, deps: CloudDeletionDeps): Array<{ name: string; run: () => Promise<void> }> {
  const steps: Array<{ name: string; run: () => Promise<void> }> = [];
  if (c.hetzner && c.hetznerServerId) steps.push({ name: "delete from hetzner", run: () => deleteFromHetzner(deps, c.hetznerServerId!, c.cloudProviderTokenId) });
  if (c.vultr && c.vultrInstanceId) steps.push({ name: "delete from vultr", run: () => deleteFromVultr(deps, c.vultrInstanceId!, c.cloudProviderTokenId) });
  if (c.digitalocean && c.digitalOceanDropletId) steps.push({ name: "delete from digitalocean", run: () => deleteFromDigitalOcean(deps, c.digitalOceanDropletId!, c.cloudProviderTokenId) });
  if (c.hostinger && c.hostingerVirtualMachineId) steps.push({ name: "delete from hostinger", run: () => deleteFromHostinger(deps, c.hostingerVirtualMachineId!, c.cloudProviderTokenId) });
  return steps;
}

/**
 * The CloudProviderToken lookup of deleteFrom*ById(): the server's token when it is of the provider, else the org's
 * first of the provider (Eloquent's first(): by id); its value decrypted. Null when there is none.
 */
export const CLOUD_TOKEN_SQL =
  "SELECT token FROM deploy.cloud_provider_tokens WHERE provider = $1 ORDER BY COALESCE(id::text = $2::text, false) DESC, id LIMIT 1";

/** Freeploy's error message for a provider step that failed (it ends the job). */
export const cloudDeletionError = (e: unknown): string => remove_iip(messageOf(e));
