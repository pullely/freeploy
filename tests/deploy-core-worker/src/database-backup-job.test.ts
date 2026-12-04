// DP-145: DatabaseBackupJob (databases/backup-job.ts) replayed against Coolify's own run of it
// (fixtures/database-backups/goldens.json, emitted by emit.php from Coolify's PHP). Each case's world — the database,
// its schedule, S3 storages and earlier executions — is made in the API fixture's database (PGlite, migrations at
// head), the job runs over a fake SSH executor that answers what the case scripts, and every SSH process, every
// execution row, every S3 replica, the notifications, their throttles, the retry sleeps and the S3 deletes must be
// Coolify's. Then the cron's due-time math and its one-run-per-occurrence dispatch, Back up now, and the retention.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  backupDirectory,
  BACKUP_JOB_MESSAGES,
  backupJobInstanceId,
  dumpCommands,
  executionsOutsideRetention,
  isBackupJob,
  runBackupJob,
  teamDirectory,
  writeBackupFileAsRoot,
  type BackupJobDeps,
  type BackupSteps,
} from "@deploy-core-worker/databases/backup-job";
import { CATCH_UP_WINDOW_MINUTES, dispatchScheduledBackups } from "@deploy-core-worker/databases/backup-schedule";
import { backupNow, BackupError, type DatabaseBackupStore } from "@deploy-core-worker/databases/backups";
import { dueCronOccurrence } from "@deploy-core-worker/helpers/cron";
import { deleteObjectRequest } from "@deploy-core-worker/s3-storages/objects";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import { orgPublicId } from "@deploy-core-worker/ids";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { asPlatformAdmin, DATABASE_TABLES, insertDatabaseBackup, insertS3Storage, listScheduledBackupsToRun, listScheduledServiceDatabaseBackupsToRun, setDatabaseBackupPrimaryStorage, syncScheduleS3Storages, withOrg, type DatabaseEngine } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/database-backups/goldens.json"), "utf8")) as { now: string; runs: Record<string, GoldenRun> };
const CASES = JSON.parse(readFileSync(resolve(here, "../fixtures/database-backups/cases.json"), "utf8")) as { defaults: Case; runs: Array<Partial<Case> & { id: string }> };
const NOW = new Date(GOLDENS.now);
const ORG = ORG_UUID[1]!;
const TEAM = teamDirectory("team", orgPublicId(ORG));
const DB_UUID = "db0000000000000000000001";
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
  sequence?: Array<Omit<Rule, "match" | "sequence">>;
}
interface Case {
  id: string;
  engine: DatabaseEngine | "service";
  /** DP-197: a service's database (engine "service"). */
  service?: { name: string };
  serviceDatabase?: { name: string; image: string; status: string; custom_type?: string };
  destination?: { network?: string };
  serverSettings: Record<string, unknown>;
  database: Record<string, string>;
  backup: Record<string, unknown>;
  storages: Array<Record<string, unknown>>;
  executions: Array<Record<string, unknown>>;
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
  backup: { save_s3: boolean; s3_storage: string | null };
  s3: Array<{ method: string; uri: string }>;
  notifications: Array<{ class: string; database_name?: string }>;
  throttles: string[];
  sleeps: number[];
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

/** The fixture's database of each engine (org 1, server 1). */
const FIXTURE_DATABASES: Partial<Record<DatabaseEngine, string>> = { postgresql: "b1paritypostgres00000001", mongodb: "b3paritymongodb000000003", mysql: "b4paritymysql00000000004", mariadb: "b5paritymariadb000000005", clickhouse: "b8parityclickhouse000008" };
/** What Coolify's models default to (the columns the cases leave). */
const MODEL_DEFAULTS: Partial<Record<DatabaseEngine, Record<string, string>>> = {
  postgresql: { postgres_user: "postgres", postgres_db: "postgres" },
  mysql: { mysql_database: "default", mysql_user: "mysql" },
  mariadb: { mariadb_database: "default", mariadb_user: "mariadb" },
  mongodb: { mongo_initdb_root_username: "root" },
  clickhouse: { clickhouse_db: "default", clickhouse_admin_user: "default" },
};

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

/** The case's world in the fixture's database: the database, its schedule, storages and executions. Answers the schedule's uuid. */
async function world(db: TransactionalSqlExecutor, c: Case): Promise<{ backupUuid: string; given: Set<string> }> {
  const given = new Set<string>();
  const backupUuid = String(c.backup.uuid);
  await withOrg(db, ORG, async (tx) => {
    await tx.execute("UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false, backup_compression_cpu_percentage = $1 WHERE server_id = 1", [c.serverSettings.backup_compression_cpu_percentage]);
    await tx.execute("UPDATE deploy.standalone_dockers SET network = $1 WHERE id = 1", [c.destination?.network ?? "coolify"]);
    let id: string;
    let morphClass: string;
    if (c.engine === "service") {
      // emit.php's Service on the destination (server 1) and its ServiceDatabase.
      const environment = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.environments ORDER BY id LIMIT 1")).rows[0]!.id;
      const service = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.services (uuid, name, environment_id, server_id, destination_id, destination_type, docker_compose_raw, org_id) VALUES ('svc0000000000000000000001', $1, $2, 1, 1, 'App\Models\StandaloneDocker', 'services: {}', $3) RETURNING id::text AS id`,
        [c.service!.name, environment, ORG],
      );
      const d = c.serviceDatabase!;
      id = (await tx.execute<{ id: string }>("INSERT INTO deploy.service_databases (uuid, name, image, status, custom_type, service_id, org_id) VALUES ('sdb0000000000000000000001', $1, $2, $3, $4, $5, $6) RETURNING id::text AS id", [d.name, d.image, d.status, d.custom_type ?? null, service.rows[0]!.id, ORG])).rows[0]!.id;
      morphClass = "App\\Models\\ServiceDatabase";
    } else {
      const table = DATABASE_TABLES[c.engine];
      const columns: Record<string, string> = { ...MODEL_DEFAULTS[c.engine], ...c.database };
      id = (await tx.execute<{ id: string }>(`SELECT id::text AS id FROM deploy.${table.table} WHERE uuid = $1`, [FIXTURE_DATABASES[c.engine]!])).rows[0]!.id;
      await tx.execute(`UPDATE deploy.${table.table} SET uuid = $2${table.enableSsl ? ", enable_ssl = false" : ""} WHERE id = $1`, [id, DB_UUID]);
      for (const [column, value] of Object.entries(columns)) {
        const stored = table.encrypted.includes(column) ? await columnCipher(tx, ORG, TEST_KEK, `${table.table}.${column}`).encrypt(value) : value;
        await tx.execute(`UPDATE deploy.${table.table} SET ${column} = $2 WHERE id = $1`, [id, stored]);
      }
      morphClass = table.morphClass;
    }
    await tx.execute("DELETE FROM deploy.database_backup_s3_replicas");
    await tx.execute("DELETE FROM deploy.scheduled_database_backup_executions");
    await tx.execute("DELETE FROM deploy.scheduled_database_backup_s3_storage");
    await tx.execute("DELETE FROM deploy.scheduled_database_backups");
    const b = await insertDatabaseBackup(tx, { orgId: ORG, uuid: backupUuid, frequency: String(c.backup.frequency), databaseType: morphClass, databaseId: id, databasesToBackup: (c.backup.databases_to_backup as string | null) ?? null });
    for (const [column, value] of Object.entries(c.backup)) {
      if (["uuid", "frequency", "databases_to_backup", "enabled"].includes(column)) continue;
      await tx.execute(`UPDATE deploy.scheduled_database_backups SET ${column} = $2 WHERE id = $1`, [b.id, value]);
    }
    const storageIds: Array<string | number> = [];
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
      storageIds.push(created.id);
    }
    if (storageIds.length) {
      await setDatabaseBackupPrimaryStorage(tx, b.id, storageIds[0]!);
      await syncScheduleS3Storages(tx, "database", b.id, storageIds, ORG);
    }
    for (const x of c.executions) {
      const filename = typeof x.filename === "string" ? x.filename.replace("/databases/team-1/", `/databases/${TEAM}/`) : null;
      const r = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.scheduled_database_backup_executions (uuid, scheduled_database_backup_id, status, size, filename, database_name, created_at, updated_at, finished_at, local_storage_deleted, s3_uploaded, org_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $7, $8, $9, $10) RETURNING id::text AS id`,
        [x.uuid, b.id, x.status, x.size, filename, x.database_name, x.created_at, x.local_storage_deleted ?? false, x.replica ? true : null, ORG],
      );
      given.add(String(x.uuid));
      if (x.replica) await tx.execute("INSERT INTO deploy.database_backup_s3_replicas (execution_id, s3_storage_id, s3_uploaded, s3_storage_deleted, org_id, created_at, updated_at) VALUES ($1, $2, true, false, $3, $4, $4)", [r.rows[0]!.id, storageIds[0], ORG, x.created_at]);
    }
  });
  return { backupUuid, given };
}

