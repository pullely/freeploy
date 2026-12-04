// Freeploy's own (DP-308): Coolify has no counterpart. The Hetzner requests are made as DP-210's deleteFromHetzner()
// (servers/delete-from-provider.ts) makes them: DP-90's Hetzner client (api-v1/cloud-providers.ts), the server's
// token or else the org's first Hetzner token (CLOUD_TOKEN_SQL), decrypted for the request only.
//
// Power cycle: a server that accepts SSH connections but never answers (DP-291's handshake deadline; found on prod: a
// 1 GB server out of memory) cannot be rebooted over SSH. For a server created through the Hetzner integration
// (hetzner_server_id), POST /servers/{id}/actions/reset at Hetzner cuts its power and starts it again, as the Reset
// button of Hetzner's console does. Data on disk is kept; what was in memory is lost. Guarded like Delete server
// (deploy.resource.write) and confirmed in the console; the request's audit line is `ui.server.power_cycled`.
import type { SqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { CloudProviderApiError, hetznerClient, RateLimitError, type ProviderNetwork } from "../api-v1/cloud-providers.js";
import { columnCipher } from "../handlers/cloud-tokens.js";
import { remove_iip } from "../helpers/remote-process.js";
import { CLOUD_TOKEN_SQL } from "./delete-from-provider.js";
import { isTransferredAway } from "./service.js";

export const POWER_CYCLE_MESSAGES = {
  notHetzner: "Power cycle is available only for servers created through the Hetzner integration.",
  transferred: "This server was transferred to another Freeploy instance and cannot be power cycled here.",
  noToken: "No Hetzner token found for the server team.",
  started: "Hetzner is power cycling the server. It restarts in about a minute; then validate the connection again.",
  failed: (reason: string) => `Hetzner did not power cycle the server: ${reason}`,
} as const;

export type PowerCycleOutcome = { ok: true; message: string } | { ok: false; status: 422; message: string };

/** The server as the power cycle reads it. */
export interface PowerCycleTarget {
  hetznerServerId: number | null;
  cloudProviderTokenId: string | null;
  transferred: boolean;
}

export interface PowerCycleDeps {
  /** The org's server by uuid; null when it is not the org's (or deleted). */
  load(uuid: string): Promise<PowerCycleTarget | null>;
  /** The Hetzner token's value: the server's, else the org's first; null when there is none. */
  token(tokenId: string | null): Promise<string | null>;
  net: ProviderNetwork;
}

/** What a failed request says: the provider's safe message (no token, no address). */
const reasonOf = (e: unknown): string =>
  e instanceof CloudProviderApiError ? e.safeMessage() : e instanceof RateLimitError ? e.message : remove_iip(e instanceof Error ? e.message : String(e));

/** POST /servers/{id}/actions/reset at Hetzner. Null when the server is not the org's. */
export async function powerCycleServer(deps: PowerCycleDeps, uuid: string): Promise<PowerCycleOutcome | null> {
  const server = await deps.load(uuid);
  if (!server) return null;
  if (server.transferred) return { ok: false, status: 422, message: POWER_CYCLE_MESSAGES.transferred };
  if (!server.hetznerServerId) return { ok: false, status: 422, message: POWER_CYCLE_MESSAGES.notHetzner };
  const token = await deps.token(server.cloudProviderTokenId);
  if (token === null) return { ok: false, status: 422, message: POWER_CYCLE_MESSAGES.noToken };
  try {
    // An action without parameters: an empty JSON object as its body.
    await hetznerClient(deps.net, token).request("post", `/servers/${server.hetznerServerId}/actions/reset`, {});
  } catch (e) {
    const reason = reasonOf(e);
    console.error(`Failed to power cycle the server at Hetzner (hetzner_server_id ${server.hetznerServerId}): ${reason}`);
    return { ok: false, status: 422, message: POWER_CYCLE_MESSAGES.failed(reason) };
  }
  return { ok: true, message: POWER_CYCLE_MESSAGES.started };
}

const PROVIDER_NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

const filled = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === "" || v === "0");

/** The power cycle over one org's transaction. */
export function sqlPowerCycleDeps(tx: SqlExecutor, orgId: string, env: Pick<Env, "DEPLOY_ENCRYPTION_KEY">, net: ProviderNetwork = PROVIDER_NETWORK): PowerCycleDeps {
  return {
    load: async (uuid) => {
      const row = (
        await tx.execute<{ hetzner_server_id: string | number | null; cloud_provider_token_id: string | number | null; server_metadata: unknown }>(
          "SELECT s.hetzner_server_id, s.cloud_provider_token_id, s.server_metadata FROM deploy.servers s WHERE s.uuid = $1 AND s.deleted_at IS NULL",
          [uuid],
        )
      ).rows[0];
      if (!row) return null;
      return {
        hetznerServerId: filled(row.hetzner_server_id) ? Number(row.hetzner_server_id) : null,
        cloudProviderTokenId: row.cloud_provider_token_id === null || row.cloud_provider_token_id === undefined ? null : String(row.cloud_provider_token_id),
        transferred: isTransferredAway({ server_metadata: row.server_metadata }),
      };
    },
    token: async (tokenId) => {
      const row = (await tx.execute<{ token: string }>(CLOUD_TOKEN_SQL, ["hetzner", tokenId])).rows[0];
      return row ? await columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "cloud_provider_tokens.token").decrypt(row.token) : null;
    },
    net,
  };
}
