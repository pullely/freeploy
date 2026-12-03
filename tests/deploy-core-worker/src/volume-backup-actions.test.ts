// DP-220: what the console and /api/v1 run of a volume backup where the SSH executor and the deployment Workflow are
// bound — Back up now and /api/v1's run queue VolumeBackupJob, a recovery's Retry clears its attention flag and queues
// VolumeBackupRecoveryJob, a download streams the archive from the server or links to its S3 copy, the deletes remove
// the archives on the server and in S3 before the rows — the cron's dispatch of schedules and recoveries, and
// CheckMissingVolumeBackupsJob replayed against Coolify's own run (fixtures/missing-volume-backups/goldens.json). Over the
// API fixture's application (a1parityimageapp00000001, server 1) in PGlite, with a fake server and Workflow binding.
import "@deploy-core-worker/router";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleVolumeBackupPages, type VolumeBackupPagesRunner } from "@deploy-core-worker/handlers/volume-backup-pages";
import { checkMissingVolumeBackups, dispatchScheduledVolumeBackups } from "@deploy-core-worker/volume-backups/schedule";
import { volumeBackupJobInstanceId, volumeBackupRecoveryInstanceId } from "@deploy-core-worker/volume-backups/job";
import { deleteVolumeBackupScheduleWithArchives, volumeBackupFileDeps } from "@deploy-core-worker/volume-backups/files";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import type { Env } from "@deploy-core-worker/env";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { asPlatformAdmin, insertS3Storage, listMissingVolumeBackups, listOrphanedVolumeBackupSchedules, listPendingVolumeBackupRecoveries, listScheduledVolumeBackupsToRun, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const ORG = ORG_UUID[1]!;
const ORG2 = ORG_UUID[2]!;
const APP = "a1parityimageapp00000001";
const OTHER_APP = "a3otherteamapp0000000003";
const BACKUP = "vb0000000000000000000001";
const ARCHIVE = "/data/coolify/backups/volumes/team-x/vol000000000000000000001/volume-appdata-1795169472.tar.gz";
const actor = { subjectId: "usr_1", subjectType: "user" };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fetcher = (handler: (req: Request) => Promise<Response> | Response) => ({ fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(handler(new Request(input as string, init))) }) as unknown as Fetcher;

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = [], org = ORG) => withOrg(db, org, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** A schedule of a volume of the fixture's application, with an execution holding a local archive and an S3 copy. */
async function world(db: TransactionalSqlExecutor, execution: { local?: boolean; s3?: boolean; recovery?: boolean } = {}) {
  return withOrg(db, ORG, async (tx) => {
    for (const t of ["volume_backup_s3_replicas", "scheduled_volume_backup_executions", "scheduled_volume_backup_s3_storage", "scheduled_volume_backups"]) await tx.execute(`DELETE FROM deploy.${t}`);
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
    const app = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.applications WHERE uuid = $1", [APP])).rows[0]!.id;
    const volume = (await tx.execute<{ id: string }>("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, resource_type, resource_id, org_id) VALUES ('vol000000000000000000001', 'appdata', '/data', 'App\\Models\\Application', $1, $2) RETURNING id::text AS id", [app, ORG])).rows[0]!.id;
    const b = (await tx.execute<{ id: string }>("INSERT INTO deploy.scheduled_volume_backups (uuid, backupable_type, backupable_id, frequency, save_s3, org_id, created_at, updated_at) VALUES ($1, 'App\\Models\\LocalPersistentVolume', $2, '0 0 * * *', true, $3, now(), now()) RETURNING id::text AS id", [BACKUP, volume, ORG])).rows[0]!.id;
    const storage = await insertS3Storage(tx, {
      orgId: ORG, uuid: "st0000000000000000000001", type: "s3", name: "Backups", description: null, region: "eu-central-1",
      key: await columnCipher(tx, ORG, TEST_KEK, "s3_storages.key").encrypt("AKIAEXAMPLEKEY"), secret: await columnCipher(tx, ORG, TEST_KEK, "s3_storages.secret").encrypt("s3cr3tS3cr3t"),
      bucket: "freeploy-backups", endpoint: "https://s3.example.com", usePathStyleEndpoint: true, skipTlsVerification: false, isUsable: true, unusableEmailSent: false,
    });
    const x = (
      await tx.execute<{ id: string }>(
        `INSERT INTO deploy.scheduled_volume_backup_executions (uuid, scheduled_volume_backup_id, s3_storage_id, status, size, filename, local_storage_deleted, s3_uploaded, stop_recovery_pending, recovery_needs_attention, created_at, updated_at, finished_at, org_id)
         VALUES ('ex0000000000000000000001', $1, $2, 'success', 2048, $3, $4, $5, $6, $6, '2026-11-20 10:00:00', '2026-11-20 10:00:00', '2026-11-20 10:01:00', $7) RETURNING id::text AS id`,
        [b, storage.id, ARCHIVE, !(execution.local ?? true), execution.s3 ?? true, execution.recovery ?? false, ORG],
      )
    ).rows[0]!.id;
    if (execution.s3 ?? true) await tx.execute("INSERT INTO deploy.volume_backup_s3_replicas (execution_id, s3_storage_id, s3_uploaded, s3_storage_deleted, org_id) VALUES ($1, $2, true, false, $3)", [x, storage.id, ORG]);
    return { backupId: b, executionId: x };
  });
}

function client(db: TransactionalSqlExecutor, files: Record<string, string> = {}) {
  const scripts: string[] = [];
  const created: Array<{ id: string; params: Record<string, unknown> }> = [];
  const s3: string[] = [];
  const server = async (path: string, body: string): Promise<Response> => {
    const b = JSON.parse(body) as { commands?: string[]; path?: string };
    if (path === "/download") {
      const content = b.path !== undefined ? files[b.path] : undefined;
      return content === undefined ? new Response("", { status: 404 }) : new Response(content, { status: 200, headers: { "content-length": String(content.length) } });
    }
    const script = (b.commands ?? []).join("\n");
    scripts.push(script);
    const out = script.includes("ls -A") ? "not empty" : "";
    return new Response([...(out ? [{ t: "out", line: out }] : []), { t: "exit", code: 0 }].map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    PLATFORM_DB: { connectionString: "postgres://unused" } as Hyperdrive,
    MEMBERSHIP_WORKER: fetcher(() => json({ data: { memberships: [] } })),
    POLICY_WORKER: fetcher(() => json({ data: { decision: "allow", allow: true } })),
    SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => server(new URL(req.url).pathname, body)) }) },
    DEPLOYMENT_WORKFLOW: { create: async (o: (typeof created)[number]) => void created.push(o) },
  } as unknown as Env;
  const runner: VolumeBackupPagesRunner = (_e, orgId, fn) => withOrg(db, orgId, fn);
  const call = async (method: string, path: string) => {
    const res = await handleVolumeBackupPages(env, "req_1", actor, ORG, "application", [APP, ...path.split("?")[0]!.split("/")], new Request(`https://x/${path}`, { method }), runner);
    return res;
  };
  const body = async (res: Response) => (await res.json()) as { data?: Record<string, unknown>; error?: { message: string } };
  return { env, scripts, created, s3, call, body };
}

