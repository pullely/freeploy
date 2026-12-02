// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ValidateNewCloudServerJob.php and app/Models/Server.php
// (refreshCloudProviderState, refreshHetznerState, refreshVultrState, refreshDigitalOceanState, refreshHostingerState,
// persistProviderState, backfillPlaceholderIp, hasPlaceholderIp, canBeValidated), app/Services/{HetznerService,
// VultrService,DigitalOceanService,HostingerService}.php (getServer, getInstance, getPublicIp, getDroplet,
// getPublicIpAddress, getVirtualMachine) (Apache-2.0), modified.
//
// ValidateNewCloudServerJob (DP-160): a server Coolify just created at a cloud provider is validated once the provider
// says it runs, has its address and accepts SSH — every 30 seconds, 40 times at most, then "Validate it manually." in
// its validation logs. It runs as a "cloud" instance of the server's Workflow (SERVER_INSTALL_WORKFLOW): each attempt one
// step, the 30 seconds a Workflow sleep. When the server is ready, ValidateAndInstallServerJob runs in the step
// (validateServer() with flow "job" and the installation, which starts its own instance of the Workflow, as DP-126/128's
// API validation does). The provider's token is decrypted only for the request, never stored in the Workflow's state.
import type { SqlExecutor, SqlRow } from "@saas/db/hyperdrive";
import { forgetSshHostKey } from "@saas/db/deploy";
import type { Env } from "../env.js";
import { at, blank, CloudProviderApiError, digitalOceanClient, hetznerClient, hostingerClient, vultrClient, type ProviderClient, type ProviderNetwork } from "../api-v1/cloud-providers.js";
import { dropletPublicIp, encodeRaw, hetznerServerIpv6, phpString, vultrPublicIp } from "../api-v1/cloud-servers.js";
import { publicIpOf } from "../api-v1/hostinger-servers.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { serverTransferredAway, validateConnection } from "./connection.js";
import { serverSshOf, validateServerInOrg } from "./connection-sql.js";
import { normalizeServerIp } from "./ip.js";
import { isFunctional } from "./service.js";

/** ValidateNewCloudServerJob::MAX_ATTEMPTS and RETRY_DELAY_SECONDS */
export const VALIDATE_NEW_CLOUD_SERVER = { maxAttempts: 40, retryDelaySeconds: 30 } as const;

export const CLOUD_VALIDATE_MESSAGES = {
  gaveUp: `The server did not start or accept SSH connections within ${(VALIDATE_NEW_CLOUD_SERVER.maxAttempts * VALIDATE_NEW_CLOUD_SERVER.retryDelaySeconds) / 60} minutes after it was created. Validate it manually.`,
} as const;

/** Server::PLACEHOLDER_IPS */
const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];
/** Server::isPlaceholderIp() */
export const isPlaceholderIp = (ip: string | null | undefined): boolean => ip === null || ip === undefined || ip.trim() === "" || PLACEHOLDER_IPS.includes(ip);

/** The server as the job reads it: the provider's ids and statuses, its token, and what isFunctional() reads. */
export interface CloudServerRow extends SqlRow {
  id: string | number;
  uuid: string;
  ip: string | null;
  server_metadata: unknown;
  is_validating: boolean | null;
  hetzner_server_id: string | number | null;
  hetzner_server_status: string | null;
  vultr_instance_id: string | null;
  vultr_instance_status: string | null;
  digitalocean_droplet_id: string | number | null;
  digitalocean_droplet_status: string | null;
  hostinger_virtual_machine_id: string | number | null;
  hostinger_virtual_machine_status: string | null;
  is_reachable: boolean | null;
  is_usable: boolean | null;
  force_disabled: boolean | null;
  token_provider: string | null;
  /** The token's ciphertext. */
  token_secret: string | null;
}

const STATUS_COLUMN = { hetzner: "hetzner_server_status", vultr: "vultr_instance_status", digitalocean: "digitalocean_droplet_status", hostinger: "hostinger_virtual_machine_status" } as const;
type Provider = keyof typeof STATUS_COLUMN;

