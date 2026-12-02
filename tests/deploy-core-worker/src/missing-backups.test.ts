// DP-194: CheckMissingDatabaseBackupsJob (databases/missing-backups.ts) replayed against Coolify's own run of it
// (fixtures/missing-backups/goldens.json, emitted by emit.php from Coolify's PHP). The emitter's world — nine schedules
// of two teams — is made in the API fixture's database (PGlite, migrations at head); the check runs three times with
// the emitter's clock, and the notifications sent (their webhook, Telegram and Discord text) and the throttle rows must
// be Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMissingDatabaseBackups, isHourlyTick, type MissingBackupDeps } from "@deploy-core-worker/databases/missing-backups";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import type { Env } from "@deploy-core-worker/env";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { insertBackupExecution, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
interface Sent {
  backup: string;
  class: string;
  webhook: Record<string, unknown>;
  telegram: string;
  discord: string;
}
interface Step {
  at: string;
  notifications: Sent[];
  throttles: Array<{ backup: string; sent_at: string }>;
}
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/missing-backups/goldens.json"), "utf8")) as { now: string; steps: Step[] };
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;
const ORGS = { A: ORG_UUID[1]!, B: ORG_UUID[2]! };
const MORPH = "App\\Models\\StandalonePostgresql";

/** emit.php's schedules. */
const CASES: Array<{ uuid: string; team: "A" | "B"; enabled: boolean; days: number; created: number; last?: number; log?: number; gone?: boolean; description?: string }> = [
  { uuid: "never-ran", team: "A", enabled: true, days: 1, created: -3 },
  { uuid: "recent", team: "A", enabled: true, days: 2, created: -10, last: -1 },
  { uuid: "old-log", team: "A", enabled: true, days: 2, created: -10, log: -5 },
  { uuid: "disabled", team: "A", enabled: false, days: 1, created: -9 },
  { uuid: "off", team: "A", enabled: true, days: 0, created: -9 },
  { uuid: "gone-described", team: "A", enabled: true, days: 1, created: -4, gone: true, description: "nightly" },
  { uuid: "gone", team: "A", enabled: true, days: 1, created: -4, gone: true },
  { uuid: "edge", team: "A", enabled: true, days: 2, created: -10, last: -2 },
  { uuid: "no-channel", team: "B", enabled: true, days: 1, created: -3 },
];

const parseUtc = (s: string) => new Date(`${s.replace(" ", "T")}Z`);
const utc = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const NOW = parseUtc(GOLDENS.now);
const days = (n: number) => utc(new Date(NOW.getTime() + n * 86_400_000));