describe("a volume backup's actions where the executor and the Workflow are bound", () => {
  // The S3 requests (DeleteObject) the Worker sends with fetch: recorded and answered 204.
  const s3Requests: string[] = [];
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    s3Requests.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      s3Requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(null, { status: 204 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  it("Back up now queues VolumeBackupJob after the transaction, and opens the executions", async () => {
    await fixture.inCase(async (db) => {
      await world(db);
      const c = client(db);
      const r = await c.body(await c.call("POST", `backups/${BACKUP}/run`));
      expect(r.data).toEqual({ message: "Storage backup queued." });
      expect(c.created.map((x) => x.params)).toEqual([{ orgId: ORG, volumeBackup: BACKUP, trigger: "manual" }]);
      expect(c.created[0]!.id).toMatch(new RegExp(`^volume-backup-${BACKUP}-now-`));
      expect(c.scripts).toEqual([]);
    });
  });

  it("Retry clears the attention flag and queues VolumeBackupRecoveryJob", async () => {
    await fixture.inCase(async (db) => {
      const { executionId } = await world(db, { recovery: true });
      const c = client(db);
      const r = await c.body(await c.call("POST", `backups/${BACKUP}/executions/${executionId}/retry`));
      expect(r.data).toEqual({ message: "Backup recovery queued." });
      expect(c.created.map((x) => x.params)).toEqual([{ orgId: ORG, volumeBackupRecovery: "ex0000000000000000000001" }]);
      expect((await rows(db, "SELECT recovery_needs_attention FROM deploy.scheduled_volume_backup_executions"))[0]).toEqual({ recovery_needs_attention: false });
    });
  });

  it("downloads the archive from the server as application/gzip, else links to its S3 copy, else answers Coolify's 404", async () => {
    await fixture.inCase(async (db) => {
      const { executionId } = await world(db);
      const c = client(db, { [ARCHIVE]: "tar-bytes" });
      const file = await c.call("GET", `backups/${BACKUP}/executions/${executionId}/download`);
      expect([file.status, file.headers.get("content-type"), file.headers.get("content-disposition"), await file.text()]).toEqual([200, "application/gzip", 'attachment; filename="volume-appdata-1795169472.tar.gz"', "tar-bytes"]);
      // Not on the server: the primary storage's presigned link.
      const link = await client(db).body(await client(db).call("GET", `backups/${BACKUP}/executions/${executionId}/download`));
      expect(String(link.data!.redirect)).toMatch(/^https:\/\/s3\.example\.com\/freeploy-backups\/data\/coolify\/backups\/volumes\/team-x\/vol000000000000000000001\/volume-appdata-1795169472\.tar\.gz\?.*X-Amz-Signature=/);
      await rows(db, "UPDATE deploy.volume_backup_s3_replicas SET s3_storage_deleted = true");
      const none = await client(db).call("GET", `backups/${BACKUP}/executions/${executionId}/download`);
      expect([none.status, (await c.body(none)).error!.message]).toEqual([404, "Backup not found locally on the server."]);
    });
  });

  it("deletes an execution with its local archive and S3 copy, then the row", async () => {
    await fixture.inCase(async (db) => {
      const { executionId } = await world(db);
      const c = client(db);
      const r = await c.body(await c.call("DELETE", `backups/${BACKUP}/executions/${executionId}?delete_backup_s3=1`));
      expect(r.data).toEqual({ message: "Backup deleted.", deleted: true });
      expect(c.scripts[0]).toBe(`rm -f '${ARCHIVE}'`);
      expect(s3Requests).toEqual([`DELETE https://s3.example.com/freeploy-backups${ARCHIVE}`]);
      expect(await rows(db, "SELECT id FROM deploy.scheduled_volume_backup_executions")).toEqual([]);
      expect(await rows(db, "SELECT id FROM deploy.volume_backup_s3_replicas")).toEqual([]);
    });
  });

  it("deletes a schedule with its archives (DeleteScheduledVolumeBackup), refusing while its lock is held", async () => {
    await fixture.inCase(async (db) => {
      const { backupId } = await world(db);
      const c = client(db);
      await rows(db, "INSERT INTO deploy.database_operation_cache (org_id, key, value, expires_at) VALUES ($1, $2, '{\"token\":\"other\"}', now() + interval '1 hour')", [ORG, `laravel-queue-overlap:volume-backup-${backupId}`]);
      const locked = await c.call("DELETE", `backups/${BACKUP}?delete_associated_backups_locally=1&delete_associated_backups_s3=1`);
      expect([locked.status, (await c.body(locked)).error!.message]).toEqual([422, "Could not delete the backup schedule: Wait for the queued or running storage backup to finish before deleting this schedule."]);
      await rows(db, "DELETE FROM deploy.database_operation_cache");
      const r = await c.body(await c.call("DELETE", `backups/${BACKUP}?delete_associated_backups_locally=1&delete_associated_backups_s3=1`));
      expect(r.data).toEqual({ message: "Storage backup schedule deleted.", deleted: true });
      expect(c.scripts[0]).toBe(`rm -f '${ARCHIVE}'`);
      expect(s3Requests).toEqual([`DELETE https://s3.example.com/freeploy-backups${ARCHIVE}`]);
      expect(await rows(db, "SELECT id FROM deploy.scheduled_volume_backups")).toEqual([]);
      expect(await rows(db, "SELECT key FROM deploy.database_operation_cache")).toEqual([]);
    });
  });
});

describe("the cron's volume backups", () => {
  it("lists the enabled schedules with their server, and the pending recoveries, as the platform operator", async () => {
    await fixture.inCase(async (db) => {
      await world(db, { recovery: true });
      await rows(db, "UPDATE deploy.server_settings SET server_timezone = 'Europe/Berlin' WHERE server_id = 1");
      const list = await asPlatformAdmin(db, (tx) => listScheduledVolumeBackupsToRun(tx));
      expect(list.map((b) => [b.uuid, b.org_id, b.frequency, b.server_timezone, b.server_functional, b.recovery_pending])).toEqual([[BACKUP, ORG, "0 0 * * *", "Europe/Berlin", true, true]]);
      expect((await asPlatformAdmin(db, (tx) => listPendingVolumeBackupRecoveries(tx))).map((x) => [x.uuid, x.stop_recovery_pending, x.server_functional])).toEqual([]);
      await rows(db, "UPDATE deploy.scheduled_volume_backup_executions SET recovery_needs_attention = false");
      expect((await asPlatformAdmin(db, (tx) => listPendingVolumeBackupRecoveries(tx))).map((x) => [x.uuid, x.stop_recovery_pending, x.server_functional])).toEqual([["ex0000000000000000000001", true, true]]);
    });
  });

  it("starts one run per occurrence, skips a schedule with a recovery pending or a server that is not functional, and recovers at most once per 5 minutes", async () => {
    const created = new Set<string>();
    const create = async (o: { id: string }) => {
      if (created.has(o.id)) throw new Error("instance exists");
      created.add(o.id);
    };
    const backups = async () => [
      { id: "1", uuid: "vb1", org_id: ORG, frequency: "0 0 * * *", server_timezone: "UTC", server_functional: true, recovery_pending: false },
      { id: "2", uuid: "vb2", org_id: ORG, frequency: "0 0 * * *", server_timezone: "UTC", server_functional: false, recovery_pending: false },
      { id: "3", uuid: "vb3", org_id: ORG, frequency: "0 0 * * *", server_timezone: "UTC", server_functional: true, recovery_pending: true },
    ];
    const recoveries = async () => [
      { id: "7", uuid: "x7", org_id: ORG, stop_recovery_pending: true, server_functional: false },
      { id: "8", uuid: "x8", org_id: ORG, stop_recovery_pending: false, server_functional: false },
    ];
    const ticks = [0, 2, 4, 6].map((m) => new Date(Date.UTC(2026, 10, 20, 0, m)));
    const summaries = [];
    for (const t of ticks) summaries.push(await dispatchScheduledVolumeBackups({ backups, recoveries, create }, t));
    expect(summaries.map((s) => [s.dispatched, s.failed, s.skipped, s.recoveries])).toEqual([
      [1, 0, 2, 1],
      [0, 1, 2, 0],
      [0, 1, 2, 0],
      [0, 1, 2, 1],
    ]);
    expect([...created]).toEqual([
      volumeBackupRecoveryInstanceId("x8", ticks[0]!, false),
      volumeBackupJobInstanceId("vb1", ticks[0]!, "scheduled"),
      volumeBackupRecoveryInstanceId("x8", ticks[3]!, false),
    ]);
  });
});

describe("a schedule whose volume is gone (DP-234)", () => {
  const deps = (db: TransactionalSqlExecutor, s3: string[]) => ({
    ...volumeBackupFileDeps({ DEPLOY_ENCRYPTION_KEY: TEST_KEK } as Env, ORG, BACKUP, (fn) => withOrg(db, ORG, fn)),
    s3Http: async (url: string, init: { method: string }) => (s3.push(`${init.method} ${new URL(url).pathname}`), { status: 204, headers: new Headers(), body: "" }),
  });

  it("is listed once its volume is gone, unless a stopped-container recovery is pending", async () => {
    await fixture.inCase(async (db) => {
      await world(db);
      expect(await asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx))).toEqual([]);
      await rows(db, "DELETE FROM deploy.local_persistent_volumes WHERE uuid = 'vol000000000000000000001'");
      expect((await asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx))).map((o) => [o.uuid, o.org_id])).toEqual([[BACKUP, ORG]]);
      await rows(db, "UPDATE deploy.scheduled_volume_backup_executions SET stop_recovery_pending = true");
      expect(await asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx))).toEqual([]);
    });
  });

  it("is deleted with its S3 copies when no local archive is left; one with a local archive is refused (no server to delete it on)", async () => {
    await fixture.inCase(async (db) => {
      const { backupId } = await world(db, { local: false });
      await rows(db, "DELETE FROM deploy.local_persistent_volumes WHERE uuid = 'vol000000000000000000001'");
      const s3: string[] = [];
      const [orphan] = await asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx));
      await deleteVolumeBackupScheduleWithArchives(deps(db, s3), { id: orphan!.id, timeout: orphan!.timeout }, { local: true, s3: true });
      expect(s3).toEqual([`DELETE /freeploy-backups${ARCHIVE}`]);
      expect(await rows(db, "SELECT id FROM deploy.scheduled_volume_backups WHERE id = $1", [backupId])).toEqual([]);
    });
    await fixture.inCase(async (db) => {
      await world(db);
      await rows(db, "DELETE FROM deploy.local_persistent_volumes WHERE uuid = 'vol000000000000000000001'");
      const [orphan] = await asPlatformAdmin(db, (tx) => listOrphanedVolumeBackupSchedules(tx));
      await expect(deleteVolumeBackupScheduleWithArchives(deps(db, []), { id: orphan!.id, timeout: orphan!.timeout }, { local: true, s3: true })).rejects.toThrow("The server is unavailable, so local backup archives cannot be deleted.");
      expect(await rows(db, "SELECT uuid FROM deploy.scheduled_volume_backups")).toEqual([{ uuid: BACKUP }]);
    });
  });

  it("the cron deletes each before it dispatches, counting the schedule as skipped; a refusal is tried again at the next tick", async () => {
    const asked: string[] = [];
    const summary = await dispatchScheduledVolumeBackups(
      {
        backups: async () => [],
        recoveries: async () => [],
        create: async () => undefined,
        orphans: async () => [
          { id: "1", uuid: "vb1", org_id: ORG, timeout: null },
          { id: "2", uuid: "vb2", org_id: ORG, timeout: null },
        ],
        deleteOrphan: async (o) => {
          asked.push(o.uuid);
          if (o.uuid === "vb2") throw new Error("The server is unavailable, so local backup archives cannot be deleted.");
        },
      },
      new Date(Date.UTC(2026, 10, 20, 0, 0)),
    );
    expect(asked).toEqual(["vb1", "vb2"]);
    expect([summary.deleted, summary.skipped, summary.dispatched]).toEqual([1, 2, 0]);
  });
});

