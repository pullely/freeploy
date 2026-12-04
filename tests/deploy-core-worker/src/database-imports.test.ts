// DP-148: a backup restored into a database and backup files deleted, where the SSH executor and the deployment
// Workflow are bound. The API's import routes and deletes run over the API fixture's database (PGlite) with a fake
// server (the executor's /exec and /upload) and a fake Workflow binding; the commands each sends are Coolify's
// (StartDatabaseImport's list around the restore script of fixtures/database-imports/goldens.json). Then the import's
// Workflow job, an upload's chunks, and the console's routes without the bindings.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApiV1, type ApiV1Runners } from "@deploy-core-worker/api-v1/handler";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import { escapeshellarg } from "@deploy-core-worker/deployments/php";
import { DATABASE_IMPORT_MESSAGES, importInstanceId, runImportJob, stageUploadChunk, contentMatchesExtension, type ImportJobParams } from "@deploy-core-worker/databases/imports";
import { importCleanupCommands, streamFromHelper } from "@deploy-core-worker/databases/import-commands";
import { apiRows, withOrg } from "@saas/db/deploy";
import type { TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { API_V1_HEADERS } from "@saas/contracts/coolify-api";
import { CASES, type FixtureToken } from "./api-v1-goldens.js";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/database-imports/goldens.json"), "utf8")) as { restore: Record<string, string>; streamFromHelper: string[] };
const GOLDEN_PATH = "/tmp/restore_0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11";
const ORG_PUBLIC = "org_" + "0".repeat(31) + "a";
const T1 = 1;
const DB = "b1paritypostgres00000001";

const tokenOf = (key: string): FixtureToken => CASES.fixture.tokens.find((t) => t.key === key)!;
const userPublic = (id: number) => `usr_${String(id).padStart(32, "0")}`;

interface Rule {
  match: string;
  output?: string;
  exitCode?: number;
}

/** The fake server: /exec answers the first rule its script contains; /upload keeps the file. */
function fakeServer(rules: Rule[]) {
  const scripts: string[] = [];
  const uploads: Array<{ path: string; content: string }> = [];
  const fetch: ExecutorFetch = async (path, init) => {
    const body = JSON.parse(init.body) as { commands?: string[]; path?: string; contentBase64?: string };
    if (path === "/upload") {
      uploads.push({ path: body.path!, content: Buffer.from(body.contentBase64!, "base64").toString("latin1") });
      return Response.json({ exit: 0, hostkey: "" });
    }
    const script = body.commands!.join("\n");
    scripts.push(script);
    const rule = rules.find((r) => script.includes(r.match)) ?? { match: "", output: "" };
    const events: unknown[] = [];
    if (rule.output) for (const line of rule.output.replace(/\n$/, "").split("\n")) events.push({ t: "out", line });
    events.push({ t: "exit", code: rule.exitCode ?? 0 });
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { fetch, scripts, uploads };
}

/** An env with SSH_SESSION over the fake server and a Workflow binding that records what it starts. */
function boundEnv(server: ReturnType<typeof fakeServer>, statuses: Record<string, { status: string; output?: unknown }> = {}) {
  const created: Array<{ id: string; params: ImportJobParams }> = [];
  const env = {
    ENVIRONMENT: "test",
    DEPLOY_ENCRYPTION_KEY: TEST_KEK,
    DEPLOY_CONSOLE_URL: "http://localhost",
    SSH_SESSION: { idFromName: (n: string) => n, get: () => ({ fetch: (req: Request) => req.text().then((body) => server.fetch(new URL(req.url).pathname, { method: "POST", body, headers: {} })) }) },
    DEPLOYMENT_WORKFLOW: {
      create: async (o: { id: string; params: ImportJobParams }) => void created.push(o),
      get: async (id: string) => {
        if (!statuses[id]) throw new Error("instance.not_found");
        return { status: async () => statuses[id]! };
      },
    },
  } as unknown as Env;
  return { env, created };
}

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

const query = (db: TransactionalSqlExecutor, sql: string) =>
  withOrg(db, ORG_UUID[T1]!, async (tx) => {
    await tx.execute("SET LOCAL search_path TO deploy");
    return (await tx.execute(sql)).rows as Array<Record<string, unknown>>;
  });

type S3Request = { method: string; url: string };
function runners(db: TransactionalSqlExecutor, s3: S3Request[] = []): Partial<ApiV1Runners> {
  return {
    sql: (_e, _o, fn) => withOrg(db, ORG_UUID[T1]!, fn),
    rows: (_e, _o, fn) => withOrg(db, ORG_UUID[T1]!, (tx) => fn((table, where, params) => apiRows(tx, table, where ?? null, params ?? []))),
    allows: async () => true,
    org: async () => ({ id: ORG_PUBLIC, name: "Parity Team", createdAt: "2026-01-01T00:00:00.000Z" }),
    s3: {
      resolve: async () => ["93.184.216.34"],
      http: async (url, init) => {
        s3.push({ method: init.method, url });
        return { status: 200, headers: new Headers({ "content-length": "4096" }), body: "" };
      },
      sleep: async () => undefined,
    },
  };
}

/** One API request as api-edge forwards it, with a root token. */
async function api(env: Env, db: TransactionalSqlExecutor, method: string, path: string, body?: BodyInit, contentType = "application/json", s3: S3Request[] = []) {
  const t = tokenOf("root");
  const headers = new Headers({ [API_V1_HEADERS.org]: ORG_PUBLIC, [API_V1_HEADERS.user]: userPublic(t.user), [API_V1_HEADERS.abilities]: t.abilities.join(","), [API_V1_HEADERS.canReadSensitive]: "1" });
  if (body !== undefined && contentType) headers.set("content-type", contentType);
  const req = new Request(`https://deploy-core.internal/v1/internal/api-v1/${ORG_PUBLIC}${path}`, { method, headers, ...(body !== undefined && { body }) });
  const res = await handleApiV1(req, env, "req_test", { subjectId: userPublic(t.user), subjectType: "user" }, ORG_UUID[T1]!, ORG_PUBLIC, path.split("?")[0]!, runners(db, s3));
  return { status: res.status, json: JSON.parse(await res.text()) as Record<string, unknown>, headers: res.headers };
}

const running = (db: TransactionalSqlExecutor) => query(db, "update standalone_postgresqls set status = 'running:healthy' where id = 1");
const functional = (db: TransactionalSqlExecutor) => query(db, "update server_settings set is_reachable = true, is_usable = true, force_disabled = false where server_id = 1");

/** The restore script a command list writes into the container (its `echo '<base64>' | base64 -d > …`). */
function restoreScriptOf(commands: string[]): string {
  const line = commands.find((c) => c.startsWith("echo '") && c.includes("| base64 -d > '/tmp/restore_"))!;
  return Buffer.from(/^echo '([^']*)'/.exec(line)![1]!, "base64").toString("utf8");
}
const operationOf = (commands: string[]): string => /\/tmp\/restore_([0-9a-f-]{36})/.exec(commands.join("\n"))![1]!;
const asGolden = (script: string, operation: string) => script.split(`/tmp/restore_${operation}`).join(GOLDEN_PATH).replace(/coolify_restore_(new|old)_[0-9a-f]{32}/g, "coolify_restore_$1_{{suffix}}");

describe("an import through the API (DP-148)", () => {
  it("from a file on the server: Coolify's checks, then its commands in a Workflow", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const server = fakeServer([
        { match: "stat -c %s", output: "2048\n" },
        { match: "head -c 6", output: " 2d 2d 20 50 6f 73\n" },
      ]);
      const { env, created } = boundEnv(server);
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql", replace_existing: true }));
      expect(r.status).toBe(202);
      expect(r.json.status).toBe("queued");
      expect(r.json.message).toBe("Database import queued.");
      expect(r.json.status_url).toBe(`/api/v1/databases/${DB}/imports/${String(r.json.id)}`);
      expect(r.headers.get("location")).toBe(r.json.status_url);
      expect(server.scripts).toEqual(["stat -c %s -- '/backups/dump.sql'", "head -c 6 -- '/backups/dump.sql' | od -An -tx1"]);
      expect(created).toHaveLength(1);
      const job = created[0]!;
      expect(job.id).toBe(importInstanceId(DB, Number(r.json.id)));
      const commands = job.params.databaseImport.commands;
      const op = operationOf(commands);
      const path = `/tmp/restore_${op}`;
      expect(commands[0]).toBe(`docker cp '/backups/dump.sql' ${escapeshellarg(`${DB}:${path}`)}`);
      expect(commands[1]).toMatch(/^docker exec b1paritypostgres00000001 sh -c 'command -v awk/);
      expect(asGolden(restoreScriptOf(commands), op)).toBe(GOLDENS.restore["postgresql.replace"]);
      expect(commands.slice(3)).toEqual([
        `chmod +x '${path}.sh'`,
        `docker cp '${path}.sh' '${DB}:${path}.sh'`,
        `rm -f '${path}.sh'`,
        `docker exec '${DB}' sh -c '"$0"; status=$?; [ "$status" -ne 124 ] && [ "$status" -ne 255 ] || status=1; exit "$status"' '${path}.sh'`,
      ]);
      expect(job.params.databaseImport.cleanup).toEqual({ container: DB, containerTmpPath: path, scriptPath: `${path}.sh`, operationUuid: op });
    });
  });

  it("refuses an empty file, as StartDatabaseImport does", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const { env, created } = boundEnv(fakeServer([{ match: "stat -c %s", output: "0\n" }]));
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }));
      expect({ status: r.status, json: r.json }).toEqual({ status: 422, json: { message: DATABASE_IMPORT_MESSAGES.tooLarge } });
      expect(created).toHaveLength(0);
    });
  });

  it("from S3: the object's size, the helper with its MinIO alias (keys on stdin), the download", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const server = fakeServer([]);
      const { env, created } = boundEnv(server);
      const s3: S3Request[] = [];
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "s3", s3_storage_uuid: "s3paritystorage000000001", path: "backups/dump.sql" }), "application/json", s3);
      expect(r.status).toBe(202);
      expect(s3.map((x) => x.method)).toEqual(["HEAD"]);
      const commands = created[0]!.params.databaseImport.commands;
      const op = operationOf(commands);
      const helper = `s3-restore-${op}`;
      expect(server.scripts[0]).toMatch(new RegExp(`^docker rm -f '${helper}' 2>/dev/null \\|\\| true\\ndocker run -d --network '[^']+' --name '${helper}' -e 'MC_REGION=[^']*'( -e MC_INSECURE=true)? 'docker.io/coollabsio/coolify-helper:1.0.19' sleep 86400$`));
      const alias = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| (.*)$/.exec(server.scripts[1]!)!;
      expect(alias[2]).toMatch(new RegExp(`^docker exec -i '${helper}' mc alias set --api S3v4( --path off)? s3temp '[^']*' >/dev/null$`));
      expect(Buffer.from(alias[1]!, "base64").toString("utf8").split("\n")).toHaveLength(3);
      expect(commands[0]).toMatch(new RegExp(`^docker exec '${helper}' mc cp 's3temp/[^']*/backups/dump.sql' /tmp/restore$`));
      expect(commands.slice(1, 3)).toEqual(GOLDENS.streamFromHelper.map((c) => c.split("backup-decompress-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11").join(helper).split(GOLDEN_PATH).join(`/tmp/restore_${op}`).split("db0000000000000000000001").join(DB)));
      expect(commands[3]).toBe(`docker rm -f '${helper}' 2>/dev/null || true`);
      expect(created[0]!.params.databaseImport.cleanup.containerName).toBe(helper);
      // No secret in what the Workflow keeps.
      expect(JSON.stringify(created[0]!.params)).not.toMatch(/base64 -d \| docker exec -i/);
    });
  });

  it("from S3 with an endpoint path (DP-167): the presigned URL in a curl config on stdin, then curl downloads", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      await db.execute("UPDATE deploy.s3_storages SET endpoint = 'https://abc.supabase.co/storage/v1/s3', use_path_style_endpoint = true WHERE uuid = 's3paritystorage000000001'");
      const server = fakeServer([]);
      const { env, created } = boundEnv(server);
      const s3: S3Request[] = [];
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "s3", s3_storage_uuid: "s3paritystorage000000001", path: "backups/dump.sql" }), "application/json", s3);
      expect(r.status).toBe(202);
      expect(s3.map((x) => [x.method, new URL(x.url).pathname])).toEqual([["HEAD", expect.stringMatching(/^\/storage\/v1\/s3\/[^/]+\/backups\/dump\.sql$/)]]);
      const commands = created[0]!.params.databaseImport.commands;
      const helper = `s3-restore-${operationOf(commands)}`;
      const write = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| (.*)$/.exec(server.scripts[1]!)!;
      expect(write[2]).toBe(`docker exec -i '${helper}' sh -c 'umask 077 && cat > /tmp/s3-transfer.curl'`);
      const config = Buffer.from(write[1]!, "base64").toString("utf8").split("\n");
      expect(config[0]).toMatch(/^url = "https:\/\/abc\.supabase\.co\/storage\/v1\/s3\/[^/]+\/backups\/dump\.sql\?X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Algorithm=AWS4-HMAC-SHA256&.*&X-Amz-Expires=86400&X-Amz-Signature=[0-9a-f]{64}"$/);
      expect(config.slice(1)).toEqual(["silent", "show-error", 'output = "/tmp/restore"', "fail", ...(config.includes("insecure") ? ["insecure"] : []), ""]);
      expect(commands[0]).toBe(`docker exec '${helper}' curl --config /tmp/s3-transfer.curl`);
      // Neither the keys nor the presigned URL in what the Workflow keeps.
      expect(JSON.stringify(created[0]!.params)).not.toMatch(/X-Amz-Signature|base64 -d \| docker exec -i/);
    });
  });

  it("DP-338: from an SFTP storage: rclone as the restore helper (config on stdin), the file's size there, then rclone copyto", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      await db.execute("UPDATE deploy.s3_storages SET type = 'sftp', bucket = '', endpoint = 'sftp://files.example.com/home/backups', sftp_host_key = 'ssh-ed25519 AAAAC3NzaPinned' WHERE uuid = 's3paritystorage000000001'");
      const server = fakeServer([{ match: "'lsf' '--format' 's'", output: "4096\n" }]);
      const { env, created } = boundEnv(server);
      const s3: S3Request[] = [];
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "s3", s3_storage_uuid: "s3paritystorage000000001", path: "backups/dump.sql" }), "application/json", s3);
      expect(r.status).toBe(202);
      expect(s3).toEqual([]);
      const commands = created[0]!.params.databaseImport.commands;
      const op = operationOf(commands);
      const helper = `s3-restore-${op}`;
      expect(server.scripts[0]).toMatch(new RegExp(`^docker rm -f '${helper}' >/dev/null 2>&1 \\|\\| true\\ndocker run -d --rm --name '${helper}' --label coolify\\.type=rclone --network '[^']+' --entrypoint sleep 'docker\\.io/rclone/rclone:1\\.75\\.2@sha256:[0-9a-f]{64}' 86400 >/dev/null$`));
      const write = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d \| (.*)$/.exec(server.scripts[1]!)!;
      expect(write[2]).toBe(`docker exec -i '${helper}' sh -c 'umask 077 && cat > /tmp/rclone.conf'`);
      expect(Buffer.from(write[1]!, "base64").toString("utf8")).toMatch(/^\[storage\]\ntype = sftp\nhost = files\.example\.com\nport = 22\nshell_type = none\nhost_keys = ssh-ed25519 AAAAC3NzaPinned\nuser = .+\npass = [A-Za-z0-9_-]+\n$/);
      expect(server.scripts[2]).toBe(`docker exec '${helper}' rclone --config /tmp/rclone.conf --contimeout 15s 'lsf' '--format' 's' 'storage:/home/backups/backups/dump.sql'`);
      expect(commands[0]).toBe(`docker exec '${helper}' rclone --config /tmp/rclone.conf --contimeout 15s 'copyto' 'storage:/home/backups/backups/dump.sql' '/tmp/restore'`);
      expect(commands.slice(1, 3)).toEqual(GOLDENS.streamFromHelper.map((c) => c.split("backup-decompress-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11").join(helper).split(GOLDEN_PATH).join(`/tmp/restore_${op}`).split("db0000000000000000000001").join(DB)));
      expect(commands[3]).toBe(`docker rm -f '${helper}' 2>/dev/null || true`);
      expect(JSON.stringify(created[0]!.params)).not.toMatch(/base64 -d \| docker exec -i/);
    });
  });

  it("DP-338: an SFTP file that is not there is Coolify's 'not found' answer, and the helper goes", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      await db.execute("UPDATE deploy.s3_storages SET type = 'webdav', bucket = '', endpoint = 'https://dav.example.com/remote.php' WHERE uuid = 's3paritystorage000000001'");
      const server = fakeServer([{ match: "'lsf' '--format' 's'", exitCode: 3 }]);
      const { env, created } = boundEnv(server);
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "s3", s3_storage_uuid: "s3paritystorage000000001", path: "backups/dump.sql" }), "application/json");
      expect([r.status, r.json.message]).toEqual([422, "The S3 backup was not found or exceeds the 10 GiB limit."]);
      expect(created).toEqual([]);
      expect(server.scripts.at(-1)).toMatch(/^docker rm -f 's3-restore-[^']+' >\/dev\/null 2>&1 \|\| true$/);
    });
  });

  it("from an upload: the chunk on the server, then the import moves it into place", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const uploadId = "6f1c2d3e-4b5a-4c7d-8e9f-0a1b2c3d4e5f";
      const dir = `/tmp/database-import-uploads/${DB}/${uploadId}`;
      const server = fakeServer([
        { match: "stat -c %s --", output: "22\n" },
        { match: "test -f", output: "yes\n" },
        { match: "head -c 6", output: " 43 52 45 41 54 45\n" },
      ]);
      const { env, created } = boundEnv(server);
      const form = new FormData();
      form.set("upload_id", uploadId);
      form.set("file", new File(["CREATE TABLE marker();"], "marker.sql"));
      const up = await api(env, db, "POST", `/databases/${DB}/imports/uploads`, form, "");
      expect(up.status).toBe(201);
      expect(up.json).toEqual({ upload_id: uploadId, filename: "marker.sql", mime_type: "text/plain", size: 22 });
      expect(server.uploads).toEqual([{ path: `${dir}/part-0`, content: "CREATE TABLE marker();" }]);
      expect(server.scripts[0]).toBe(`mkdir -p -m 700 '${dir}'`);
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "upload", upload_id: uploadId }));
      expect(r.status).toBe(202);
      const commands = created[0]!.params.databaseImport.commands;
      const op = operationOf(commands);
      expect(server.scripts.slice(2)).toEqual([`test -f '${dir}/restore' && echo yes || echo no`, `head -c 6 -- '${dir}/restore' | od -An -tx1\nmv -- '${dir}/restore' '/tmp/database-import-${op}'\nrm -rf -- '${dir}'`]);
      expect(commands[0]).toBe(`docker cp '/tmp/database-import-${op}' '${DB}:/tmp/restore_${op}'`);
      expect(commands[1]).toBe(`rm -f '/tmp/database-import-${op}'`);
      expect(asGolden(restoreScriptOf(commands), op)).toBe(GOLDENS.restore.postgresql);
      expect(created[0]!.params.databaseImport.cleanup.serverTmpPath).toBe(`/tmp/database-import-${op}`);
    });
  });

  it("answers an import's status from its Workflow instance", async () => {
    await fixture.inCase(async (db) => {
      const id = 1764670272000123;
      const { env } = boundEnv(fakeServer([]), { [importInstanceId(DB, id)]: { status: "complete", output: { status: "finished", exitCode: 0, output: "restored\n", finishedAt: "2025-12-02T10:11:12.000Z" } } });
      const r = await api(env, db, "GET", `/databases/${DB}/imports/${id}`);
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ id, status: "finished", exit_code: 0, output: "restored\n", created_at: "2025-12-02T10:11:12.000000Z", updated_at: "2025-12-02T10:11:12.000000Z", finished_at: "2025-12-02T10:11:12.000000Z" });
      expect((await api(env, db, "GET", `/databases/${DB}/imports/5`)).status).toBe(404);
    });
  });
});

