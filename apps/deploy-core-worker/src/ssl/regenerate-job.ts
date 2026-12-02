// Derived from coollabsio/coolify@91b7e3e:app/Jobs/RegenerateSslCertJob.php, app/Console/Kernel.php (its twiceDaily
// schedule), app/Livewire/Server/CaCertificate/Show.php and app/Models/Server.php (its dispatch after a new or saved CA
// certificate) (Apache-2.0), modified.
//
// DP-168: RegenerateSslCertJob — every certificate that is not a CA's signed again with its server's CA certificate,
// with the names and paths of the old one: the certificate's rows and its file mounts replaced (SslHelper::
// generateSslCertificate), and the new files written to the server (the created hook's ServerStorageSaveJob), as
// databases/operations.ts regenerateCertificate() does for one database. Coolify queues it for one server with
// force_regeneration after the server's CA certificate is created, saved or regenerated, and runs it twice a day for
// every server, for the certificates valid for at most 14 more days. Here it is a "ssl-regenerate" instance of the
// server's Workflow (SERVER_INSTALL_WORKFLOW): the list one step, each database one step. A failure is logged and the
// next certificate is tried, as the job's catch does; a server without a CA certificate is skipped ("No CA certificate
// found"). No step answers a key or a certificate.
//
// Departures: a certificate whose resource is not a standalone database (Coolify has none) is skipped; the
// SslExpirationNotification is not sent — Coolify passes a team to the job nowhere, so it never sends it either.
import { asPlatformAdmin, listSslCertificatesToRegenerate, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { createSqlExecutor } from "@saas/db/hyperdrive";
import type { Env } from "../env.js";
import type { ExecutorFetch } from "../executor.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionExecutor, sessionFetch } from "../deployments/session-executor.js";
import { loadDatabaseOperationContext, sqlDatabaseOperationStore, type OrgRun } from "../databases/start-sql.js";
import { regenerateCertificate, type DatabaseServerAccess } from "../databases/operations.js";
import { CATCH_UP_WINDOW_MINUTES } from "../databases/backup-schedule.js";
import { dueCronOccurrence } from "../helpers/cron.js";
import type { GenerateSslCertificateOptions, GeneratedSslCertificate } from "./ssl-helper.js";

/** ->twiceDaily(): at 00:00 and 12:00 of the instance's timezone (UTC). */
export const REGENERATE_SSL_CERT_SCHEDULE = "0 0,12 * * *";
/** where('valid_until', '<=', now()->addDays(14)) */
export const EXPIRY_WINDOW_DAYS = 14;
/** Coolify's constants.ssh.command_timeout: seconds a command batch on a server may run. */
const SSH_COMMAND_TIMEOUT = 3600;

/** RegenerateSslCertJob's arguments: the org and server of a dispatch for one server; null for the scheduled run. */
export interface RegenerateSslCertParams {
  kind: "ssl-regenerate";
  orgId: string | null;
  serverId: string | null;
  force: boolean;
}

export interface RegenerateSslCertDeps {
  db(): TransactionalSqlExecutor & { dispose(): Promise<void> };
  executorFetch(serverUuid: string): ExecutorFetch;
  secret: string | undefined;
  now?: () => Date;
  generateCertificate?: (options: GenerateSslCertificateOptions) => Promise<GeneratedSslCertificate>;
}

export interface RegenerateSslCertSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface RegenerateSslCertSummary {
  regenerated: number;
  failed: number;
  /** Certificates of a server without a CA certificate, or not of a database. */
  skipped: number;
}

interface Candidate {
  orgId: string;
  serverId: string;
  databaseUuid: string | null;
  hasCa: boolean;
}

/** One database's rows and server, each read and write its own transaction; null when the database is gone. */
async function withDatabase<T>(deps: RegenerateSslCertDeps, orgId: string, uuid: string, fn: (access: DatabaseServerAccess) => Promise<T>): Promise<T | null> {
  const db = deps.db();
  try {
    const run: OrgRun = (work) => withOrg(db, orgId, work);
    const loaded = await run((tx) => loadDatabaseOperationContext(tx, orgId, deps.secret, uuid));
    if (!loaded) return null;
    const serverId = loaded.target.serverId;
    const connection = serverId === null ? null : await run((tx) => loadServerConnection(tx, orgId, deps.secret, serverId));
    return await fn({
      context: () => run(async (tx) => (await loadDatabaseOperationContext(tx, orgId, deps.secret, uuid))?.ctx ?? loaded.ctx),
      store: sqlDatabaseOperationStore(run, orgId, deps.secret, loaded.target),
      executor: connection ? sessionExecutor(deps.executorFetch(connection.serverUuid), connection.conn, SSH_COMMAND_TIMEOUT) : null,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.generateCertificate ? { generateCertificate: deps.generateCertificate } : {}),
    });
  } finally {
    await db.dispose();
  }
}