// ── CheckMissingVolumeBackupsJob ────────────────────────────────────────────

interface Step {
  at: string;
  notifications: Array<{ backup: string; class: string; webhook: Record<string, unknown>; discord: string }>;
  throttles: Array<{ backup: string; sent_at: string }>;
}
const MISSING = JSON.parse(readFileSync(resolve(here, "../fixtures/missing-volume-backups/goldens.json"), "utf8")) as { now: string; steps: Step[] };
const parseUtc = (s: string) => new Date(`${s.replace(" ", "T")}Z`);
const utc = (d: Date) => d.toISOString().slice(0, 19).replace("T", " ");
const NOW = parseUtc(MISSING.now);
const days = (n: number) => utc(new Date(NOW.getTime() + n * 86_400_000));
/** emit.php's schedules. */
const SCHEDULES: Array<{ uuid: string; org: string; app: string; enabled: boolean; days: number; created: number; execution?: number }> = [
  { uuid: "never-ran", org: ORG, app: APP, enabled: true, days: 1, created: -3 },
  { uuid: "recent", org: ORG, app: APP, enabled: true, days: 2, created: -10, execution: -1 },
  { uuid: "old", org: ORG, app: APP, enabled: true, days: 2, created: -10, execution: -5 },
  { uuid: "disabled", org: ORG, app: APP, enabled: false, days: 1, created: -9 },
  { uuid: "off", org: ORG, app: APP, enabled: true, days: 0, created: -9 },
  { uuid: "edge", org: ORG, app: APP, enabled: true, days: 2, created: -10, execution: -2 },
  { uuid: "no-channel", org: ORG2, app: OTHER_APP, enabled: true, days: 1, created: -3 },
];