describe("deleting backup files through the API (DP-148)", () => {
  it("an execution: deleteBackupsLocally() on the server, then the row", async () => {
    await fixture.inCase(async (db) => {
      await functional(db);
      const server = fakeServer([{ match: "ls -A", output: "not empty\n" }]);
      const { env } = boundEnv(server);
      const r = await api(env, db, "DELETE", `/databases/${DB}/backups/c1paritypgbackup00000001/executions/x1parityexecutionok00001`);
      expect({ status: r.status, json: r.json }).toEqual({ status: 200, json: { message: "Backup execution deleted." } });
      const file = "/data/coolify/backups/databases/parity-team-1/parity-postgres-b1paritypostgres00000001/pg-dump-parity-1767052800.dmp";
      expect(server.scripts[0]).toBe(`rm -f ${escapeshellarg(file)}`);
      expect(await query(db, "select uuid from scheduled_database_backup_executions where uuid = 'x1parityexecutionok00001'")).toEqual([]);
    });
  });

  it("a failure keeps the row and answers Coolify's 500", async () => {
    await fixture.inCase(async (db) => {
      await functional(db);
      const { env } = boundEnv(fakeServer([{ match: "rm -f", output: "", exitCode: 1 }]));
      const r = await api(env, db, "DELETE", `/databases/${DB}/backups/c1paritypgbackup00000001/executions/x1parityexecutionok00001`);
      expect({ status: r.status, json: r.json }).toEqual({ status: 500, json: { message: "Failed to delete backup execution." } });
      expect(await query(db, "select uuid from scheduled_database_backup_executions where uuid = 'x1parityexecutionok00001'")).toHaveLength(1);
    });
  });

  it("a schedule with every execution's files", async () => {
    await fixture.inCase(async (db) => {
      await functional(db);
      const server = fakeServer([{ match: "ls -A", output: "not empty\n" }]);
      const { env } = boundEnv(server);
      const r = await api(env, db, "DELETE", `/databases/${DB}/backups/c1paritypgbackup00000001?delete_s3=1`);
      expect({ status: r.status, json: r.json }).toEqual({ status: 200, json: { message: "Backup configuration and all executions deleted." } });
      expect(server.scripts.filter((s) => s.startsWith("rm -f"))).toHaveLength(1);
      expect(await query(db, "select uuid from scheduled_database_backups where uuid = 'c1paritypgbackup00000001'")).toEqual([]);
    });
  });
});

