// Derived from coollabsio/coolify@91b7e3e:app/Services/CloudflareTunnelService.php, app/Actions/Server/UpdateCloudflared.php,
// app/Livewire/Server/CloudflareTunnel.php (apiCloudflareConfig, replaceDnsAndConfigure, toggleCloudflareTunnels,
// updateCloudflareTunnel, tunnelTokens) and app/Services/Dns/CloudflareDnsProvider.php (createRecordLocked,
// replaceRecordLocked with `proxied`) (Apache-2.0), modified.
//
// DP-327: the rest of the server's Cloudflare Tunnel page. DP-318 ported the setup with a tunnel token; here:
//
// - The setup through a Cloudflare integration token (CloudflareTunnelService::setUp()): the zone of the token that
//   manages the SSH hostname (the token's zones synchronized once when none does), the tunnel `coolify-{server uuid}`
//   found by name or created (`config_src: cloudflare`), its ingress (the hostname to `ssh://localhost:{port}`, then
//   `http_status:404`), the proxied CNAME `{tunnel id}.cfargotunnel.com` created with the ownership comment — or, after
//   the user confirmed it, the conflicting record replaced — and tracked as a managed record that references the
//   server; the server's other managed records released; the tunnel's ids stored. The handler then starts cloudflared
//   with the tunnel token Cloudflare returned (ConfigureCloudflared, DP-318's Workflow): the token is never stored.
// - Disabling (toggleCloudflareTunnels): a managed tunnel is torn down (tearDown(): cloudflared stopped detached, the
//   DNS records released, the tunnel deleted once its connector is gone), else `docker rm -f coolify-cloudflared`.
// - Update Cloudflare Tunnel (UpdateCloudflared): the Compose file's directory found, then the pull and the detached
//   recreate (servers/cloudflared.ts: the Workflow's "cloudflared" instance with `mode: "update"`).
//
// What Coolify does under its per-hostname cache lock is done in steps, as managed-dns/service.ts does: the database is
// read in one transaction, Cloudflare asked outside any, and what it answered written in another.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import {
  addManagedDnsReference,
  deleteManagedDnsRecord,
  deleteManagedDnsReferences,
  dnsHostnameCandidates,
  dnsReferenceIsLive,
  findIntegrationTokenByUuid,
  findManagedDnsRecordByProviderId,
  insertManagedDnsRecord,
  listCloudflareZones,
  listIntegrationTokens,
  listManagedDnsReferences,
  managedDnsRecordProvider,
  syncIntegrationTokenZones,
  updateManagedDnsRecord,
  type DeployDnsTokenZoneRow,
  type DeployManagedDnsRecordRow,
  type DnsResourceKey,
} from "@saas/db/deploy";
import { isObj, type PhpValue } from "@saas/contracts/coolify-api";
import { dataGet, providerSend, type ProviderNetwork, type ProviderResponse } from "../api-v1/cloud-providers.js";
import { fetchCloudflareZones, ProviderConnectionError } from "../integration-tokens/providers.js";
import { capabilitiesOf, decodeJson, syncedMetadata, type Metadata } from "../integration-tokens/service.js";
import { CLOUDFLARE_DNS_MESSAGES, conflictingRecords, createRemoteRecord, deleteRemoteRecord, DnsRecordConflictError, ownershipCommentFor, patchRemoteRecord, type DeletionResult, type RemoteRecord } from "../managed-dns/cloudflare.js";
import { sameAddress } from "../managed-dns/addresses.js";
import { findZones, hostnamesOf } from "../managed-dns/service.js";

export { DnsRecordConflictError };

const API_URL = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 30_000;

/** Coolify's morph class of a server (the managed record's reference). */
export const SERVER_MORPH_CLASS = "App\\Models\\Server";

/** CloudflareTunnelService::DELETE_ATTEMPTS, and the seconds between them. */
export const TUNNEL_DELETE_ATTEMPTS = 5;
export const TUNNEL_DELETE_INTERVAL_SECONDS = 2;

/** missingPermissionMessage() */
const missingPermission = (permission: string): string => `The Cloudflare token needs the ${permission} permission.`;