export async function loadCloudServer(tx: SqlExecutor, serverId: string | number): Promise<CloudServerRow | null> {
  const r = await tx.execute<CloudServerRow>(
    `SELECT s.id, s.uuid, s.ip, s.server_metadata, s.is_validating, s.hetzner_server_id, s.hetzner_server_status, s.vultr_instance_id,
            s.vultr_instance_status, s.digitalocean_droplet_id, s.digitalocean_droplet_status, s.hostinger_virtual_machine_id,
            s.hostinger_virtual_machine_status, ss.is_reachable, ss.is_usable, ss.force_disabled,
            t.provider AS token_provider, t.token AS token_secret
       FROM deploy.servers s
       LEFT JOIN deploy.server_settings ss ON ss.server_id = s.id
       LEFT JOIN deploy.cloud_provider_tokens t ON t.id = s.cloud_provider_token_id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/** What one attempt reads and writes. */
export interface CloudValidateStore {
  load(): Promise<CloudServerRow | null>;
  /** persistProviderState(): the status column, by a query update. */
  saveStatus(column: (typeof STATUS_COLUMN)[Provider], status: string | null): Promise<void>;
  /** backfillPlaceholderIp()'s query update: true when the address was a placeholder and is now `ip`. */
  backfillIp(ip: string): Promise<boolean>;
  /** The provider's API for the server's token. */
  client(provider: Provider, row: CloudServerRow): Promise<ProviderClient>;
  /** $server->validateConnection()['uptime'] */
  connects(): Promise<boolean>;
  /** ValidateAndInstallServerJob::dispatch($server) */
  validateAndInstall(): Promise<void>;
  /** The validation logs of the job that gave up. */
  giveUp(message: string): Promise<void>;
}

const statusOf = (v: unknown): string | null => (v === null || v === undefined ? null : phpString(v as never));

/** backfillPlaceholderIp($ip) */
async function backfillPlaceholderIp(store: CloudValidateStore, row: CloudServerRow, ip: string | null): Promise<void> {
  if (serverTransferredAway(row)) return;
  const normalized = ip === null || ip.trim() === "" ? null : normalizeServerIp(ip);
  if (isPlaceholderIp(normalized)) return;
  await store.backfillIp(normalized!);
}

/** refreshCloudProviderState(): the provider's status of the server (and its address when it still had a placeholder). */
export async function refreshCloudProviderState(store: CloudValidateStore, row: CloudServerRow): Promise<string | null> {
  const provider = row.token_provider as Provider | null;
  if (provider === "hetzner") {
    if (!row.hetzner_server_id) return null;
    if (serverTransferredAway(row)) return row.hetzner_server_status;
    const server = at(await (await store.client("hetzner", row)).request("get", `/servers/${Number(row.hetzner_server_id)}`), "server") ?? [];
    const status = statusOf(at(server, "status") ?? null);
    const ip = at(at(at(server, "public_net"), "ipv4"), "ip") ?? null;
    if (row.hetzner_server_status !== status) await store.saveStatus("hetzner_server_status", status);
    await backfillPlaceholderIp(store, row, ip !== null && ip !== undefined ? phpString(ip) : hetznerServerIpv6(at(at(at(server, "public_net"), "ipv6"), "ip")));
    return status;
  }
  if (provider === "vultr") {
    if (!row.vultr_instance_id) return null;
    if (serverTransferredAway(row)) return row.vultr_instance_status;
    let instance;
    try {
      instance = at(await (await store.client("vultr", row)).request("get", `/instances/${encodeRaw(row.vultr_instance_id)}`), "instance") ?? [];
    } catch (e) {
      if (!(e instanceof CloudProviderApiError && e.status === 404)) throw e;
      if (row.vultr_instance_status !== "deleted") await store.saveStatus("vultr_instance_status", "deleted");
      return "deleted";
    }
    const status = at(instance, "power_status") === "stopped" ? "stopped" : statusOf(at(instance, "status") ?? null);
    if (row.vultr_instance_status !== status) await store.saveStatus("vultr_instance_status", status);
    await backfillPlaceholderIp(store, row, vultrPublicIp(instance, false, true));
    return status;
  }
  if (provider === "digitalocean") {
    if (!row.digitalocean_droplet_id) return null;
    if (serverTransferredAway(row)) return row.digitalocean_droplet_status;
    let droplet;
    try {
      droplet = at(await (await store.client("digitalocean", row)).request("get", `/droplets/${Number(row.digitalocean_droplet_id)}`), "droplet") ?? [];
    } catch (e) {
      if (!(e instanceof CloudProviderApiError && e.status === 404)) throw e;
      await store.saveStatus("digitalocean_droplet_status", "deleted");
      return "deleted";
    }
    if (blank(droplet)) return row.digitalocean_droplet_status;
    const status = statusOf(at(droplet, "status") ?? null);
    await store.saveStatus("digitalocean_droplet_status", status);
    await backfillPlaceholderIp(store, row, dropletPublicIp(droplet, true, true));
    return status;
  }
  if (provider === "hostinger") {
    if (!row.hostinger_virtual_machine_id) return null;
    if (serverTransferredAway(row)) return row.hostinger_virtual_machine_status;
    const vm = await (await store.client("hostinger", row)).request("get", `/api/vps/v1/virtual-machines/${Number(row.hostinger_virtual_machine_id)}`);
    if (blank(vm)) return row.hostinger_virtual_machine_status;
    const status = statusOf(at(vm, "state") ?? null);
    await store.saveStatus("hostinger_virtual_machine_status", status);
    await backfillPlaceholderIp(store, row, publicIpOf(vm));
    return status;
  }
  return null;
}

/**
 * ValidateNewCloudServerJob::handle() for one attempt: nothing for a server that is gone, transferred away, being
 * validated or already functional ("done"); ValidateAndInstallServerJob once the provider says it runs, it has a real
 * address and SSH works ("done"); else "wait" — or, at the last attempt, the validation logs say to validate by hand.
 */
export async function validateNewCloudServerAttempt(store: CloudValidateStore, attempt: number): Promise<"done" | "wait"> {
  const row = await store.load();
  if (!row) return "done";
  const functional = isFunctional({ ip: row.ip ?? "", is_reachable: row.is_reachable === true, is_usable: row.is_usable === true, force_disabled: row.force_disabled === true } as Parameters<typeof isFunctional>[0]);
  if (serverTransferredAway(row) || row.is_validating === true || functional) return "done";
  if (await isReady(store, row)) {
    await store.validateAndInstall();
    return "done";
  }
  if (attempt >= VALIDATE_NEW_CLOUD_SERVER.maxAttempts) {
    await store.giveUp(CLOUD_VALIDATE_MESSAGES.gaveUp);
    return "done";
  }
  return "wait";
}

async function isReady(store: CloudValidateStore, row: CloudServerRow): Promise<boolean> {
  let status: string | null;
  try {
    status = await refreshCloudProviderState(store, row);
  } catch {
    return false;
  }
  if (status !== "running" && status !== "active") return false;
  // hasPlaceholderIp() of the address the refresh may have filled in.
  const fresh = await store.load();
  if (!fresh || isPlaceholderIp(fresh.ip)) return false;
  try {
    return await store.connects();
  } catch {
    return false;
  }
}

/** The steps of a "cloud" instance: one step an attempt, a sleep between. */
export interface CloudValidateSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

export async function runCloudValidateJob(steps: CloudValidateSteps, attempt: (n: number) => Promise<"done" | "wait">): Promise<void> {
  for (let n = 1; n <= VALIDATE_NEW_CLOUD_SERVER.maxAttempts; n++) {
    if ((await steps.do(`attempt ${n}`, () => attempt(n))) === "done") return;
    await steps.sleep(`wait ${n}`, VALIDATE_NEW_CLOUD_SERVER.retryDelaySeconds);
  }
}

const PROVIDER_NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

/** The job's store over one org's rows (`tx`: each statement its own transaction in the Workflow). */
export function sqlCloudValidateStore(
  tx: SqlExecutor,
  orgId: string,
  env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY" | "SERVER_INSTALL_WORKFLOW">,
  serverId: string | number,
  providers: ProviderNetwork = PROVIDER_NETWORK,
): CloudValidateStore {
  return {
    load: () => loadCloudServer(tx, serverId),
    saveStatus: async (column, status) => {
      await tx.execute(`UPDATE deploy.servers SET "${column}" = $2 WHERE id = $1`, [serverId, status]);
    },
    backfillIp: async (ip) => {
      const r = await tx.execute(`UPDATE deploy.servers SET ip = $2 WHERE id = $1 AND (ip IS NULL OR ip = '' OR ip = ANY($3::text[])) RETURNING id`, [serverId, ip, PLACEHOLDER_IPS]);
      if (r.rows.length === 0) return false;
      // The query update skips the saved hook, which forgets the host key of the old address.
      await forgetSshHostKey(tx, serverId);
      return true;
    },
    client: async (provider, row) => {
      const token = await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "cloud_provider_tokens.token").decrypt(row.token_secret ?? "");
      if (provider === "hetzner") return hetznerClient(providers, token);
      if (provider === "vultr") return vultrClient(providers, token);
      if (provider === "digitalocean") return digitalOceanClient(providers, token);
      return hostingerClient(providers, token);
    },
    connects: async () => {
      const ssh = await serverSshOf(tx, orgId, env)?.(serverId);
      return ssh ? (await validateConnection(ssh)).uptime : false;
    },
    validateAndInstall: async () => {
      await validateServerInOrg(tx, orgId, env, serverId, "job", true);
    },
    giveUp: async (message) => {
      await tx.execute("UPDATE deploy.servers SET validation_logs = $2 WHERE id = $1", [serverId, message]);
    },
  };
}

export { cloudValidateInstanceId, cloudValidationDispatcherOf, type CloudValidateParams } from "./cloud-validate-dispatch.js";
