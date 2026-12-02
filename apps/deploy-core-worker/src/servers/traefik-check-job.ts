// Derived from coollabsio/coolify@91b7e3e:app/Jobs/CheckTraefikVersionJob.php, app/Jobs/CheckForUpdatesJob.php (its
// dispatch) and app/Console/Kernel.php (update_check_frequency, '0 * * * *' by default) (Apache-2.0), modified.
//
// DP-209: CheckTraefikVersionJob — the stale version info of servers without Traefik cleared, then
// CheckTraefikVersionForServerJob (servers/proxy-files.ts) for every reachable and usable Traefik server of every org.
// Coolify dispatches it from CheckForUpdatesJob on the instance's update check schedule (hourly by default); here the
// scheduled() handler starts one "traefik-check" instance of the server's Workflow per hour (->onOneServer(): the
// instance is named by its occurrence). The list is one step, each server one step; a server's check that fails is
// logged and the next one runs, as Coolify's separate jobs do.
import { asPlatformAdmin } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { sqlServerSsh } from "./connection-sql.js";
import { perStatement } from "./install-sql.js";
import { checkTraefikVersionForServer, TRAEFIK_VERSIONS } from "./proxy-files.js";
import { proxyDepsOf, sqlTraefikVersionStore } from "./proxy-sql.js";
import type { TraefikNotifier } from "./install-sql.js";

/** Coolify's default update_check_frequency. */
export const TRAEFIK_CHECK_SCHEDULE = "0 * * * *";

export interface TraefikCheckParams {
  kind: "traefik-check";
}

export interface TraefikCheckSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface TraefikCheckDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  env: Pick<Env, "SSH_SESSION" | "DEPLOY_ENCRYPTION_KEY">;
  notify: TraefikNotifier;
  versions?: Readonly<Record<string, string>>;
}

const TRAEFIK = "TRAEFIK";

/** CheckTraefikVersionJob::handle(): the servers each get CheckTraefikVersionForServerJob. */
export async function runTraefikCheckJob(steps: TraefikCheckSteps, deps: TraefikCheckDeps): Promise<{ checked: number; failed: number }> {
  const versions = deps.versions ?? TRAEFIK_VERSIONS;
  const servers = await steps.do("servers", async () => {
    const db = deps.db();
    try {
      return await asPlatformAdmin(db, async (tx) => {
        await tx.execute(
          `UPDATE deploy.servers SET detected_traefik_version = NULL, traefik_outdated_info = NULL, updated_at = date_trunc('second', timezone('UTC', now()))
            WHERE deleted_at IS NULL AND (proxy IS NULL OR proxy->>'type' <> $1) AND (detected_traefik_version IS NOT NULL OR traefik_outdated_info IS NOT NULL)`,
          [TRAEFIK],
        );
        // get_traefik_versions(): nothing to compare with, nothing to check.
        if (Object.keys(versions).length === 0) return [];
        const r = await tx.execute<{ org_id: string; id: string | number }>(
          `SELECT s.org_id::text AS org_id, s.id FROM deploy.servers s JOIN deploy.server_settings ss ON ss.server_id = s.id
            WHERE s.deleted_at IS NULL AND s.proxy IS NOT NULL AND s.proxy->>'type' = $1 AND ss.is_reachable AND ss.is_usable ORDER BY s.id`,
          [TRAEFIK],
        );
        return r.rows.map((row) => ({ orgId: row.org_id, serverId: String(row.id) }));
      });
    } finally {
      await db.dispose();
    }
  });
  const namespace = deps.env.SSH_SESSION;
  if (!namespace) throw new Error("The Traefik version check needs SSH_SESSION.");
  let failed = 0;
  for (const { orgId, serverId } of servers) {
    const ok = await steps.do(`server ${serverId}`, async () => {
      const db = deps.db();
      try {
        const tx = perStatement(db, orgId);
        const proxy = await proxyDepsOf(sqlServerSsh(tx, orgId, deps.env.DEPLOY_ENCRYPTION_KEY, (uuid) => sessionFetch(namespace, uuid))(serverId), tx, serverId);
        if (!proxy) return true;
        await checkTraefikVersionForServer(proxy, sqlTraefikVersionStore(tx, serverId), (server) => deps.notify(orgId, server), versions);
        return true;
      } catch (e) {
        console.error(`CheckTraefikVersionForServerJob failed for server ${serverId}: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      } finally {
        await db.dispose();
      }
    });
    if (!ok) failed++;
  }
  return { checked: servers.length, failed };
}

/** What the server's Workflow reaches for the job. */
export function traefikCheckDeps(env: Env, notify: TraefikNotifier): TraefikCheckDeps {
  const hyperdrive = env.PLATFORM_DB!;
  return { db: () => createSqlExecutor(hyperdrive), env, notify };
}

/** The scheduled() handler's hourly run: one instance per occurrence. Null when nothing is due or nothing can run. */
export async function runTraefikCheckCron(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">, at: Date): Promise<{ dispatched: boolean } | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const occurrence = dueCronOccurrence(TRAEFIK_CHECK_SCHEDULE, at, "UTC", CATCH_UP_WINDOW_MINUTES);
  if (!occurrence) return null;
  const params: TraefikCheckParams = { kind: "traefik-check" };
  try {
    await env.SERVER_INSTALL_WORKFLOW.create({ id: `traefik-check-${occurrence.getTime().toString(36)}`, params });
    return { dispatched: true };
  } catch {
    // The occurrence's instance exists already.
    return { dispatched: false };
  }
}