export const CLOUDFLARE_TUNNEL_MESSAGES = {
  tunnelPermission: missingPermission("Account → Cloudflare Tunnel → Edit"),
  requestFailed: (message: string | null) => `Cloudflare Tunnel request failed${message !== null ? `: ${message}` : "."}`,
  noZone: (token: string, hostname: string) => `No Cloudflare zone of the token ${token} manages ${hostname}.`,
  noAccount: (zone: string) => `Cloudflare returned no account for the zone ${zone}.`,
  noTunnelToken: "Cloudflare returned no tunnel token.",
  /** apiCloudflareConfig()'s validation, with its attribute names (Cloudflare token, SSH hostname). */
  tokenRequired: "The Cloudflare token field is required.",
  hostnameRequired: "The SSH hostname field is required.",
  tokenNotTunnel: "Select a Cloudflare token of this server team with the Cloudflare Tunnel capability.",
  /** replaceDnsAndConfigure() without the conflict it was shown. */
  conflictGone: "The DNS conflict is no longer available. Set up the tunnel again.",
  /** tearDown()'s warnings. */
  tokenGone: (name: string) => `The Cloudflare token of the tunnel no longer exists. Delete the tunnel ${name} in Cloudflare.`,
  noResponse: (name: string) => `Cloudflare did not respond. Delete the tunnel ${name} in Cloudflare.`,
  notDeleted: (name: string) => `Cloudflare could not delete the tunnel ${name}. Delete it in Cloudflare.`,
  deleteForbidden: (name: string) => `${missingPermission("Account → Cloudflare Tunnel → Edit")} Delete the tunnel ${name} in Cloudflare.`,
  recordChanged: (name: string) => `The DNS record ${name} changed outside Freeploy and was left untouched.`,
  recordNotDeleted: (name: string) => `The DNS record ${name} could not be deleted. Delete it in Cloudflare.`,
} as const;

/** CloudflareTunnelService::tunnelName() */
export const tunnelName = (serverUuid: string): string => `coolify-${serverUuid}`;

/** A Cloudflare call failed: the RuntimeException's message (handleError()'s toast). */
export class TunnelApiError extends Error {}

/** What the tunnel's setup and teardown reach out with. */
export interface TunnelApiDeps {
  /** One transaction confined to the org. */
  run<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  orgId: string;
  net: ProviderNetwork;
  /** The integration token column's plain text. */
  decrypt(tx: SqlExecutor, stored: string): Promise<string>;
  /** The instance in the DNS record's ownership comment. */
  instance: string | undefined;
  newUuid(): string;
  now(): Date;
  sleep(seconds: number): Promise<void>;
}

// ── tokens ──────────────────────────────────────────────────────────────────

export interface TunnelToken {
  uuid: string;
  name: string;
}

/** tunnelTokens(): the org's Cloudflare tokens with the tunnel capability, by name; and whether it has any Cloudflare token. */
export async function tunnelTokens(tx: SqlExecutor): Promise<{ tokens: TunnelToken[]; hasCloudflareTokens: boolean }> {
  const cloudflare = (await listIntegrationTokens(tx)).filter((t) => t.provider === "cloudflare");
  const tokens = cloudflare
    .filter((t) => capabilitiesOf(t.capabilities).includes("tunnel"))
    .map((t) => ({ uuid: t.uuid, name: t.name }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { tokens, hasCloudflareTokens: cloudflare.length > 0 };
}

// ── Cloudflare's tunnel API ─────────────────────────────────────────────────

async function send(net: ProviderNetwork, token: string, method: "get" | "post" | "put" | "delete", path: string, data?: Record<string, unknown> | Array<[string, string]>): Promise<ProviderResponse> {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  try {
    return await providerSend(net, {
      method,
      url: `${API_URL}${path}`,
      ...(method === "get" && Array.isArray(data) ? { query: data } : data !== undefined && !Array.isArray(data) ? { json: data } : {}),
      headers,
      timeoutMs: TIMEOUT_MS,
    });
  } catch (e) {
    throw new ProviderConnectionError(e);
  }
}

/** request(): a 403 is the missing tunnel permission; a failure (or `success: false`) Cloudflare's first error. */
async function request(net: ProviderNetwork, token: string, method: "get" | "post" | "put", path: string, data?: Record<string, unknown> | Array<[string, string]>): Promise<ProviderResponse> {
  const response = await send(net, token, method, path, data);
  if (response.status === 403) throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.tunnelPermission);
  if (!response.successful || dataGet(response.json, "success") === false) {
    const message = dataGet(response.json, "errors.0.message");
    throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.requestFailed(typeof message === "string" ? message : null));
  }
  return response;
}