async function world(db: TransactionalSqlExecutor): Promise<Map<string, { id: string; org: string }>> {
  const ids = new Map<string, { id: string; org: string }>();
  // The fixture's own schedules and executions (inserted with their Coolify ids) make way, as in database-backup-job.test.ts.
  for (const org of Object.values(ORGS)) {
    await withOrg(db, org, async (tx: SqlExecutor) => {
      for (const table of ["database_backup_s3_replicas", "scheduled_database_backup_executions", "scheduled_database_backup_s3_storage", "scheduled_database_backups", "notification_throttles"]) await tx.execute(`DELETE FROM deploy.${table}`);
    });
  }
  for (const c of CASES) {
    const org = ORGS[c.team];
    await withOrg(db, org, async (tx: SqlExecutor) => {
      const dest = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.standalone_dockers ORDER BY id LIMIT 1")).rows[0];
      const destinationId = dest?.id ?? (await tx.execute<{ id: string }>("INSERT INTO deploy.standalone_dockers (uuid, name, network, server_id, org_id) VALUES ($1, 'd', 'coolify', 1, $2) RETURNING id::text AS id", [`dst-${c.uuid}`, org])).rows[0]!.id;
      const database = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.standalone_postgresqls (uuid, name, postgres_password, destination_id, destination_type, org_id, deleted_at)
         VALUES ($1, $2, 'x', $3, 'App\\Models\\StandaloneDocker', $4, $5) RETURNING id::text AS id`,
        [`db-${c.uuid}`, `pg-${c.uuid}`, destinationId, org, c.gone ? utc(NOW) : null],
      );
      const b = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.scheduled_database_backups (uuid, enabled, frequency, database_type, database_id, missing_backup_notification_days, description, last_execution_at, created_at, updated_at, org_id)
         VALUES ($1, $2, '0 0 * * *', $3, $4, $5, $6, $7, $8, $8, $9) RETURNING id::text AS id`,
        [c.uuid, c.enabled, MORPH, database.rows[0]!.id, c.days, c.description ?? null, c.last === undefined ? null : days(c.last), days(c.created), org],
      );
      if (c.log !== undefined) {
        await tx.execute(
          `INSERT INTO deploy.scheduled_database_backup_executions (uuid, scheduled_database_backup_id, status, database_name, created_at, updated_at, local_storage_deleted, org_id)
           VALUES ($1, $2, 'success', 'postgres', $3, $3, false, $4)`,
          [`x-${c.uuid}`, b.rows[0]!.id, days(c.log), org],
        );
      }
      ids.set(c.uuid, { id: b.rows[0]!.id, org });
    });
  }
  return ids;
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("CheckMissingDatabaseBackupsJob, replayed against Coolify's", () => {
  it("sends BackupMissing once for each period without backup activity", async () => {
    await fixture.inCase(async (db) => {
      const ids = await world(db);
      const uuidOf = new Map([...ids].map(([uuid, { id }]) => [id, uuid]));
      let clock = NOW;
      const sent: Array<{ org: string; n: Notification }> = [];
      const deps: MissingBackupDeps = {
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        ctx: freeployContext(env),
        notify: async (org, n) => void sent.push({ org, n }),
        // Team B has no channel for backup_failure.
        enabledChannels: async (org) => (org === ORGS.A ? ["discord"] : []),
        now: () => clock,
      };
      const throttles = async () => {
        const rows: Array<{ backup: string; sent_at: string }> = [];
        for (const org of Object.values(ORGS)) {
          await withOrg(db, org, async (tx) => {
            const r = await tx.execute<{ notifiable_id: string; sent_at: Date | string }>("SELECT notifiable_id::text AS notifiable_id, sent_at FROM deploy.notification_throttles WHERE notification = 'App\\Notifications\\Database\\BackupMissing' AND org_id = $1 ORDER BY notifiable_id", [org]);
            for (const t of r.rows) rows.push({ backup: uuidOf.get(t.notifiable_id)!, sent_at: utc(new Date(t.sent_at)) });
          });
        }
        return rows.sort((a, b) => Number(ids.get(a.backup)!.id) - Number(ids.get(b.backup)!.id));
      };

      for (const [i, step] of GOLDENS.steps.entries()) {
        clock = parseUtc(step.at);
        if (i === 2) {
          // emit.php: an execution of never-ran at NOW + 2 h, created through the model (its hook sets last_execution_at).
          const never = ids.get("never-ran")!;
          await withOrg(db, never.org, (tx) => insertBackupExecution(tx, { orgId: never.org, backupId: never.id, uuid: "x-never-ran", databaseName: "postgres", filename: null, status: "running", createdAt: utc(new Date(NOW.getTime() + 2 * 3_600_000)) }));
        }
        sent.length = 0;
        await checkMissingDatabaseBackups(deps);
        const got = sent
          .map(({ n }) => {
            const webhook = n.toWebhook() as Record<string, unknown>;
            return { backup: String(webhook.backup_uuid), class: n.kind, webhook, telegram: (n.toTelegram() as { message: string }).message, discord: n.toDiscord().description };
          })
          .sort((a, b) => a.backup.localeCompare(b.backup));
        const want = step.notifications.map((s) => ({ ...s, telegram: s.telegram.replace(/^Coolify: /, "Freeploy: ") })).sort((a, b) => a.backup.localeCompare(b.backup));
        expect(got).toEqual(want);
        expect(sent.every(({ org }) => org === ORGS.A)).toBe(true);
        expect(await throttles()).toEqual(step.throttles);
      }
    });
  });

  it("a failed send gives the throttle back, so the next hour tries again", async () => {
    await fixture.inCase(async (db) => {
      await world(db);
      let fail = true;
      const deps: MissingBackupDeps = {
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        ctx: freeployContext(env),
        notify: async () => {
          if (fail) throw new Error("webhook down");
        },
        enabledChannels: async (org) => (org === ORGS.A ? ["discord"] : []),
        now: () => NOW,
      };
      expect(await checkMissingDatabaseBackups(deps)).toEqual({ missing: 6, notified: 0, skipped: 6 });
      fail = false;
      expect(await checkMissingDatabaseBackups(deps)).toEqual({ missing: 6, notified: 5, skipped: 1 });
    });
  });

  it("runs on the cron's first tick of each hour", () => {
    expect(isHourlyTick(new Date("2026-11-20T10:00:00Z"))).toBe(true);
    expect(isHourlyTick(new Date("2026-11-20T10:01:00Z"))).toBe(true);
    expect(isHourlyTick(new Date("2026-11-20T10:02:00Z"))).toBe(false);
    expect(isHourlyTick(new Date("2026-11-20T10:58:00Z"))).toBe(false);
  });
});
