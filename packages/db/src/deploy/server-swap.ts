// DP-333: a server's swap settings (deploy.server_swap_settings, migration 993). Freeploy-only: Coolify creates no
// swap. No row reads as the defaults: the Docker installation creates a swap file, sized from the server's memory.
import type { SqlExecutor } from "../hyperdrive/executor.js";

type Id = string | number;

export interface ServerSwapSettings {
  /** The Docker installation creates a swap file where the server has none (DP-307). */
  swapOnInstall: boolean;
  /** The swap file's size in MB; null: the server's memory, at most 2048. */
  swapSizeMb: number | null;
}

export const DEFAULT_SERVER_SWAP_SETTINGS: ServerSwapSettings = { swapOnInstall: true, swapSizeMb: null };

/** The server's swap settings; the defaults when it has no row. */
export async function findServerSwapSettings(tx: SqlExecutor, serverId: Id): Promise<ServerSwapSettings> {
  const r = await tx.execute<{ swap_on_install: boolean; swap_size_mb: number | string | null }>("SELECT swap_on_install, swap_size_mb FROM deploy.server_swap_settings WHERE server_id = $1 LIMIT 1", [serverId]);
  const row = r.rows[0];
  if (!row) return { ...DEFAULT_SERVER_SWAP_SETTINGS };
  return { swapOnInstall: Boolean(row.swap_on_install), swapSizeMb: row.swap_size_mb === null ? null : Number(row.swap_size_mb) };
}

/** Writes the server's swap settings (one row per server). */
export async function saveServerSwapSettings(tx: SqlExecutor, orgId: string, serverId: Id, settings: ServerSwapSettings): Promise<void> {
  await tx.execute(
    `INSERT INTO deploy.server_swap_settings (org_id, server_id, swap_on_install, swap_size_mb, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id, server_id) DO UPDATE SET swap_on_install = EXCLUDED.swap_on_install, swap_size_mb = EXCLUDED.swap_size_mb, updated_at = now()`,
    [orgId, serverId, settings.swapOnInstall, settings.swapSizeMb],
  );
}
