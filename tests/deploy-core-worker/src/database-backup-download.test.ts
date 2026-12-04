// DP-195: downloading a database backup (databases/backup-download.ts). The S3 link is held to Coolify's own
// temporaryUrl() with ResponseContentDisposition (fixtures/s3/download-url-goldens.json, emitted by
// download-url-emit.php at a frozen clock): every URL byte for byte, signature included. Then the route's closure over
// the API fixture's database (PGlite): the local file streamed from the server, the fall-back to the primary storage's
// copy when the file is gone, the usable storages of the org only, and Coolify's 404 and 500 messages.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKUP_DOWNLOAD_MESSAGES, downloadBackup, type BackupDownloadDeps, type DownloadSchedule } from "@deploy-core-worker/databases/backup-download";
import { contentDisposition, presignedDownloadUrl } from "@deploy-core-worker/s3-storages/curl-transfer";
import { downloadFile } from "@deploy-core-worker/executor";
import { columnCipher } from "@deploy-core-worker/handlers/cloud-tokens";
import { insertDatabaseBackup, insertS3Storage, setDatabaseBackupPrimaryStorage, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
interface UrlCase {
  case: string;
  endpoint: string;
  usePathStyleEndpoint: boolean;
  region: string;
  filename: string;
  url: string;
}
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/s3/download-url-goldens.json"), "utf8")) as { now: string; contentDisposition: Record<string, string>; urls: UrlCase[] };
const NOW = new Date(GOLDENS.now);
const ORG = ORG_UUID[1]!;
const OTHER = ORG_UUID[2]!;
const KEY = "AKIAEXAMPLEKEY";
const SECRET = "s3cr3tS3cr3tS3cr3t";

describe("the S3 link, as Coolify's temporaryUrl() makes it", () => {
  it.each(GOLDENS.urls.map((u) => [u.case, u] as const))("%s", async (_name, u) => {
    const url = await presignedDownloadUrl({ endpoint: u.endpoint, bucket: "freeploy-backups", region: u.region, key: KEY, secret: SECRET, usePathStyleEndpoint: u.usePathStyleEndpoint }, u.filename, NOW);
    expect(url).toBe(u.url);
  });

  it("contentDisposition() is FileDownloadStorageService's", () => {
    for (const [name, header] of Object.entries(GOLDENS.contentDisposition)) expect(contentDisposition(name)).toBe(header);
  });
});

describe("the executor's /download", () => {
  const conn = { host: "10.0.0.5", port: 22, user: "root", privateKey: "k", hostKey: "" };
  it("gives the stream and its size, null for a missing file, and throws on another error", async () => {
    const bodies: string[] = [];
    const file = await downloadFile(async (path, init) => {
      bodies.push(`${path} ${init.body}`);
      return new Response("bytes", { headers: { "content-length": "5" } });
    }, conn, "/data/x.dmp");
    expect(file!.size).toBe(5);
    expect(await new Response(file!.body).text()).toBe("bytes");
    expect(bodies[0]).toBe(`/download ${JSON.stringify({ conn, path: "/data/x.dmp" })}`);
    expect(await downloadFile(async () => Response.json({ error: "file not found" }, { status: 404 }), conn, "/nope")).toBeNull();
    await expect(downloadFile(async () => Response.json({ error: "dial tcp: refused" }, { status: 502 }), conn, "/x")).rejects.toThrow("dial tcp: refused");
  });
});

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const golden = GOLDENS.urls.find((u) => u.case === "aws-virtual-hosted")!;

/** A schedule of the fixture's PostgreSQL database with a primary and a second storage, and four executions. */
async function world(db: TransactionalSqlExecutor, options: { disableLocal?: boolean; saveS3?: boolean } = {}): Promise<{ schedule: DownloadSchedule; storages: Record<string, string> }> {
  return withOrg(db, ORG, async (tx: SqlExecutor) => {
    for (const table of ["database_backup_s3_replicas", "scheduled_database_backup_executions", "scheduled_database_backup_s3_storage", "scheduled_database_backups"]) await tx.execute(`DELETE FROM deploy.${table}`);
    const database = (await tx.execute<{ id: string }>("SELECT id::text AS id FROM deploy.standalone_postgresqls ORDER BY id LIMIT 1")).rows[0]!;
    const b = await insertDatabaseBackup(tx, { orgId: ORG, uuid: "bk-download", frequency: "0 0 * * *", databaseType: "App\\Models\\StandalonePostgresql", databaseId: database.id, databasesToBackup: null });
    await tx.execute("UPDATE deploy.scheduled_database_backups SET save_s3 = $2, disable_local_backup = $3 WHERE id = $1", [b.id, options.saveS3 ?? true, options.disableLocal ?? false]);
    const storages: Record<string, string> = {};
    const make = async (name: string, endpoint: string, usable: boolean, org = ORG) => {
      const s = await insertS3Storage(tx, {
        orgId: org,
        uuid: `st-${name}`,
        type: "s3",
        name,
        description: null,
        region: name === "primary" ? golden.region : "us-east-1",
        key: await columnCipher(tx, org, TEST_KEK, "s3_storages.key").encrypt(KEY),
        secret: await columnCipher(tx, org, TEST_KEK, "s3_storages.secret").encrypt(SECRET),
        bucket: "freeploy-backups",
        endpoint,
        usePathStyleEndpoint: name !== "primary",
        skipTlsVerification: false,
        isUsable: usable,
        unusableEmailSent: false,
      });
      storages[name] = String(s.id);
    };
    // The second storage is created first, so its replica has the lower id: the primary must still come first.
    await make("second", "http://93.184.216.34:9000", true);
    await make("primary", golden.endpoint, true);
    await make("unusable", "http://93.184.216.34:9001", false);
    await setDatabaseBackupPrimaryStorage(tx, b.id, storages.primary!);
    const execution = async (uuid: string, filename: string | null, localDeleted: boolean, replicas: string[]) => {
      const x = await tx.execute<{ id: string }>(
        `INSERT INTO deploy.scheduled_database_backup_executions (uuid, scheduled_database_backup_id, status, filename, database_name, created_at, updated_at, local_storage_deleted, s3_uploaded, org_id)
         VALUES ($1, $2, 'success', $3, 'postgres', now(), now(), $4, $5, $6) RETURNING id::text AS id`,
        [uuid, b.id, filename, localDeleted, replicas.length ? true : null, ORG],
      );
      for (const s of replicas) await tx.execute("INSERT INTO deploy.database_backup_s3_replicas (execution_id, s3_storage_id, s3_uploaded, s3_storage_deleted, org_id, created_at, updated_at) VALUES ($1, $2, true, false, $3, now(), now())", [x.rows[0]!.id, storages[s], ORG]);
    };
    await execution("x-local", golden.filename, false, ["second", "primary"]);
    await execution("x-s3-only", golden.filename, true, ["second", "primary"]);
    await execution("x-unusable", golden.filename, true, ["unusable"]);
    await execution("x-nothing", null, false, []);
    const row = (await tx.execute<{ id: string; s3_storage_id: string | null }>("SELECT id::text AS id, s3_storage_id::text AS s3_storage_id FROM deploy.scheduled_database_backups WHERE id = $1", [b.id])).rows[0]!;
    return { schedule: { id: row.id, s3_storage_id: row.s3_storage_id, save_s3: options.saveS3 ?? true, disable_local_backup: options.disableLocal ?? false }, storages };
  });
}

function depsOf(db: TransactionalSqlExecutor, files: Record<string, string>, calls: string[]): BackupDownloadDeps {
  return {
    orgId: ORG,
    secret: TEST_KEK,
    inOrg: (fn) => withOrg(db, ORG, fn),
    server: async () => ({ uuid: "srv", conn: { host: "10.0.0.5", port: 22, user: "root", privateKey: "k", hostKey: "" } }),
    download: async (_server, path) => {
      calls.push(path);
      const content = files[path];
      return content === undefined ? null : { body: new Response(content).body!, size: content.length };
    },
    now: () => NOW,
  };
}

describe("download.backup's closure", () => {
  it("streams the local file from the server", async () => {
    await fixture.inCase(async (db) => {
      const { schedule } = await world(db);
      const calls: string[] = [];
      const r = await downloadBackup(depsOf(db, { [golden.filename]: "dump" }, calls), schedule, "x-local");
      expect(r.kind).toBe("file");
      if (r.kind !== "file") return;
      expect([r.filename, r.size, await new Response(r.body).text()]).toEqual(["pg-dump-postgres-1763633472.dmp", 4, "dump"]);
      expect(calls).toEqual([golden.filename]);
    });
  });

  it("falls back to the primary storage's copy when the file is gone from the server, or deleted locally", async () => {
    await fixture.inCase(async (db) => {
      const { schedule } = await world(db);
      for (const uuid of ["x-local", "x-s3-only"]) {
        const calls: string[] = [];
        const r = await downloadBackup(depsOf(db, {}, calls), schedule, uuid);
        expect(r).toEqual({ kind: "redirect", url: golden.url });
        expect(calls).toEqual(uuid === "x-local" ? [golden.filename] : []);
      }
    });
  });

  it("answers Coolify's messages: no usable copy, S3 only, no file, and a failure", async () => {
    await fixture.inCase(async (db) => {
      const { schedule } = await world(db);
      const calls: string[] = [];
      expect(await downloadBackup(depsOf(db, {}, calls), schedule, "x-unusable")).toEqual({ kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.notFoundLocally });
      expect(await downloadBackup(depsOf(db, {}, calls), schedule, "x-nothing")).toEqual({ kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.notFoundLocally });
      expect(await downloadBackup(depsOf(db, {}, calls), { ...schedule, disable_local_backup: true, save_s3: true }, "x-unusable")).toEqual({ kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.onlyS3 });
      expect(await downloadBackup(depsOf(db, {}, calls), schedule, "x-missing")).toEqual({ kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.executionNotFound });
      const failing = { ...depsOf(db, {}, calls), download: async () => Promise.reject(new Error("dial tcp: refused")) };
      expect(await downloadBackup(failing, schedule, "x-local")).toEqual({ kind: "error", status: 500, message: BACKUP_DOWNLOAD_MESSAGES.failed });
      const noServer = { ...depsOf(db, {}, calls), server: async () => null };
      expect(await downloadBackup(noServer, schedule, "x-local")).toEqual({ kind: "error", status: 500, message: BACKUP_DOWNLOAD_MESSAGES.failed });
    });
  });

  it("DP-338: an SFTP copy streams through the server (rclone copyto, then /download); one it cannot read gives way to the next copy", async () => {
    await fixture.inCase(async (db) => {
      const { schedule } = await world(db);
      await withOrg(db, ORG, (tx) => tx.execute("UPDATE deploy.s3_storages SET type = 'sftp', bucket = '', endpoint = 'sftp://files.example.com/home/backups', sftp_host_key = 'ssh-ed25519 AAAAC3NzaPinned' WHERE uuid = 'st-primary'"));
      const commands: string[] = [];
      let present = true;
      const calls: string[] = [];
      const deps: BackupDownloadDeps = {
        ...depsOf(db, {}, calls),
        download: async (_server, path) => (calls.push(path), path.startsWith("/tmp/freeploy-backup-download-") ? { body: new Response("sftp-dump").body!, size: 9 } : null),
        remote: () => async (batch) => (commands.push(...batch), { output: batch[0]!.includes("'lsf' '--format' 's'") ? (present ? "9\n" : null) : "" }),
      };
      const r = await downloadBackup(deps, schedule, "x-s3-only");
      expect(r.kind).toBe("file");
      if (r.kind !== "file") return;
      expect([r.filename, r.size, await new Response(r.body).text()]).toEqual(["pg-dump-postgres-1763633472.dmp", 9, "sftp-dump"]);
      expect(commands.some((c) => c.includes(`'copyto' 'storage:/home/backups/${golden.filename.replace(/^\//, "")}' '/tmp/download'`))).toBe(true);
      expect(commands.at(-1)).toMatch(/^rm -f '\/tmp\/freeploy-backup-download-[a-z0-9]+'$/);
      // The SFTP copy is not there: the second storage's S3 copy answers.
      present = false;
      const next = await downloadBackup(deps, schedule, "x-s3-only");
      expect(next.kind).toBe("redirect");
    });
  });

  it("another org's schedule has no executions to download", async () => {
    await fixture.inCase(async (db) => {
      const { schedule } = await world(db);
      const other = { ...depsOf(db, { [golden.filename]: "dump" }, []), orgId: OTHER, inOrg: <T>(fn: (tx: SqlExecutor) => Promise<T>) => withOrg(db, OTHER, fn) };
      expect(await downloadBackup(other, schedule, "x-local")).toEqual({ kind: "error", status: 404, message: BACKUP_DOWNLOAD_MESSAGES.executionNotFound });
    });
  });
});
