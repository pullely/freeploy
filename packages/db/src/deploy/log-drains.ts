// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/StartLogDrain.php (logDrainNetworkConnectCommands) and
// app/Models/Server.php (services) (Apache-2.0), modified.
//
// DP-179: what StartLogDrain reads of a server besides its settings — the log drain columns (the keys and the custom
// configuration as fp1 ciphertexts; these functions never decrypt), and the destination networks of its services that
// connect to them. Every function takes the transaction of withOrg().
import type { SqlExecutor, SqlRow } from "../hyperdrive/executor.js";
import { DESTINATION_MORPH_CLASS } from "./destinations.js";

type Id = string | number;

/** The server and its log drain settings. */
export interface LogDrainServerRow extends SqlRow {
  id: string;
  uuid: string;
  name: string;
  ip: string;
  is_reachable: boolean;
  is_usable: boolean;
  force_disabled: boolean;
  is_logdrain_newrelic_enabled: boolean;
  logdrain_newrelic_license_key: string | null;
  logdrain_newrelic_base_uri: string | null;
  is_logdrain_axiom_enabled: boolean;
  logdrain_axiom_dataset_name: string | null;
  logdrain_axiom_api_key: string | null;
  logdrain_axiom_domain: string | null;
  is_logdrain_custom_enabled: boolean;
  logdrain_custom_config: string | null;
  logdrain_custom_config_parser: string | null;
  is_logdrain_cloudwatch_enabled: boolean;
}

/** $server with $server->settings' log drain columns; null when it is gone. */
export async function findLogDrainServer(tx: SqlExecutor, serverId: Id): Promise<LogDrainServerRow | null> {
  const r = await tx.execute<LogDrainServerRow>(
    `SELECT s.id::text AS id, s.uuid, s.name, s.ip, st.is_reachable, st.is_usable, st.force_disabled,
            st.is_logdrain_newrelic_enabled, st.logdrain_newrelic_license_key, st.logdrain_newrelic_base_uri,
            st.is_logdrain_axiom_enabled, st.logdrain_axiom_dataset_name, st.logdrain_axiom_api_key, st.logdrain_axiom_domain,
            st.is_logdrain_custom_enabled, st.logdrain_custom_config, st.logdrain_custom_config_parser, st.is_logdrain_cloudwatch_enabled
       FROM deploy.servers s JOIN deploy.server_settings st ON st.server_id = s.id
      WHERE s.id = $1 AND s.deleted_at IS NULL`,
    [serverId],
  );
  return r.rows[0] ?? null;
}

/**
 * logDrainNetworkConnectCommands(): $server->services()->where('connect_to_docker_network', true) — their destinations'
 * networks, each once, in the services' order.
 */
export async function listLogDrainServiceNetworks(tx: SqlExecutor, serverId: Id): Promise<string[]> {
  const r = await tx.execute<{ network: string | null }>(
    `SELECT COALESCE(sd.network, sw.network) AS network
       FROM deploy.services v
       LEFT JOIN deploy.standalone_dockers sd ON v.destination_type = $2 AND sd.id = v.destination_id
       LEFT JOIN deploy.swarm_dockers sw ON v.destination_type = $3 AND sw.id = v.destination_id
      WHERE v.server_id = $1 AND v.deleted_at IS NULL AND v.connect_to_docker_network = true
      ORDER BY v.id`,
    [serverId, DESTINATION_MORPH_CLASS.standalone, DESTINATION_MORPH_CLASS.swarm],
  );
  const out: string[] = [];
  for (const { network } of r.rows) if (network && !out.includes(network)) out.push(network);
  return out;
}

/** toggleLogDrain()'s rollback, and a drain's flags as StartLogDrain leaves them. */
export async function setLogDrainFlags(
  tx: SqlExecutor,
  serverId: Id,
  flags: Record<"is_logdrain_newrelic_enabled" | "is_logdrain_axiom_enabled" | "is_logdrain_custom_enabled" | "is_logdrain_cloudwatch_enabled", boolean>,
): Promise<void> {
  await tx.execute(
    `UPDATE deploy.server_settings SET is_logdrain_newrelic_enabled = $2, is_logdrain_axiom_enabled = $3, is_logdrain_custom_enabled = $4, is_logdrain_cloudwatch_enabled = $5,
            updated_at = date_trunc('second', timezone('UTC', now())) WHERE server_id = $1`,
    [serverId, flags.is_logdrain_newrelic_enabled, flags.is_logdrain_axiom_enabled, flags.is_logdrain_custom_enabled, flags.is_logdrain_cloudwatch_enabled],
  );
}