const valuesOf = (v: PhpValue | undefined): PhpValue[] => (Array.isArray(v) ? v : isObj(v) ? v.entries.map(([, x]) => x) : []);

/** findOrCreateTunnel(): the tunnel's id and token, and whether this call created it. */
export async function findOrCreateTunnel(net: ProviderNetwork, token: string, accountId: string, name: string): Promise<{ tunnelId: string; tunnelToken: string; created: boolean }> {
  const listed = await request(net, token, "get", `/accounts/${accountId}/cfd_tunnel`, [
    ["name", name],
    ["is_deleted", "false"],
  ]);
  const existing = valuesOf(dataGet(listed.json, "result")).find((t) => (Array.isArray(t) || isObj(t)) && dataGet(t, "name") === name);
  let tunnelId: PhpValue | undefined;
  let tunnelToken: PhpValue | undefined;
  let created: boolean;
  const existingId = existing === undefined ? undefined : dataGet(existing, "id");
  if (typeof existingId === "string") {
    tunnelId = existingId;
    tunnelToken = dataGet((await request(net, token, "get", `/accounts/${accountId}/cfd_tunnel/${existingId}/token`)).json, "result");
    created = false;
  } else {
    const response = await request(net, token, "post", `/accounts/${accountId}/cfd_tunnel`, { name, config_src: "cloudflare" });
    tunnelId = dataGet(response.json, "result.id");
    tunnelToken = dataGet(response.json, "result.token");
    created = true;
  }
  if (typeof tunnelId !== "string" || typeof tunnelToken !== "string" || tunnelToken === "") throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.noTunnelToken);
  return { tunnelId, tunnelToken, created };
}

/** The tunnel's ingress: the hostname to the server's SSH port, everything else 404. */
export const tunnelIngress = (hostname: string, port: number | string) => ({
  config: {
    ingress: [{ hostname, service: `ssh://localhost:${port}` }, { service: "http_status:404" }],
  },
});

/** deleteUntrackedTunnel(): best effort, the original error matters more. */
async function deleteUntrackedTunnel(net: ProviderNetwork, token: string, accountId: string, tunnelId: string): Promise<void> {
  try {
    await send(net, token, "delete", `/accounts/${accountId}/cfd_tunnel/${tunnelId}`);
  } catch {
    // A re-run reuses the tunnel by name anyway.
  }
}

/**
 * deleteStoppedTunnel(): the connections removed, then the tunnel deleted, up to five times two seconds apart (a
 * connector that is still stopping keeps the delete failing until it disconnects). Null, or the user's warning.
 */
export async function deleteStoppedTunnel(net: ProviderNetwork, sleep: (seconds: number) => Promise<void>, token: string, accountId: string, tunnelId: string, name: string): Promise<string | null> {
  const path = `/accounts/${accountId}/cfd_tunnel/${tunnelId}`;
  try {
    for (let attempt = 1; attempt <= TUNNEL_DELETE_ATTEMPTS; attempt++) {
      await send(net, token, "delete", `${path}/connections`);
      const response = await send(net, token, "delete", path);
      if (response.successful || response.status === 404) return null;
      if (response.status === 403) return CLOUDFLARE_TUNNEL_MESSAGES.deleteForbidden(name);
      if (attempt < TUNNEL_DELETE_ATTEMPTS) await sleep(TUNNEL_DELETE_INTERVAL_SECONDS);
    }
  } catch {
    return CLOUDFLARE_TUNNEL_MESSAGES.noResponse(name);
  }
  return CLOUDFLARE_TUNNEL_MESSAGES.notDeleted(name);
}

// ── set up ──────────────────────────────────────────────────────────────────

export interface TunnelServer {
  id: string | number;
  uuid: string;
  port: number | string;
}

/** A DNS record the user agreed to replace: the provider id and the content the conflict reported. */
export interface ConfirmedConflict {
  recordId: string;
  current: string;
}

interface Zone extends DeployDnsTokenZoneRow {
  account_id: string | null;
}

