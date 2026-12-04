// DP-220: VolumeBackupJob and VolumeBackupRecoveryJob (volume-backups/job.ts) replayed against Coolify's own run of them
// (fixtures/volume-backups/goldens.json, emitted by emit.php from Coolify's PHP). Each case's world — the API fixture's
// application (a1parityimageapp00000001) or its service's web part (g1paritywebapplication01), the volume or directory
// mount, its schedule, S3 storages, earlier executions and throttles — is made in the fixture's database (PGlite,
// migrations at head), the job runs over a fake SSH executor that answers what the case scripts, and every SSH process,
// every execution and S3 replica, the notifications, their throttles, the retry sleeps and the S3 deletes must be
// Coolify's.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isVolumeBackupJob,
  isVolumeBackupRecoveryJob,
  recoverVolumeBackupExecution,
  runVolumeBackupJob,
  runVolumeBackupRecoveryJob,
  volumeBackupJobInstanceId,
  volumeBackupRecoveryInstanceId,
  volumeExecutionsOutsideRetention,
  type VolumeBackupJobDeps,
  type VolumeBackupSteps,
} from "@deploy-core-worker/volume-backups/job";
import { teamDirectory } from "@deploy-core-worker/databases/backup-job";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import { orgPublicId } from "@deploy-core-worker/ids";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { testS3Connection } from "@deploy-core-worker/s3-storages/connection";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { acquireCacheLock, insertS3Storage, syncScheduleS3Storages, volumeBackupLockKey, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/volume-backups/goldens.json"), "utf8")) as { now: string; runs: Record<string, GoldenRun> };
const CASES = JSON.parse(readFileSync(resolve(here, "../fixtures/volume-backups/cases.json"), "utf8")) as { defaults: Case; runs: Array<Partial<Case> & { id: string }> };
const NOW = new Date(GOLDENS.now);
const ORG = ORG_UUID[1]!;
const TEAM = teamDirectory("team", orgPublicId(ORG));
const APP = "a1parityimageapp00000001";
const SERVICE_PART = "g1paritywebapplication01";
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface Case {
  id: string;
  owner: "application" | "service";
  serverSettings: Record<string, unknown>;
  target: { kind: "volume" | "directory"; uuid: string; name?: string; host_path?: string | null; fs_path?: string };
  backup: Record<string, unknown>;
  storages: Array<Record<string, unknown>>;
  executions: Array<Record<string, unknown>>;
  throttles: string[];
  recovery?: boolean;
  responses: Rule[];
}
interface Process {
  script: string;
  stdin?: string | null;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface GoldenRun {
  thrown: string | null;
  processes: Process[];
  executions: Array<Record<string, unknown>>;
  replicas: Array<Record<string, unknown>>;
  s3: Array<{ method: string; uri: string }>;
  notifications: Array<{ class: string; warning?: string; output?: string; uploadFailed?: boolean; title?: string }>;
  throttles: string[];
  sleeps: number[];
  queued: string[];
}

const merged = (base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object" && !Array.isArray(base[k]) ? merged(base[k] as Record<string, unknown>, v as Record<string, unknown>) : v;
  return out;
};
function caseOf(id: string): Case {
  const run = CASES.runs.find((r) => r.id === id)!;
  const full = merged(CASES.defaults as unknown as Record<string, unknown>, run as Record<string, unknown>) as unknown as Case;
  full.responses = [...(run.responses ?? []), ...CASES.defaults.responses];
  return full;
}

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);
const fixFolder = (f: unknown): unknown => (typeof f === "string" ? f.replace("/volumes/team-1/", `/volumes/${TEAM}/`) : f);

/** The case's world in the fixture's database. Answers the schedule's uuid and the given executions' uuids. */
async function world(db: TransactionalSqlExecutor, c: Case): Promise<{ backupUuid: string; given: Set<string> }> {
  const given = new Set<string>();
  const backupUuid = String(c.backup.uuid);
  await withOrg(db, ORG, async (tx) => {
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false, backup_compression_cpu_percentage = $1 WHERE server_id = 1", [c.serverSettings.backup_compression_cpu_percentage]);
    for (const t of ["volume_backup_s3_replicas", "scheduled_volume_backup_executions", "scheduled_volume_backup_s3_storage", "scheduled_volume_backups", "notification_throttles"]) await tx.execute(`DELETE FROM deploy.${t}`);
    const owner =
      c.owner === "service"
        ? { type: "App\\Models\\ServiceApplication", id: (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.service_applications WHERE uuid = $1", [SERVICE_PART])).rows[0]!.id }
        : { type: "App\\Models\\Application", id: (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.applications WHERE uuid = $1", [APP])).rows[0]!.id };
    const t = c.target;
    let targetType: string;
    let targetId: string;
    if (t.kind === "directory") {
      targetType = "App\\Models\\LocalFileVolume";
      targetId = (await tx.execute<{ id: string }>("INSERT INTO deploy.local_file_volumes (uuid, fs_path, mount_path, is_directory, is_host_file, resource_type, resource_id, org_id) VALUES ($1, $2, '/data', true, false, $3, $4, $5) RETURNING id::text AS id", [t.uuid, t.fs_path, owner.type, owner.id, ORG])).rows[0]!.id;
    } else {
      targetType = "App\\Models\\LocalPersistentVolume";
      targetId = (await tx.execute<{ id: string }>("INSERT INTO deploy.local_persistent_volumes (uuid, name, mount_path, host_path, resource_type, resource_id, org_id) VALUES ($1, $2, '/data', $3, $4, $5, $6) RETURNING id::text AS id", [t.uuid, t.name, t.host_path ?? null, owner.type, owner.id, ORG])).rows[0]!.id;
    }
    const b = (await tx.execute<{ id: string }>("INSERT INTO deploy.scheduled_volume_backups (uuid, backupable_type, backupable_id, frequency, org_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, now(), now()) RETURNING id::text AS id", [backupUuid, targetType, targetId, c.backup.frequency, ORG])).rows[0]!.id;
    for (const [column, value] of Object.entries(c.backup)) {
      if (["uuid", "frequency"].includes(column)) continue;
      await tx.execute(`UPDATE deploy.scheduled_volume_backups SET ${column} = $2 WHERE id = $1`, [b, value]);
    }
    const storageIds: string[] = [];
    for (const s of c.storages) {
      const created = await insertS3Storage(tx, {
        orgId: ORG,
        uuid: String(s.uuid),
        type: "s3",
        name: String(s.name),
        description: null,
        region: String(s.region),
        key: await columnCipher(tx, ORG, TEST_KEK, "s3_storages.key").encrypt(String(s.key)),
        secret: await columnCipher(tx, ORG, TEST_KEK, "s3_storages.secret").encrypt(String(s.secret)),
        bucket: String(s.bucket),
        endpoint: String(s.endpoint),
        usePathStyleEndpoint: (s.use_path_style_endpoint as boolean | undefined) ?? true,
        skipTlsVerification: (s.skip_tls_verification as boolean | undefined) ?? false,
        isUsable: true,
        unusableEmailSent: false,
      });
      storageIds.push(String(created.id));
    }
    if (storageIds.length) {
      await tx.execute("UPDATE deploy.scheduled_volume_backups SET s3_storage_id = $2 WHERE id = $1", [b, storageIds[0]]);
      await syncScheduleS3Storages(tx, "volume", b, storageIds, ORG);
    }
    for (const notification of c.throttles) await tx.execute("INSERT INTO deploy.notification_throttles (notifiable_type, notifiable_id, notification, sent_at, org_id) VALUES ('App\\Models\\ScheduledVolumeBackup', $1, $2, '2026-11-19 10:00:00+00', $3)", [b, notification, ORG]);
    for (const x of c.executions) {
      const r = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.scheduled_volume_backup_executions (uuid, scheduled_volume_backup_id, s3_storage_id, status, size, filename, created_at, updated_at, finished_at, local_storage_deleted, stop_recovery_pending, s3_cleanup_pending, s3_uploaded, org_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $8, $9, $10, $11, $12) RETURNING id::text AS id`,
        [x.uuid, b, storageIds[0] ?? null, x.status, x.size, fixFolder(x.filename), x.created_at, x.local_storage_deleted ?? false, x.stop_recovery_pending ?? false, x.s3_cleanup_pending ?? false, x.replica === undefined ? null : x.replica, ORG],
      );
      given.add(String(x.uuid));
      if (x.replica !== undefined) await tx.execute("INSERT INTO deploy.volume_backup_s3_replicas (execution_id, s3_storage_id, s3_uploaded, s3_storage_deleted, org_id, created_at, updated_at) VALUES ($1, $2, $3, false, $4, $5, $5)", [r.rows[0]!.id, storageIds[0], x.replica, ORG, x.created_at]);
    }
  });
  return { backupUuid, given };
}

/** The fake server: what the case scripts, every process recorded as Coolify's emitter records it. */
function fakeServer(responses: Rule[]) {
  const processes: Process[] = [];
  const fetch: ExecutorFetch = async (_path, init) => {
    let script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    let stdin: string | undefined;
    const piped = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| ([\s\S]*)$/.exec(script);
    if (piped) {
      stdin = Buffer.from(piped[1]!, "base64").toString("utf8");
      script = piped[2]!;
    }
    let answer = { output: "", errorOutput: "", exitCode: 0 };
    for (const rule of responses) {
      if (!script.includes(rule.match)) continue;
      answer = { output: rule.output ?? "", errorOutput: rule.errorOutput ?? "", exitCode: rule.exitCode ?? 0 };
      break;
    }
    const p: Process = { script, ...(stdin !== undefined ? { stdin } : {}) };
    if (answer.output) p.output = answer.output;
    if (answer.errorOutput) p.errorOutput = answer.errorOutput;
    if (answer.exitCode) p.exitCode = answer.exitCode;
    processes.push(p);
    const events: unknown[] = [];
    for (const line of answer.output.replace(/\n$/, "").split("\n")) if (answer.output) events.push({ t: "out", line });
    for (const line of answer.errorOutput.replace(/\n$/, "").split("\n")) if (answer.errorOutput) events.push({ t: "err", line });
    events.push({ t: "exit", code: answer.exitCode });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { fetch, processes };
}

function depsOf(db: TransactionalSqlExecutor, fetch: ExecutorFetch) {
  const sent: Notification[] = [];
  const sleeps: number[] = [];
  const s3: Array<{ method: string; uri: string }> = [];
  const queued: string[] = [];
  const deps: VolumeBackupJobDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    ctx: freeployContext(env),
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => ["discord"] as never,
    dispatchRecovery: async () => void queued.push("VolumeBackupRecoveryJob"),
    s3Http: async (url, init) => {
      const u = new URL(url);
      s3.push({ method: init.method, uri: u.pathname + u.search });
      // DP-234: the connection test's ListObjectsV2 lists nothing.
      if (init.method === "GET") return { status: 200, headers: new Headers({ "content-type": "application/xml" }), body: '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>' };
      return { status: 204, headers: new Headers(), body: "" };
    },
    // DP-234: the real connection test, with the fake storage's localhost (which the endpoint rules refuse, as Coolify's
    // do unless the instance allows it — the emitter did) read as a public host.
    testConnection: (storage) =>
      testS3Connection(
        { endpoint: (storage.endpoint ?? "").replace("//localhost:", "//s3.example.com:"), bucket: storage.bucket, region: storage.region, key: storage.key, secret: storage.secret, usePathStyleEndpoint: storage.use_path_style_endpoint },
        async () => ["93.184.216.34"],
        { http: deps.s3Http!, now: () => NOW, sleep: async () => undefined },
      ),
    now: () => NOW,
    sleep: async (ms) => void sleeps.push(ms),
  };
  return { deps, sent, sleeps, s3, queued };
}

const steps = (): VolumeBackupSteps & { names: string[] } => {
  const names: string[] = [];
  return { names, do: async (name, fn) => (names.push(name), JSON.parse(JSON.stringify(await fn())) as string) };
};

const withoutSignature = (text: string): string => text.replace(/X-Amz-Signature=[0-9a-f]{64}/g, "X-Amz-Signature={{signature}}");

/**
 * Coolify's processes without what Freeploy leaves out: mc's --resolve pin of the endpoint's address (also inside the
 * streaming script, where it is quoted again), curl's resolve line, and SshRetryHandler's second and third attempt of
 * a command the SSH connection failed (exit 255; the executor has its own connection handling).
 */
function coolifyProcesses(golden: Process[]): Process[] {
  const out: Process[] = [];
  for (const p of golden) {
    const q: Process = {
      ...p,
      script: p.script.replace(/ --resolve '\\''[^']*'\\''/g, "").replace(/ --resolve '[^']*'/g, ""),
      ...(typeof p.stdin === "string" ? { stdin: withoutSignature(p.stdin.replace(/^resolve = "[^"\n]*"\n/m, "")) } : {}),
    };
    if (q.stdin === null) delete q.stdin;
    const last = out[out.length - 1];
    if (last && q.exitCode === 255 && JSON.stringify(last) === JSON.stringify(q)) continue;
    out.push(q);
  }
  return out;
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("VolumeBackupJob and VolumeBackupRecoveryJob, replayed against Coolify's", () => {
  it.each(Object.keys(GOLDENS.runs))("%s", async (id) => {
    const c = caseOf(id);
    const golden = GOLDENS.runs[id]!;
    await fixture.inCase(async (db) => {
      const { backupUuid, given } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps, sent, sleeps, s3, queued } = depsOf(db, server.fetch);
      if (c.recovery) await recoverVolumeBackupExecution(deps, ORG, String(c.executions[0]!.uuid));
      else await runVolumeBackupJob(steps(), deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "manual" });

      const executions = await rows(
        db,
        `SELECT x.*, s.uuid AS s3_storage FROM deploy.scheduled_volume_backup_executions x LEFT JOIN deploy.s3_storages s ON s.id = x.s3_storage_id ORDER BY x.id`,
      );
      const masks: Array<[string, string]> = [[`/volumes/${TEAM}/`, "/volumes/{{team}}/"], [`/volumes/${TEAM}'`, "/volumes/{{team}}'"]];
      let n = 0;
      for (const x of executions) if (!given.has(String(x.uuid))) masks.push([String(x.uuid), `{{execution:${++n}}}`]);
      const mask = (text: unknown): string | null => (text === null || text === undefined ? null : masks.reduce((t, [from, to]) => t.split(from).join(to), String(text)));

      expect(server.processes.map((p) => ({ ...p, script: mask(p.script)!, ...(p.stdin !== undefined ? { stdin: withoutSignature(mask(p.stdin)!) } : {}) }))).toEqual(coolifyProcesses(golden.processes));
      expect(
        executions.map((x) => ({
          uuid: mask(x.uuid),
          status: x.status,
          message: mask(x.message),
          size: String(x.size),
          filename: mask(x.filename),
          s3_storage: x.s3_storage,
          s3_uploaded: x.s3_uploaded,
          s3_storage_deleted: x.s3_storage_deleted,
          local_storage_deleted: x.local_storage_deleted,
          stop_recovery_pending: x.stop_recovery_pending,
          s3_cleanup_pending: x.s3_cleanup_pending,
          stop_container_ids: typeof x.stop_container_ids === "string" ? JSON.parse(x.stop_container_ids) : x.stop_container_ids,
          recovery_error: x.recovery_error,
          recovery_needs_attention: x.recovery_needs_attention,
          finished: x.finished_at !== null,
        })),
      ).toEqual(golden.executions);
      const replicas = await rows(db, "SELECT x.uuid AS execution, s.uuid AS storage, r.s3_uploaded, r.s3_storage_deleted, r.message FROM deploy.volume_backup_s3_replicas r JOIN deploy.scheduled_volume_backup_executions x ON x.id = r.execution_id LEFT JOIN deploy.s3_storages s ON s.id = r.s3_storage_id ORDER BY r.id");
      expect(replicas.map((r) => ({ ...r, execution: mask(r.execution), message: mask(r.message) }))).toEqual(golden.replicas);
      const kinds: Record<string, string> = { VolumeBackupSuccess: "VolumeBackup\\BackupSuccess", VolumeBackupFailed: "VolumeBackup\\BackupFailed", VolumeBackupRecoveryFailed: "VolumeBackup\\RecoveryFailed" };
      expect(sent.map((x) => kinds[x.kind] ?? x.kind)).toEqual(golden.notifications.map((x) => x.class));
      const throttles = await rows(db, "SELECT notification FROM deploy.notification_throttles ORDER BY id");
      expect(throttles.map((t) => String(t.notification).replace("App\\Notifications\\", ""))).toEqual(golden.throttles);
      expect(sleeps).toEqual(golden.sleeps);
      expect(queued).toEqual(golden.queued);
      // DP-234: the connection test's listing before each upload or stream, and the deletes.
      expect(s3.map((r) => ({ method: r.method, uri: mask(r.uri) }))).toEqual(golden.s3);
    });
  });
});

describe("the job's own rules", () => {
  it("tells its parameters apart and names its Workflow instances", () => {
    expect(isVolumeBackupJob({ orgId: ORG, volumeBackup: "vb", trigger: "manual" })).toBe(true);
    expect(isVolumeBackupJob({ orgId: ORG, backup: "x", trigger: "manual" })).toBe(false);
    expect(isVolumeBackupRecoveryJob({ orgId: ORG, volumeBackupRecovery: "x" })).toBe(true);
    const at = new Date("2026-11-20T00:04:30Z");
    expect(volumeBackupJobInstanceId("vb", at, "scheduled")).toBe(volumeBackupJobInstanceId("vb", new Date("2026-11-20T00:04:00Z"), "scheduled"));
    // One recovery per execution and 5 minutes from the cron (Cache::add of dispatchCacheKey()).
    expect(volumeBackupRecoveryInstanceId("x", new Date("2026-11-20T00:01:00Z"), false)).toBe(volumeBackupRecoveryInstanceId("x", new Date("2026-11-20T00:04:59Z"), false));
    expect(volumeBackupRecoveryInstanceId("x", new Date("2026-11-20T00:01:00Z"), false)).not.toBe(volumeBackupRecoveryInstanceId("x", new Date("2026-11-20T00:05:00Z"), false));
  });

  it("a run while another holds the schedule's lock does nothing (WithoutOverlapping ->dontRelease())", async () => {
    const c = caseOf("volume.default");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      const id = (await rows(db, "SELECT id::text AS id FROM deploy.scheduled_volume_backups WHERE uuid = $1", [backupUuid]))[0]!.id as string;
      await withOrg(db, ORG, (tx) => acquireCacheLock(tx, ORG, volumeBackupLockKey(id), "other", 600));
      const server = fakeServer(c.responses);
      const { deps } = depsOf(db, server.fetch);
      expect(await runVolumeBackupJob(steps(), deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "scheduled" })).toEqual({ ran: false, ok: false });
      expect(server.processes).toEqual([]);
      // A recovery waits for the same lock.
      expect(await runVolumeBackupRecoveryJob(steps(), deps, { orgId: ORG, volumeBackupRecovery: "nope" })).toEqual({ recovered: false, category: null });
    });
  });

  it("releases the lock after a run, and no step answers a storage's key", async () => {
    const c = caseOf("volume.s3");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps } = depsOf(db, server.fetch);
      const answers: string[] = [];
      const s = { do: async (_n: string, fn: () => Promise<string>) => (answers.push(await fn()), answers[answers.length - 1]!) };
      expect(await runVolumeBackupJob(s, deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "manual" })).toEqual({ ran: true, ok: true });
      for (const secret of ["AKIAEXAMPLEKEY", "s3cr3tS3cr3tS3cr3t"]) expect(answers.join("\n")).not.toContain(secret);
      expect(server.processes.filter((p) => !p.stdin).map((p) => p.script).join("\n")).not.toContain("s3cr3t");
      expect(await rows(db, "SELECT key FROM deploy.database_operation_cache WHERE key LIKE 'laravel-queue-overlap:volume-backup-%'")).toEqual([]);
    });
  });

  it("a schedule whose target is gone fails with Coolify's message and BackupFailed", async () => {
    const c = caseOf("volume.default");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      await rows(db, "DELETE FROM deploy.local_persistent_volumes WHERE uuid = $1", [c.target.uuid]);
      const server = fakeServer(c.responses);
      const { deps, sent } = depsOf(db, server.fetch);
      expect(await runVolumeBackupJob(steps(), deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "manual" })).toEqual({ ran: false, ok: false });
      expect(server.processes).toEqual([]);
      expect(sent.map((n) => n.kind)).toEqual(["VolumeBackupFailed"]);
    });
  });

  it("DP-234: a storage whose connection test fails gets no upload: the replica records the error, the storage is unusable", async () => {
    const c = caseOf("volume.s3");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps, s3 } = depsOf(db, server.fetch);
      const http = deps.s3Http!;
      deps.s3Http = async (url, init) =>
        init.method === "GET" ? (s3.push({ method: "GET", uri: new URL(url).pathname }), { status: 403, headers: new Headers({ "content-type": "application/xml" }), body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>' }) : http(url, init);
      expect(await runVolumeBackupJob(steps(), deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "manual" })).toEqual({ ran: true, ok: true });
      // The upload's failure is the execution's warning (Coolify's), not the backup's failure; no helper was started for
      // the upload, and no `mc cp` ran.
      expect(server.processes.some((p) => p.script.includes("volume-upload-") || p.script.includes("mc cp"))).toBe(false);
      const replicas = await rows(db, "SELECT r.s3_uploaded, r.message FROM deploy.volume_backup_s3_replicas r ORDER BY r.id");
      expect(replicas).toHaveLength(1);
      expect(replicas[0]).toMatchObject({ s3_uploaded: false });
      expect(String(replicas[0]!.message)).toContain("Access Denied");
      expect(await rows(db, "SELECT is_usable FROM deploy.s3_storages WHERE uuid = 'st0000000000000000000001'")).toEqual([{ is_usable: false }]);
    });
  });

  it("DP-325: an SFTP storage gets the archive with rclone (its private key as key_pem); its copies outside the retention go with rclone deletefile", async () => {
    // A storage of the schedule's own server reaches it: no S3 request, no MinIO client.
    const old = "/data/coolify/backups/volumes/team-1/vol000000000000000000001/volume-appdata-1795000000.tar.gz";
    const c = { ...caseOf("volume.s3"), executions: [{ uuid: "old00000000000000000001", status: "success", size: 100, filename: old, created_at: "2026-11-18 00:00:00", local_storage_deleted: true, replica: true }] } as Case;
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      await rows(
        db,
        "UPDATE deploy.s3_storages SET type = 'sftp', bucket = '', endpoint = 'sftp://files.example.com:23/home/backups', sftp_host_key = 'ssh-ed25519 AAAAC3NzaPinned', private_key_id = (SELECT private_key_id FROM deploy.servers LIMIT 1)",
      );
      // One copy older than the retention of 1 on the storage.
      await rows(db, "UPDATE deploy.scheduled_volume_backups SET retention_amount_s3 = 1");
      const server = fakeServer(c.responses);
      const { deps, s3 } = depsOf(db, server.fetch);
      expect(await runVolumeBackupJob(steps(), deps, { orgId: ORG, volumeBackup: backupUuid, trigger: "manual" })).toEqual({ ran: true, ok: true });
      // The old copy deleted from the storage, its execution with nothing left gone; the new copy uploaded.
      expect(await rows(db, "SELECT r.s3_uploaded, r.s3_storage_deleted, r.message FROM deploy.volume_backup_s3_replicas r ORDER BY r.id")).toEqual([{ s3_uploaded: true, s3_storage_deleted: false, message: null }]);
      const deletes = server.processes.filter((p) => p.script.includes(" deletefile "));
      expect(deletes).toHaveLength(1);
      expect(deletes[0]!.script).toMatch(/^docker exec 'rclone-delete-[a-z0-9]+' sh -c 'rclone --config \/tmp\/rclone\.conf --contimeout 15s deletefile '\\''storage:\/home\/backups\/data\/coolify\/backups\/volumes\/[^/]+\/vol000000000000000000001\/volume-appdata-1795000000\.tar\.gz'\\''; rc=\$\?; /);
      const execution = (await rows(db, "SELECT uuid, filename FROM deploy.scheduled_volume_backup_executions ORDER BY id DESC LIMIT 1"))[0]!;
      const container = `volume-upload-${String(execution.uuid)}`;
      const file = String(execution.filename);
      const scripts = server.processes.map((p) => p.script);
      expect(scripts).toContain(
        `docker rm -f '${container}' >/dev/null 2>&1 || true\ndocker run -d --rm --name '${container}' --label coolify.type=rclone --mount 'type=bind,source=${file},target=${file},readonly' --entrypoint sleep 'docker.io/rclone/rclone:1.75.2@sha256:2687085f718d3c628f7fdfb77c52a1d344332aed543110bb88088f2c70d43eb5' 36300 >/dev/null`,
      );
      expect(scripts).toContain(`docker exec '${container}' rclone --config /tmp/rclone.conf --contimeout 15s 'copyto' '${file}' 'storage:/home/backups/${file.replace(/^\//, "")}'`);
      expect(scripts).toContain(`docker rm -f '${container}' >/dev/null 2>&1 || true`);
      const config = server.processes.find((p) => p.script === `docker exec -i '${container}' sh -c 'umask 077 && cat > /tmp/rclone.conf'`)!;
      expect(config.stdin).toMatch(/^\[storage\]\ntype = sftp\nhost = files\.example\.com\nport = 23\nshell_type = none\nhost_keys = ssh-ed25519 AAAAC3NzaPinned\nuser = AKIAEXAMPLEKEY\nkey_pem = -----BEGIN [A-Z ]*PRIVATE KEY-----\\n.+\\n-----END [A-Z ]*PRIVATE KEY-----\n$/);
      // No S3 request: neither the connection test nor an upload.
      expect(s3).toEqual([]);
      expect(scripts.some((p) => p.includes("mc "))).toBe(false);
    });
  });

  it("executionsOutsideRetention(): the amount, the days before now and the storage limit keeping the newest", () => {
    const x = (id: string, day: number, size = 100) => ({ id, filename: `/f${id}`, size: String(size), created_at: `2026-11-${String(day).padStart(2, "0")}T10:00:00Z` });
    const list = [x("4", 20), x("3", 19), x("2", 15), x("1", 10)];
    expect(volumeExecutionsOutsideRetention(list, 2, 0, 0, NOW).map((e) => e.id)).toEqual(["2", "1"]);
    expect(volumeExecutionsOutsideRetention(list, 0, 3, 0, NOW).map((e) => e.id)).toEqual(["2", "1"]);
    expect(volumeExecutionsOutsideRetention(list, 0, 0, 250 / 1024 ** 3, NOW).map((e) => e.id)).toEqual(["2", "1"]);
    expect(volumeExecutionsOutsideRetention(list, 0, 0, 0, NOW)).toEqual([]);
  });
});