describe("the import's Workflow job", () => {
  it("runs the list on the server, then CleanupDatabaseImport; a timeout stops the restore first", async () => {
    await fixture.inCase(async (db) => {
      const cleanup = { container: DB, containerTmpPath: "/tmp/restore_0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11", scriptPath: "/tmp/restore_0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11.sh", operationUuid: "0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11" };
      for (const [exitCode, status] of [
        [0, "finished"],
        [124, "error"],
      ] as const) {
        const server = fakeServer([{ match: "restore it", output: "line 1\nline 2\n", exitCode }]);
        const steps: string[] = [];
        const result = await runImportJob(
          { do: async (name, fn) => (steps.push(name), fn()) },
          { db: () => ({ ...db, dispose: async () => undefined }) as never, executorFetch: () => server.fetch, secret: TEST_KEK, now: () => new Date("2026-12-02T10:00:00Z") },
          { orgId: ORG_UUID[T1]!, databaseImport: { id: 1, database: DB, serverId: "1", commands: ["echo restore it"], cleanup } },
        );
        expect(steps).toEqual(["import", "cleanup"]);
        expect(result).toEqual({ status, exitCode, output: "line 1\nline 2\n", finishedAt: "2026-12-02T10:00:00.000Z" });
        expect(server.scripts).toEqual(["echo restore it", importCleanupCommands(cleanup, exitCode === 124).join("\n")]);
      }
    });
  });
});