async function zonesOfToken(tx: SqlExecutor, tokenId: string | number, hostname: string): Promise<Zone | null> {
  const zone = findZones(await listCloudflareZones(tx), hostname).find((z) => String(z.integration_token_id) === String(tokenId));
  if (!zone) return null;
  const r = await tx.execute<{ account_id: string | null }>("SELECT account_id FROM deploy.dns_provider_zones WHERE id = $1", [zone.id]);
  return { ...zone, account_id: r.rows[0]?.account_id ?? null };
}

/** The managed records that reference the server (all but `except`), in id order. */
async function serverRecords(tx: SqlExecutor, serverId: string | number, except: string | null): Promise<DeployManagedDnsRecordRow[]> {
  const r = await tx.execute<DeployManagedDnsRecordRow>(
    `SELECT r.id, r.uuid, r.integration_token_id, r.dns_provider_zone_id, r.provider_record_id, r.type, r.name, r.content, r.owned, NULL::text AS token_uuid
       FROM deploy.managed_dns_records r
      WHERE ($3::text IS NULL OR r.name <> $3::text)
        AND EXISTS (SELECT 1 FROM deploy.managed_dns_record_references f WHERE f.managed_dns_record_id = r.id AND f.resource_type = $1 AND f.resource_id = $2)
      ORDER BY r.id`,
    [SERVER_MORPH_CLASS, serverId, except],
  );
  return r.rows;
}

/** trackExistingRecord(): a new row is never owned; an owned row whose comment no longer matches loses its ownership. */
async function trackRecord(deps: TunnelApiDeps, tx: SqlExecutor, zone: Zone, remote: RemoteRecord, hostname: string, content: string, key: DnsResourceKey): Promise<void> {
  const existing = await findManagedDnsRecordByProviderId(tx, zone.id, remote.id);
  const values = { integrationTokenId: zone.integration_token_id, type: "CNAME", name: hostname, content };
  const record = existing
    ? await updateManagedDnsRecord(tx, existing.id, { ...values, owned: Boolean(existing.owned) && remote.comment === ownershipCommentFor(deps.instance, existing.uuid) })
    : await insertManagedDnsRecord(tx, deps.orgId, deps.newUuid(), { ...values, zoneId: zone.id, providerRecordId: remote.id, owned: false });
  await addManagedDnsReference(tx, deps.orgId, record.id, key);
}

/**
 * createRecord() / replaceRecord() of the tunnel's proxied CNAME, the record referencing the server. A conflict that
 * was not confirmed throws DnsRecordConflictError.
 */
async function pointHostname(deps: TunnelApiDeps, token: string, zone: Zone, hostname: string, target: string, key: DnsResourceKey, confirmed: ConfirmedConflict | null): Promise<void> {
  const remotes = await conflictingRecords(deps.net, token, zone.provider_zone_id, hostname, "CNAME");
  if (confirmed !== null) {
    // replaceRecordLocked() with proxied: the record still the one the conflict reported.
    if (remotes.length > 1) throw new TunnelApiError(CLOUDFLARE_DNS_MESSAGES.several(hostname));
    const remote = remotes[0];
    if (!remote || remote.id === "" || remote.id !== confirmed.recordId || !sameAddress(remote.content, confirmed.current) || remote.name !== hostname) {
      throw new TunnelApiError(CLOUDFLARE_DNS_MESSAGES.conflictGone);
    }
    const changes: Record<string, string | boolean> = { content: target };
    if (remote.type !== "CNAME") changes.type = "CNAME";
    changes.proxied = true;
    await patchRemoteRecord(deps.net, token, zone.provider_zone_id, remote.id, changes);
    await deps.run((tx) => trackRecord(deps, tx, zone, remote, hostname, target, key));
    return;
  }
  const matching = remotes.find((r) => r.type === "CNAME" && sameAddress(r.content, target));
  if (matching) {
    if (matching.id === "") throw new TunnelApiError(CLOUDFLARE_DNS_MESSAGES.notChecked);
    await deps.run((tx) => trackRecord(deps, tx, zone, matching, hostname, target, key));
    return;
  }
  if (remotes.length > 1) throw new TunnelApiError(CLOUDFLARE_DNS_MESSAGES.several(hostname));
  if (remotes.length === 1) throw new DnsRecordConflictError(remotes[0]!.id, remotes[0]!.content, target);
  const uuid = deps.newUuid();
  const providerRecordId = await createRemoteRecord(deps.net, token, zone.provider_zone_id, { type: "CNAME", name: hostname, content: target, proxied: true, comment: ownershipCommentFor(deps.instance, uuid) });
  await deps.run(async (tx) => {
    const record = await insertManagedDnsRecord(tx, deps.orgId, uuid, { integrationTokenId: zone.integration_token_id, zoneId: zone.id, providerRecordId, type: "CNAME", name: hostname, content: target, owned: true });
    await addManagedDnsReference(tx, deps.orgId, record.id, key);
  });
}