/** RegenerateSslCertJob::handle(). */
export async function runRegenerateSslCertJob(steps: RegenerateSslCertSteps, deps: RegenerateSslCertDeps, params: RegenerateSslCertParams): Promise<RegenerateSslCertSummary> {
  const candidates = await steps.do("certificates", async (): Promise<Candidate[]> => {
    const db = deps.db();
    try {
      const before = new Date((deps.now?.() ?? new Date()).getTime() + EXPIRY_WINDOW_DAYS * 86_400_000);
      const list = (tx: SqlExecutor) => listSslCertificatesToRegenerate(tx, { serverId: params.serverId, force: params.force, before });
      const rows = params.orgId ? await withOrg(db, params.orgId, list) : await asPlatformAdmin(db, list);
      return rows.map((r) => ({ orgId: r.org_id, serverId: r.server_id, databaseUuid: r.database_uuid, hasCa: r.has_ca }));
    } finally {
      await db.dispose();
    }
  });
  const summary: RegenerateSslCertSummary = { regenerated: 0, failed: 0, skipped: 0 };
  // generateSslCertificate() replaces every certificate row of the database: one regeneration per database.
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!c.hasCa) {
      console.error(`No CA certificate found for server_id: ${c.serverId}`);
      summary.skipped++;
      continue;
    }
    if (c.databaseUuid === null) {
      summary.skipped++;
      continue;
    }
    const key = `${c.orgId}/${c.databaseUuid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const outcome = await steps.do(`database ${c.databaseUuid}`, async (): Promise<string> => {
      try {
        const done = await withDatabase(deps, c.orgId, c.databaseUuid!, (access) => regenerateCertificate(access));
        return done?.outcome ?? "gone";
      } catch (e) {
        console.error(`Failed to regenerate SSL certificate: ${e instanceof Error ? e.message : String(e)}`);
        return "failed";
      }
    });
    if (outcome === "regenerated") summary.regenerated++;
    else if (outcome === "failed") summary.failed++;
    else summary.skipped++;
  }
  return summary;
}

/** What the server's Workflow reaches for the job. */
export function regenerateSslCertDeps(env: Env): RegenerateSslCertDeps {
  const hyperdrive = env.PLATFORM_DB!;
  const sessions = env.SSH_SESSION;
  if (!sessions) throw new Error("Regenerating SSL certificates needs SSH_SESSION.");
  return { db: () => createSqlExecutor(hyperdrive), executorFetch: (serverUuid) => sessionFetch(sessions, serverUuid), secret: env.DEPLOY_ENCRYPTION_KEY };
}

/** dispatch(new RegenerateSslCertJob(server_id: …, force_regeneration: true)): false where the Workflow is not bound. */
export async function dispatchRegenerateSslCertJob(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW">, orgId: string, serverId: string | number, now: Date = new Date()): Promise<boolean> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW) return false;
  const params: RegenerateSslCertParams = { kind: "ssl-regenerate", orgId, serverId: String(serverId), force: true };
  await env.SERVER_INSTALL_WORKFLOW.create({ id: `ssl-regenerate-${orgId.slice(0, 8)}-${serverId}-${now.getTime().toString(36)}`, params });
  return true;
}

/**
 * The scheduled() handler's twice-daily run: one instance per occurrence, named by it, so a later tick within the
 * catch-up window starts none (->onOneServer()). Null when nothing is due or nothing can run.
 */
export async function runRegenerateSslCertCron(env: Pick<Env, "SSH_SESSION" | "SERVER_INSTALL_WORKFLOW" | "PLATFORM_DB">, at: Date): Promise<{ dispatched: boolean } | null> {
  if (!env.SSH_SESSION || !env.SERVER_INSTALL_WORKFLOW || !env.PLATFORM_DB) return null;
  const occurrence = dueCronOccurrence(REGENERATE_SSL_CERT_SCHEDULE, at, "UTC", CATCH_UP_WINDOW_MINUTES);
  if (!occurrence) return null;
  const params: RegenerateSslCertParams = { kind: "ssl-regenerate", orgId: null, serverId: null, force: false };
  try {
    await env.SERVER_INSTALL_WORKFLOW.create({ id: `ssl-regenerate-scheduled-${occurrence.getTime().toString(36)}`, params });
    return { dispatched: true };
  } catch {
    // The occurrence's instance exists already.
    return { dispatched: false };
  }
}