describe("an upload's chunks", () => {
  it("each chunk to the server, joined after the last one", async () => {
    const remote: string[][] = [];
    const uploads: string[] = [];
    const r = async (commands: string[]) => (remote.push(commands), { output: commands[0]!.includes("cat ") ? "9" : null });
    const up = async (path: string) => void uploads.push(path);
    const sql = new TextEncoder().encode("SELECT 1;");
    expect(await stageUploadChunk(r, up, DB, "u1", { name: "a.sql", bytes: sql }, { index: 0, total: 2, totalSize: 9 })).toEqual({ done: false, percent: 50 });
    const last = await stageUploadChunk(r, up, DB, "u1", { name: "a.sql", bytes: sql }, { index: 1, total: 2, totalSize: 9 });
    expect(last).toMatchObject({ done: true, filename: "a.sql", size: 9 });
    expect(uploads).toEqual([`/tmp/database-import-uploads/${DB}/u1/part-0`, `/tmp/database-import-uploads/${DB}/u1/part-1`]);
    expect(remote.map((c) => c[0]!.slice(0, 8))).toEqual(["mkdir -p", "mkdir -p", "for f in"]);
    expect(remote[2]![0]).toContain("cat '/tmp/database-import-uploads/b1paritypostgres00000001/u1/part-0' '/tmp/database-import-uploads/b1paritypostgres00000001/u1/part-1' > '/tmp/database-import-uploads/b1paritypostgres00000001/u1/restore'");
  });
  it("refuses what Coolify's validator refuses, and a request over 8 MiB", async () => {
    const noop = async () => ({ output: null });
    await expect(stageUploadChunk(noop, async () => undefined, DB, "u", { name: "a.sh", bytes: new Uint8Array(1) }, { index: 0, total: 1, totalSize: 1 })).rejects.toThrow(DATABASE_IMPORT_MESSAGES.unsupportedExtension);
    await expect(stageUploadChunk(noop, async () => undefined, DB, "u", { name: "a.gz", bytes: new TextEncoder().encode("not gzip") }, { index: 0, total: 1, totalSize: 8 })).rejects.toThrow(DATABASE_IMPORT_MESSAGES.uploadFailedValidation);
    await expect(stageUploadChunk(noop, async () => undefined, DB, "u", { name: "a.sql", bytes: new Uint8Array(8 * 1024 * 1024 + 1).fill(65) }, { index: 0, total: 1, totalSize: 1 })).rejects.toThrow(DATABASE_IMPORT_MESSAGES.uploadRequestTooLarge);
    expect(contentMatchesExtension(new Uint8Array([0x1f, 0x8b, 8]), "sql.gz", 3)).toBe(true);
    expect(contentMatchesExtension(new TextEncoder().encode("PGDMP\x01"), "dump", 6)).toBe(true);
    expect(contentMatchesExtension(new Uint8Array([5, 0, 0, 0, 0]), "bson", 5)).toBe(true);
  });
});

describe("without the bindings (DP-88's answers stay)", () => {
  it("an import from the server is 501", async () => {
    await fixture.inCase(async (db) => {
      await running(db);
      const env = { ENVIRONMENT: "test", DEPLOY_ENCRYPTION_KEY: TEST_KEK } as Env;
      const r = await api(env, db, "POST", `/databases/${DB}/imports`, JSON.stringify({ source: "server", path: "/backups/dump.sql" }));
      expect(r.status).toBe(501);
    });
  });
  it("the stream from the helper is Coolify's", () => {
    expect(streamFromHelper("backup-decompress-0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11", "db0000000000000000000001", GOLDEN_PATH)).toEqual(GOLDENS.streamFromHelper);
  });
});