/** The fake server: what the case scripts, every process recorded as Coolify's emitter records it. */
function fakeServer(responses: Rule[]) {
  const processes: Process[] = [];
  const matched = new Map<number, number>();
  const fetch: ExecutorFetch = async (_path, init) => {
    let script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    let stdin: string | undefined;
    // withStdin(): `echo '<base64>' | base64 -d | <command>` is the command with that stdin.
    const piped = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| ([\s\S]*)$/.exec(script);
    if (piped) {
      stdin = Buffer.from(piped[1]!, "base64").toString("utf8");
      script = piped[2]!;
    }
    let answer = { output: "", errorOutput: "", exitCode: 0 };
    for (const [i, rule] of responses.entries()) {
      if (!script.includes(rule.match)) continue;
      const n = (matched.get(i) ?? 0) + 1;
      matched.set(i, n);
      const given = rule.sequence ? (rule.sequence[n - 1] ?? rule.sequence[rule.sequence.length - 1]!) : rule;
      answer = { output: given.output ?? "", errorOutput: given.errorOutput ?? "", exitCode: given.exitCode ?? 0 };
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
  const deps: BackupJobDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fetch,
    secret: TEST_KEK,
    ctx: freeployContext(env),
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => ["discord"] as never,
    s3Http: async (url, init) => {
      const u = new URL(url);
      s3.push({ method: init.method, uri: u.pathname + u.search });
      return { status: 204, headers: new Headers(), body: "" };
    },
    now: () => NOW,
    sleep: async (ms) => void sleeps.push(ms),
  };
  return { deps, sent, sleeps, s3 };
}

const steps = (): BackupSteps & { names: string[] } => {
  const names: string[] = [];
  return { names, do: async (name, fn) => (names.push(name), JSON.parse(JSON.stringify(await fn())) as string) };
};

/**
 * A presigned URL's signature covers the object key, which holds the team's folder and the execution's uuid of the run
 * that signed it: compared as a placeholder here (fixtures/s3/curl-transfer-goldens.json holds the signatures).
 */
const withoutSignature = (text: string): string => text.replace(/X-Amz-Signature=[0-9a-f]{64}/g, "X-Amz-Signature={{signature}}");

/** Coolify's processes without what Freeploy leaves out: mc's --resolve pin and curl's resolve line of the endpoint's address. */
const withoutResolve = (p: Process): Process => ({
  ...p,
  script: p.script.replace(/ --resolve '[^']*'/g, ""),
  ...(typeof p.stdin === "string" ? { stdin: withoutSignature(p.stdin.replace(/^resolve = "[^"\n]*"\n/m, "")) } : {}),
});

/**
 * DP-197: Coolify reads a service database's environment once; each database's step reads it again for the passwords
 * (no step answers them). The processes are compared without those reads after the first.
 */
function withoutRereads(c: Case, processes: Process[]): Process[] {
  if (c.engine !== "service") return processes;
  const read = processes[0]?.script;
  return processes.filter((p, i) => i === 0 || p.script !== read);
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("DatabaseBackupJob, replayed against Coolify's", () => {
  const replayed = Object.keys(GOLDENS.runs).filter((id) => !id.startsWith("sqlite."));
  it.each(replayed)("%s", async (id) => {
    const c = caseOf(id);
    const golden = GOLDENS.runs[id]!;
    await fixture.inCase(async (db) => {
      const { backupUuid, given } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps, sent, sleeps, s3 } = depsOf(db, server.fetch);
      await runBackupJob(steps(), deps, { orgId: ORG, backup: backupUuid, trigger: "manual" });

      const executions = await rows(db, "SELECT x.* FROM deploy.scheduled_database_backup_executions x ORDER BY x.id");
      const masks: Array<[string, string]> = [[`/databases/${TEAM}/`, "/databases/{{team}}/"], [`/databases/${TEAM}'`, "/databases/{{team}}'"]];
      let n = 0;
      for (const x of executions) if (!given.has(String(x.uuid))) masks.push([String(x.uuid), `{{execution:${++n}}}`]);
      const mask = (text: unknown): string | null => (text === null || text === undefined ? null : masks.reduce((t, [from, to]) => t.split(from).join(to), String(text)));

      expect(withoutRereads(c, server.processes).map((p) => ({ ...p, script: mask(p.script)!, ...(p.stdin !== undefined ? { stdin: withoutSignature(mask(p.stdin)!) } : {}) }))).toEqual(golden.processes.map(withoutResolve).map((p) => (p.stdin === null ? { ...p, stdin: undefined } : p)).map((p) => JSON.parse(JSON.stringify(p)) as Process));
      expect(
        executions.map((x) => ({
          uuid: mask(x.uuid),
          database_name: x.database_name,
          status: x.status,
          message: mask(x.message),
          size: x.size === null ? null : String(x.size),
          filename: mask(x.filename),
          s3_uploaded: x.s3_uploaded,
          local_storage_deleted: x.local_storage_deleted,
          finished: x.finished_at !== null,
        })),
      ).toEqual(golden.executions);
      const replicas = await rows(db, "SELECT x.uuid AS execution, r.s3_uploaded, r.s3_storage_deleted, r.message FROM deploy.database_backup_s3_replicas r JOIN deploy.scheduled_database_backup_executions x ON x.id = r.execution_id ORDER BY r.id");
      expect(replicas.map((r) => ({ ...r, execution: mask(r.execution), message: mask(r.message) }))).toEqual(golden.replicas);
      const backup = (await rows(db, "SELECT b.save_s3, s.uuid AS s3_storage FROM deploy.scheduled_database_backups b LEFT JOIN deploy.s3_storages s ON s.id = b.s3_storage_id"))[0]!;
      expect(backup).toEqual(golden.backup);
      expect(sent.map((x) => x.kind)).toEqual(golden.notifications.map((x) => x.class));
      const throttles = await rows(db, "SELECT notification FROM deploy.notification_throttles WHERE notifiable_type = 'App\\Models\\ScheduledDatabaseBackup' ORDER BY id");
      expect(throttles.map((t) => String(t.notification).split("\\").pop())).toEqual(golden.throttles);
      expect(sleeps).toEqual(golden.sleeps);
      // The connection test's listing is not ported (Freeploy uploads without it); the retention's deletes are.
      expect(s3.map((r) => ({ method: r.method, uri: mask(r.uri) }))).toEqual(golden.s3.filter((r) => r.method === "DELETE"));
    });
  });

  it("SQLite's dumps are Coolify's (the fixture has no SQLite database to run them on)", () => {
    const golden = GOLDENS.runs["sqlite.default"]!;
    const dir = backupDirectory("{{team}}", "lite", DB_UUID);
    const dumps = ["app.db", "other.db"].map((name, i) => {
      const location = `${dir}/sqlite-backup-${name}-${Math.floor(NOW.getTime() / 1000)}-{{execution:${i + 1}}}.gz`;
      return writeBackupFileAsRoot(dumpCommands({ engine: "sqlite", container: DB_UUID, image: null, dumpAll: false, backupDir: dir, backupLocation: location, values: {}, cpuPercentage: 25, helperImage: "docker.io/coollabsio/coolify-helper:1.0.19" }, name), location).join("\n");
    });
    expect([golden.processes[0]!.script, golden.processes[2]!.script]).toEqual(dumps);
  });
});

describe("the job's own rules", () => {
  it("a database that does not run takes no backup, and a run's parameters are told apart", async () => {
    expect(GOLDENS.runs["postgresql.not-running"]!.processes).toEqual([]);
    expect(isBackupJob({ orgId: ORG, backup: "x", trigger: "manual" })).toBe(true);
    expect(isBackupJob({ orgId: ORG, resource: "database", job: "start", uuid: "x" })).toBe(false);
  });

  it("no step answers a password or a storage's key", async () => {
    const c = caseOf("postgresql.s3");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      const server = fakeServer(c.responses);
      const { deps } = depsOf(db, server.fetch);
      const answers: string[] = [];
      await runBackupJob({ do: async (_n, fn) => (answers.push(await fn()), answers[answers.length - 1]!) }, deps, { orgId: ORG, backup: backupUuid, trigger: "manual" });
      for (const secret of ["AKIAEXAMPLEKEY", "s3cr3tS3cr3tS3cr3t", "S3cretPass"]) expect(answers.join("\n")).not.toContain(secret);
      // The key and the secret reach the server only on the alias command's stdin.
      const alias = server.processes.find((p) => p.script.includes("mc alias set"))!;
      expect(alias.stdin).toBe("AKIAEXAMPLEKEY\ns3cr3tS3cr3tS3cr3t\n");
      expect(server.processes.filter((p) => p !== alias).map((p) => p.script).join("\n")).not.toContain("s3cr3t");
    });
  });

  it("DP-313: an SFTP storage is uploaded to with rclone in a container on the server (it failed with 'not available yet')", async () => {
    const c = caseOf("postgresql.s3");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.s3_storages SET type = 'sftp', bucket = '', endpoint = 'sftp://files.example.com:23/home/backups', sftp_host_key = 'ssh-ed25519 AAAAC3NzaPinned'"));
      const server = fakeServer(c.responses);
      const { deps } = depsOf(db, server.fetch);
      await runBackupJob(steps(), deps, { orgId: ORG, backup: backupUuid, trigger: "manual" });
      const replicas = await rows(db, "SELECT r.s3_uploaded, r.message FROM deploy.database_backup_s3_replicas r ORDER BY r.id");
      expect(replicas).toEqual([{ s3_uploaded: true, message: null }]);
      const start = server.processes.find((p) => p.script.includes("rclone/rclone"))!;
      const file = /--mount 'type=bind,source=([^,]+),target=\1,readonly'/.exec(start.script)![1]!;
      const container = /--name '(backup-of-[^']+)'/.exec(start.script)![1]!;
      expect(start.script).toBe(
        `docker rm -f '${container}' >/dev/null 2>&1 || true\ndocker run -d --rm --name '${container}' --label coolify.type=rclone --mount 'type=bind,source=${file},target=${file},readonly' --network 'coolify' --entrypoint sleep 'docker.io/rclone/rclone:1.75.2@sha256:2687085f718d3c628f7fdfb77c52a1d344332aed543110bb88088f2c70d43eb5' ${start.script.match(/ (\d+) >\/dev\/null$/)![1]} >/dev/null`,
      );
      // The config, with the password obscured, only on the stdin of the command that writes it.
      const config = server.processes.find((p) => p.script.includes("cat > /tmp/rclone.conf"))!;
      expect(config.script).toBe(`docker exec -i '${container}' sh -c 'umask 077 && cat > /tmp/rclone.conf'`);
      expect(config.stdin).toMatch(/^\[storage\]\ntype = sftp\nhost = files\.example\.com\nport = 23\nshell_type = none\nhost_keys = ssh-ed25519 AAAAC3NzaPinned\nuser = AKIAEXAMPLEKEY\npass = [A-Za-z0-9_-]+\n$/);
      expect(server.processes.map((p) => `${p.script}\n${p.stdin ?? ""}`).join("\n")).not.toContain("s3cr3tS3cr3tS3cr3t");
      expect(server.processes.map((p) => p.script)).toContain(`docker exec '${container}' rclone --config /tmp/rclone.conf --contimeout 15s 'copyto' '${file}' 'storage:/home/backups/${file.replace(/^\//, "")}'`);
      expect(server.processes.some((p) => p.script.includes("mc "))).toBe(false);
    });
  });

  it("DP-325: an SFTP storage that logs in with a private key of the org gets it as key_pem, not the password", async () => {
    const c = caseOf("postgresql.s3");
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, c);
      await withOrg(db, ORG, (tx) =>
        tx.execute("UPDATE deploy.s3_storages SET type = 'sftp', bucket = '', endpoint = 'sftp://files.example.com:23/home/backups', sftp_host_key = 'ssh-ed25519 AAAAC3NzaPinned', private_key_id = (SELECT private_key_id FROM deploy.servers LIMIT 1)"),
      );
      const server = fakeServer(c.responses);
      const { deps } = depsOf(db, server.fetch);
      await runBackupJob(steps(), deps, { orgId: ORG, backup: backupUuid, trigger: "manual" });
      expect(await rows(db, "SELECT r.s3_uploaded, r.message FROM deploy.database_backup_s3_replicas r ORDER BY r.id")).toEqual([{ s3_uploaded: true, message: null }]);
      const config = server.processes.find((p) => p.script.includes("cat > /tmp/rclone.conf"))!;
      expect(config.stdin).toMatch(/\nuser = AKIAEXAMPLEKEY\nkey_pem = -----BEGIN [A-Z ]*PRIVATE KEY-----\\n.+\\n-----END [A-Z ]*PRIVATE KEY-----\n$/);
      expect(config.stdin).not.toContain("pass = ");
    });
  });

  it("another org's schedule is not found", async () => {
    await fixture.inCase(async (db) => {
      const { deps } = depsOf(db, fakeServer([]).fetch);
      const result = await runBackupJob(steps(), deps, { orgId: ORG_UUID[2]!, backup: "c1paritypgbackup00000001", trigger: "scheduled" });
      expect(result).toEqual({ ran: false, results: [] });
    });
  });

  it("backupExecutionsOutsideRetention(): amount and days per database, the storage limit keeping each newest", () => {
    const x = (id: string, name: string, day: number, size = 100) => ({ id, database_name: name, filename: `/f${id}`, size: String(size), created_at: `2026-11-${String(day).padStart(2, "0")}T10:00:00Z` });
    const list = [x("5", "a", 20), x("4", "b", 19), x("3", "a", 18), x("2", "a", 10), x("1", "old", 9)];
    expect(executionsOutsideRetention(list, 2, null, null, ["a", "b"]).map((e) => e.id)).toEqual(["2", "1"]);
    expect(executionsOutsideRetention(list, null, 5, null, ["a", "b"]).map((e) => e.id)).toEqual(["2", "1"]);
    expect(executionsOutsideRetention(list, null, null, 200 / 1024 ** 3, ["a", "b"]).map((e) => e.id)).toEqual(["1"]);
    expect(executionsOutsideRetention(list, 0, 0, 0, null)).toEqual([]);
  });

  it("a DeleteObject is addressed as the S3 disk addresses its key", () => {
    const c = { endpoint: "https://s3.example.com", bucket: "my-bucket", region: "eu-central-1", key: "k", secret: "s", usePathStyleEndpoint: true };
    expect(deleteObjectRequest(c, "/data/coolify/backups/a b.dmp").url).toBe("https://s3.example.com/my-bucket/data/coolify/backups/a%20b.dmp");
    expect(deleteObjectRequest({ ...c, usePathStyleEndpoint: false }, "/data/x.dmp").url).toBe("https://my-bucket.s3.example.com/data/x.dmp");
  });
});