/**
 * CloudflareTunnelService::setUp() up to ConfigureCloudflared: the tunnel's token for cloudflared (never stored). The
 * caller checked the server and the token; `tokenUuid` is one of tunnelTokens().
 */
export async function setUpTunnel(deps: TunnelApiDeps, server: TunnelServer, tokenUuid: string, hostname: string, confirmed: ConfirmedConflict | null): Promise<{ tunnelToken: string; tunnelId: string }> {
  const loaded = await deps.run(async (tx) => {
    const row = await findIntegrationTokenByUuid(tx, tokenUuid);
    if (!row) return null;
    return { row, secret: await deps.decrypt(tx, row.token), zone: await zonesOfToken(tx, row.id, hostname) };
  });
  if (!loaded) throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.tokenNotTunnel);
  const { row, secret } = loaded;
  let zone = loaded.zone;
  if (zone === null) {
    // zoneFor(): the token's zones synchronized once.
    const zones = await fetchCloudflareZones(deps.net, secret);
    zone = await deps.run(async (tx) => {
      const metadata = decodeJson(row.metadata);
      await syncIntegrationTokenZones(tx, deps.orgId, row.id, zones, deps.newUuid, JSON.stringify(syncedMetadata(metadata !== null && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Metadata) : null, deps.now())));
      return zonesOfToken(tx, row.id, hostname);
    });
  }
  if (zone === null) throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.noZone(row.name, hostname));
  const accountId = zone.account_id;
  if (accountId === null || accountId.trim() === "") throw new TunnelApiError(CLOUDFLARE_TUNNEL_MESSAGES.noAccount(zone.name));

  const { tunnelId, tunnelToken, created } = await findOrCreateTunnel(deps.net, secret, accountId, tunnelName(server.uuid));
  const key: DnsResourceKey = [SERVER_MORPH_CLASS, server.id];
  try {
    await request(deps.net, secret, "put", `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, tunnelIngress(hostname, server.port));
    await pointHostname(deps, secret, zone, hostname, `${tunnelId}.cfargotunnel.com`, key, confirmed);
  } catch (e) {
    // Freeploy does not track the tunnel yet, so a tunnel this run created would stay in Cloudflare.
    if (created) await deleteUntrackedTunnel(deps.net, secret, accountId, tunnelId);
    throw e;
  }
  await releaseServerRecords(deps, server.id, hostname);
  // Saved before cloudflared starts, so disabling the tunnel can clean up even when cloudflared does not become healthy.
  await deps.run((tx) =>
    tx.execute(
      `UPDATE deploy.server_settings SET cloudflare_tunnel_id = $2, cloudflare_tunnel_account_id = $3, cloudflare_tunnel_integration_token_id = $4, updated_at = date_trunc('second', timezone('UTC', now()))
        WHERE server_id = $1`,
      [server.id, tunnelId, accountId, row.id],
    ),
  );
  return { tunnelToken, tunnelId };
}

// ── tear down ───────────────────────────────────────────────────────────────

/** A pending deletion at Cloudflare. */
interface Pending {
  record: DeployManagedDnsRecordRow;
  zoneId: string;
  token: string;
}

/**
 * releaseDnsRecords() with ManagedDnsRecordCleanup::release($record, [server], true): a record another live resource
 * references, or that a resource of the org still uses by its hostname, only loses the server's reference; a record
 * Freeploy did not create is forgotten; an owned one is deleted at Cloudflare while it did not change. The warnings.
 */
export async function releaseServerRecords(deps: TunnelApiDeps, serverId: string | number, except: string | null = null): Promise<string[]> {
  const key: DnsResourceKey = [SERVER_MORPH_CLASS, serverId];
  const planned = await deps.run(async (tx) => {
    const out: Array<Pending | null> = [];
    for (const record of await serverRecords(tx, serverId, except)) {
      const others = (await listManagedDnsReferences(tx, record.id)).filter((f) => !(f.resource_type === key[0] && String(f.resource_id) === String(key[1])));
      let live = false;
      for (const reference of others) if (await dnsReferenceIsLive(tx, [reference.resource_type, reference.resource_id])) live = true;
      const users = (await dnsHostnameCandidates(tx, record.name)).filter((u) => hostnamesOf(u).includes(record.name));
      if (live || users.length > 0) {
        for (const user of users) await addManagedDnsReference(tx, deps.orgId, record.id, [user.morph, user.id]);
        await deleteManagedDnsReferences(tx, record.id, [key]);
        out.push(null);
        continue;
      }
      if (!record.owned) {
        await deleteManagedDnsRecord(tx, record.id);
        out.push(null);
        continue;
      }
      const provider = await managedDnsRecordProvider(tx, record.id);
      out.push(provider ? { record, zoneId: provider.provider_zone_id, token: await deps.decrypt(tx, provider.token_secret) } : { record, zoneId: "", token: "" });
    }
    return out;
  });
  const warnings: string[] = [];
  const forget: Array<string | number> = [];
  for (const p of planned) {
    if (p === null) continue;
    let result: DeletionResult;
    try {
      result = p.token === "" ? "failed" : await deleteRemoteRecord(deps.net, p.token, p.zoneId, { ...p.record, comment: ownershipCommentFor(deps.instance, p.record.uuid) });
    } catch {
      result = "failed";
    }
    if (result !== "failed") forget.push(p.record.id);
    if (result === "changed_externally") warnings.push(CLOUDFLARE_TUNNEL_MESSAGES.recordChanged(p.record.name));
    else if (result === "failed" || result === "busy") warnings.push(CLOUDFLARE_TUNNEL_MESSAGES.recordNotDeleted(p.record.name));
  }
  if (forget.length > 0) {
    await deps.run(async (tx) => {
      for (const id of forget) await deleteManagedDnsRecord(tx, id);
    });
  }
  return warnings;
}

/** tearDown()'s detached stop: Freeploy usually reaches the server through this tunnel, so the session ends first. */
export const CLOUDFLARED_DETACHED_STOP = "nohup setsid sh -c 'sleep 2; docker rm -f coolify-cloudflared' > /dev/null 2>&1 < /dev/null &";

/** toggleCloudflareTunnels()'s stop of a tunnel configured by hand (remote_process, throwError false, 10 seconds). */
export const CLOUDFLARED_REMOVE = "docker rm -f coolify-cloudflared";

export interface TunnelSettings {
  serverId: string | number;
  serverUuid: string;
  tunnelId: string;
  accountId: string | null;
  tokenId: string | number | null;
}

/**
 * CloudflareTunnelService::tearDown() of a managed tunnel (the caller checked it is not transferred away): cloudflared
 * stopped detached (`stop`, which never throws), the DNS records released, the tunnel deleted, the ids forgotten. Never
 * throws for Cloudflare; the user's warnings.
 */
export async function tearDownTunnel(deps: TunnelApiDeps, s: TunnelSettings, stop: () => Promise<void>): Promise<string[]> {
  const name = tunnelName(s.serverUuid);
  const token = await deps.run(async (tx) => {
    if (s.tokenId === null) return null;
    const r = await tx.execute<{ provider: string; token: string }>("SELECT provider, token FROM deploy.integration_tokens WHERE id = $1", [s.tokenId]);
    const row = r.rows[0];
    return row ? deps.decrypt(tx, row.token) : null;
  });
  await stop();
  const warnings = [...(await releaseServerRecords(deps, s.serverId))];
  if (token === null) warnings.push(CLOUDFLARE_TUNNEL_MESSAGES.tokenGone(name));
  else {
    const warning = await deleteStoppedTunnel(deps.net, deps.sleep, token, s.accountId ?? "", s.tunnelId, name);
    if (warning !== null) warnings.push(warning);
  }
  await deps.run((tx) =>
    tx.execute(
      `UPDATE deploy.server_settings SET cloudflare_tunnel_id = NULL, cloudflare_tunnel_account_id = NULL, cloudflare_tunnel_integration_token_id = NULL, updated_at = date_trunc('second', timezone('UTC', now()))
        WHERE server_id = $1`,
      [s.serverId],
    ),
  );
  return warnings;
}
