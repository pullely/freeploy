// Freeploy's server limit: how many servers one team may have (Coolify's Team::serverLimitReached(), with the limit from
// this worker's SERVER_LIMIT var instead of a subscription). The default is 20 per team; SERVER_LIMIT in
// wrangler.template.jsonc overrides it, and "0" or "unlimited" turns the limit off (a self-hosted install).
import type { SqlExecutor } from "@saas/db/hyperdrive";

export const DEFAULT_SERVER_LIMIT = 20;

/** The team's server limit, or null for none. A value that is not a whole number falls back to the default. */
export function serverLimitOf(env: { SERVER_LIMIT?: string }): number | null {
  const raw = (env.SERVER_LIMIT ?? "").trim().toLowerCase();
  if (raw === "") return DEFAULT_SERVER_LIMIT;
  if (raw === "0" || raw === "unlimited") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_SERVER_LIMIT;
}

export const serverLimitMessage = (limit: number) =>
  `You have reached the limit of ${limit} servers for this team. Remove a server to add another one.`;

/** True when count already fills the limit, so one more server would go over it. */
export function serverLimitReached(count: number, limit: number | null): boolean {
  return limit !== null && count >= limit;
}

/** The team's servers that count toward the limit: not deleted, and not transferred away to another team. */
export async function countTeamServers(tx: SqlExecutor, orgId: string): Promise<number> {
  const r = await tx.execute<{ n: number | string }>(
    `SELECT count(*) AS n FROM deploy.servers
      WHERE org_id = $1 AND deleted_at IS NULL
        AND COALESCE(server_metadata::jsonb #>> '{transfer,status}', '') <> 'transferred'`,
    [orgId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** The limit's message when the team has no room for another server, otherwise null. */
export async function serverLimitError(tx: SqlExecutor, orgId: string, env: { SERVER_LIMIT?: string }): Promise<string | null> {
  const limit = serverLimitOf(env);
  if (limit === null) return null;
  return serverLimitReached(await countTeamServers(tx, orgId), limit) ? serverLimitMessage(limit) : null;
}