describe("the schedule: when a backup is due, and one run per occurrence", () => {
  it("the last occurrence within the catch-up window, in the server's timezone", () => {
    const at = new Date("2026-11-20T00:04:00Z");
    expect(dueCronOccurrence("0 0 * * *", at, "UTC", CATCH_UP_WINDOW_MINUTES)?.toISOString()).toBe("2026-11-20T00:00:00.000Z");
    expect(dueCronOccurrence("daily", at, null, CATCH_UP_WINDOW_MINUTES)?.toISOString()).toBe("2026-11-20T00:00:00.000Z");
    expect(dueCronOccurrence("0 0 * * *", new Date("2026-11-20T00:11:00Z"), "UTC", CATCH_UP_WINDOW_MINUTES)).toBeNull();
    // Midnight in Berlin is 23:00 UTC in November.
    expect(dueCronOccurrence("0 0 * * *", new Date("2026-11-19T23:02:00Z"), "Europe/Berlin", CATCH_UP_WINDOW_MINUTES)?.toISOString()).toBe("2026-11-19T23:00:00.000Z");
    expect(dueCronOccurrence("0 0 * * *", at, "Europe/Berlin", CATCH_UP_WINDOW_MINUTES)).toBeNull();
    expect(dueCronOccurrence("*/15 * * * 1-5", new Date("2026-11-20T10:16:30Z"), "Not/AZone", CATCH_UP_WINDOW_MINUTES)?.toISOString()).toBe("2026-11-20T10:15:00.000Z");
    expect(dueCronOccurrence("not a cron", at, "UTC", CATCH_UP_WINDOW_MINUTES)).toBeNull();
  });

  it("every tick within the window names the same run; a server that is not functional is skipped", async () => {
    const created = new Set<string>();
    const create = async (o: { id: string }) => {
      if (created.has(o.id)) throw new Error("instance exists");
      created.add(o.id);
    };
    const backups = async () => [
      { id: "1", uuid: "bk1", org_id: ORG, frequency: "0 0 * * *", server_timezone: "UTC", server_functional: true },
      { id: "2", uuid: "bk2", org_id: ORG, frequency: "0 0 * * *", server_timezone: "UTC", server_functional: false },
      { id: "3", uuid: "bk3", org_id: ORG, frequency: "0 12 * * *", server_timezone: "UTC", server_functional: true },
    ];
    const ticks = [0, 2, 4, 6, 8, 10, 12].map((m) => new Date(Date.UTC(2026, 10, 20, 0, m)));
    const summaries = [];
    for (const t of ticks) summaries.push(await dispatchScheduledBackups({ backups, create }, t));
    expect(summaries.map((s) => s.dispatched)).toEqual([1, 0, 0, 0, 0, 0, 0]);
    expect(summaries.map((s) => s.failed)).toEqual([0, 1, 1, 1, 1, 1, 0]);
    expect(summaries[0]!.skipped).toBe(1);
    expect([...created]).toEqual([backupJobInstanceId("bk1", ticks[0]!, "scheduled")]);
  });

  it("the cron's list, read as the platform operator: enabled schedules with their server's timezone", async () => {
    await fixture.inCase(async (db) => {
      await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, server_timezone = 'Europe/Berlin' WHERE server_id = 1");
      await rows(db, "UPDATE deploy.scheduled_database_backups SET enabled = false WHERE uuid = 'c2paritypgs3backup000002'");
      const list = await asPlatformAdmin(db, (tx) => listScheduledBackupsToRun(tx));
      expect(list.map((b) => [b.uuid, b.org_id, b.frequency, b.server_timezone])).toEqual([
        ["c1paritypgbackup00000001", ORG, "0 0 * * *", "Europe/Berlin"],
        ["c3paritymysqlbackup00003", ORG, "30 2 * * *", "Europe/Berlin"],
        ["c4otherpgbackup000000004", ORG_UUID[2], "0 0 * * *", expect.any(String)],
      ]);
      expect(list[0]!.server_functional).toBe(true);
    });
  });

  it("DP-197: lists a service database's enabled schedule with its service's server", async () => {
    await fixture.inCase(async (db) => {
      const { backupUuid } = await world(db, caseOf("service.postgresql"));
      await rows(db, "UPDATE deploy.server_settings SET server_timezone = 'Europe/Berlin' WHERE server_id = 1");
      const list = await asPlatformAdmin(db, (tx) => listScheduledServiceDatabaseBackupsToRun(tx));
      expect(list.map((b) => [b.uuid, b.org_id, b.frequency, b.server_timezone, b.server_functional])).toEqual([[backupUuid, ORG, "0 0 * * *", "Europe/Berlin", true]]);
      await rows(db, "UPDATE deploy.scheduled_database_backups SET enabled = false WHERE uuid = $1", [backupUuid]);
      expect(await asPlatformAdmin(db, (tx) => listScheduledServiceDatabaseBackupsToRun(tx))).toEqual([]);
    });
  });

  it("DP-197: no step of a service database's run answers the passwords its container holds", async () => {
    for (const id of ["service.postgresql", "service.mariadb-user", "service.mongodb"]) {
      const c = caseOf(id);
      await fixture.inCase(async (db) => {
        const { backupUuid } = await world(db, c);
        const server = fakeServer(c.responses);
        const { deps } = depsOf(db, server.fetch);
        const answers: string[] = [];
        await runBackupJob({ do: async (_n, fn) => (answers.push(await fn()), answers[answers.length - 1]!) }, deps, { orgId: ORG, backup: backupUuid, trigger: "manual" });
        for (const secret of ["Pg'Secret", "WpPass", "Mongo/Pass@1", "Mongo%2FPass%401"]) expect(answers.join("\n")).not.toContain(secret);
      });
    }
  });
});

describe("Back up now", () => {
  const store = (status: string) =>
    ({
      findDatabase: async () => ({ engine: "postgresql", id: 1, uuid: "db", status, name: "pg", environment_id: 1, destination_id: 1, destination_type: "x" }),
      find: async () => ({ id: 1, uuid: "bk", database_id: 1, database_type: "App\\Models\\StandalonePostgresql" }),
    }) as unknown as DatabaseBackupStore;

  it("queues a run of a running database; refuses one that does not run; 501 without the Workflow", async () => {
    await expect(backupNow(store("running:healthy"), "db", "bk", true)).resolves.toEqual({ message: BACKUP_JOB_MESSAGES.queued, queue: { backup: "bk" } });
    await expect(backupNow(store("exited"), "db", "bk", true)).rejects.toThrow("The database must be running to start a backup.");
    await expect(backupNow(store("running:healthy"), "db", "bk", false)).rejects.toBeInstanceOf(BackupError);
  });
});