describe("CheckMissingVolumeBackupsJob, replayed against Coolify's", () => {
  it("sends BackupMissing once for each period without activity, to the orgs with a backup_failure channel", async () => {
    await fixture.inCase(async (db) => {
      for (const org of [ORG, ORG2]) {
        await withOrg(db, org, async (tx) => {
          for (const t of ["volume_backup_s3_replicas", "scheduled_volume_backup_executions", "scheduled_volume_backup_s3_storage", "scheduled_volume_backups", "notification_throttles"]) await tx.execute(`DELETE FROM deploy.${t}`);
        });
      }
      const ids = new Map<string, string>();
      for (const s of SCHEDULES) {
        await withOrg(db, s.org, async (tx) => {
          await tx.execute("UPDATE deploy.applications SET name = $2 WHERE uuid = $1", [s.app, s.org === ORG ? "app-A" : "app-B"]);
          const app = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.applications WHERE uuid = $1", [s.app])).rows[0]!.id;
          const volume = (await tx.execute<{ id: string }>("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, resource_type, resource_id, org_id) VALUES ($1, $2, '/data', 'App\\Models\\Application', $3, $4) RETURNING id::text AS id", [`vol-${s.uuid}`, `data-${s.uuid}`, app, s.org])).rows[0]!.id;
          const b = (await tx.execute<{ id: string }>("INSERT INTO deploy.scheduled_volume_backups (uuid, backupable_type, backupable_id, frequency, enabled, missing_backup_notification_days, org_id, created_at, updated_at) VALUES ($1, 'App\\Models\\LocalPersistentVolume', $2, '0 0 * * *', $3, $4, $5, $6, $6) RETURNING id::text AS id", [s.uuid, volume, s.enabled, s.days, s.org, days(s.created)])).rows[0]!.id;
          ids.set(s.uuid, b);
          if (s.execution !== undefined) await tx.execute("INSERT INTO deploy.scheduled_volume_backup_executions (uuid, scheduled_volume_backup_id, status, created_at, updated_at, org_id) VALUES ($1, $2, 'success', $3, $3, $4)", [`x-${s.uuid}`, b, days(s.execution), s.org]);
        });
      }
      const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;
      let clock = NOW;
      const sent: Array<{ org: string; n: Notification }> = [];
      const deps = {
        db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
        ctx: freeployContext(env),
        notify: async (org: string, n: Notification) => void sent.push({ org, n }),
        enabledChannels: async (org: string) => (org === ORG ? (["discord"] as never) : []),
        now: () => clock,
      };
      const byUuid = new Map([...ids.entries()].map(([u, id]) => [id, u]));
      for (const [i, step] of MISSING.steps.entries()) {
        clock = parseUtc(step.at);
        if (i === 2) await rows(db, "INSERT INTO deploy.scheduled_volume_backup_executions (uuid, scheduled_volume_backup_id, status, created_at, updated_at, org_id) VALUES ('x-never-ran', $1, 'success', $2, $2, $3)", [ids.get("never-ran"), utc(new Date(NOW.getTime() + 2 * 3_600_000)), ORG]);
        sent.length = 0;
        await checkMissingVolumeBackups(deps);
        const got = sent.map(({ n }) => n).sort((a, b) => String((a.toWebhook() as { backup_uuid: string }).backup_uuid).localeCompare(String((b.toWebhook() as { backup_uuid: string }).backup_uuid)));
        const url = (u: unknown) => String(u).replace(/^.*\/application\//, "/application/");
        expect(got.map((n) => ({ ...(n.toWebhook() as Record<string, unknown>), url: url((n.toWebhook() as { url: unknown }).url) }))).toEqual(step.notifications.map((x) => ({ ...x.webhook, url: url(x.webhook.url) })));
        expect(got.map((n) => n.toDiscord().description)).toEqual(step.notifications.map((x) => x.discord));
        const throttles = await rows(db, "SELECT notifiable_id::text AS id, to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS sent_at FROM deploy.notification_throttles WHERE notification = 'App\\Notifications\\VolumeBackup\\BackupMissing' ORDER BY notifiable_id");
        expect(throttles.map((t) => ({ backup: byUuid.get(String(t.id)), sent_at: t.sent_at }))).toEqual(step.throttles);
      }
      // The list is read as the platform operator: another org's schedule is in it, the check skips it for want of a channel.
      expect((await asPlatformAdmin(db, (tx) => listMissingVolumeBackups(tx, utc(NOW)))).map((b) => b.uuid)).toContain("no-channel");
    });
  });
});
