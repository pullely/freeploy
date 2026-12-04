// DP-148: the restore commands of a database import (databases/import-commands.ts) against Coolify's own
// DatabaseImportCommandBuilder, StartDatabaseImport::streamFromHelper() and CleanupDatabaseImport
// (fixtures/database-imports/goldens.json, emitted by emit.php from Coolify's PHP), byte for byte.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildNormalizeScript,
  buildPostgresRestoreScanScript,
  buildPostgresSafetyCommand,
  buildRestoreCommand,
  importCleanupCommands,
  importDatabaseType,
  needsDecompression,
  sqliteDatabaseFiles,
  sqliteDefaultRestoreFile,
  streamFromHelper,
  type ImportResource,
} from "@deploy-core-worker/databases/import-commands";
import { productName } from "./product-name.js";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/database-imports/goldens.json"), "utf8")) as {
  restore: Record<string, string>;
  normalize: string;
  scan: Record<string, string | null>;
  safety: string;
  streamFromHelper: string[];
  cleanup: Record<string, string[]>;
};
const PATH = "/tmp/restore_0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11";
const OP = "0b6c8a52-5f0e-4d0e-9c47-6a3b1f2e8d11";
const CONTAINER = "db0000000000000000000001";

const RESOURCES: Record<string, ImportResource> = {
  postgresql: { type: importDatabaseType("App\\Models\\StandalonePostgresql"), image: "postgres:17-alpine" },
  "postgresql-supabase": { type: "postgresql", image: "supabase/postgres:15.8.1.048" },
  mysql: { type: importDatabaseType("App\\Models\\StandaloneMysql"), image: "mysql:8" },
  mariadb: { type: importDatabaseType("App\\Models\\StandaloneMariadb"), image: "mariadb:11" },
  mongodb: { type: importDatabaseType("App\\Models\\StandaloneMongodb"), image: "mongo:7" },
  sqlite: { type: importDatabaseType("App\\Models\\StandaloneSqlite"), image: null, sqliteFiles: sqliteDatabaseFiles("app.db, logs.db,bad name") },
  clickhouse: { type: importDatabaseType("App\\Models\\StandaloneClickhouse"), image: null },
  redis: { type: importDatabaseType("App\\Models\\StandaloneRedis"), image: null },
};

function caseOf(key: string): { resource: ImportResource; path: string; dumpAll: boolean; replace: boolean; keepOwners: boolean; users: boolean; file: string | null } {
  if (key === "postgresql.placeholder") return { resource: RESOURCES.postgresql!, path: "<temp_backup_file>", dumpAll: false, replace: false, keepOwners: false, users: false, file: null };
  if (key === "mysql.quoted path") return { resource: RESOURCES.mysql!, path: "/tmp/it's here", dumpAll: false, replace: false, keepOwners: false, users: false, file: null };
  const file = /\.((?:logs|other)\.db)$/.exec(key)?.[1] ?? null;
  const [name, ...flags] = key.replace(/\.(logs|other)\.db$/, "").split(".");
  return { resource: RESOURCES[name!]!, path: PATH, dumpAll: flags.includes("dump-all"), replace: flags.includes("replace"), keepOwners: flags.includes("keep-owners"), users: flags.includes("mysql-users"), file };
}

describe("buildRestoreCommand() is Coolify's (DP-148)", () => {
  it.each(Object.keys(GOLDENS.restore).map((k) => [k]))("%s", (key) => {
    const c = caseOf(key);
    const golden = GOLDENS.restore[key]!;
    const run = () => buildRestoreCommand(c.resource, c.path, { dumpAll: c.dumpAll, replaceExisting: c.replace, keepOwners: c.keepOwners, sqliteDatabase: c.file, restoreMysqlUsers: c.users }, "{{suffix}}");
    if (golden.startsWith("!")) expect(run).toThrow(golden.slice(1));
    else expect(run()).toBe(productName(golden));
  });
  it("covers every engine Coolify imports, and refuses the others", () => {
    expect(Object.keys(GOLDENS.restore).length).toBe(8 * 16 + 2 * 16 + 2);
    expect(GOLDENS.restore.clickhouse!.startsWith("!")).toBe(true);
    expect(GOLDENS.restore.redis!.startsWith("!")).toBe(true);
  });
});

describe("the helper's commands are Coolify's", () => {
  it("buildNormalizeScript()", () => expect(buildNormalizeScript("/tmp/restore", "/tmp/restore.prepared")).toBe(GOLDENS.normalize));
  it("buildPostgresRestoreScanScript()", () => {
    expect(buildPostgresRestoreScanScript("postgresql", PATH)).toBe(GOLDENS.scan.postgresql);
    expect(buildPostgresRestoreScanScript("mysql", PATH)).toBe(GOLDENS.scan.mysql);
  });
  it("buildPostgresSafetyCommand()", () => expect(buildPostgresSafetyCommand("postgresql", CONTAINER, PATH)).toBe(GOLDENS.safety));
  it("streamFromHelper()", () => expect(streamFromHelper(`backup-decompress-${OP}`, CONTAINER, PATH)).toEqual(GOLDENS.streamFromHelper));
  it("needsDecompression() reads od's hex as copyIntoContainer() does", () => {
    expect(needsDecompression(" 42 5a 68 39 31 41\n")).toBe(true);
    expect(needsDecompression("fd 37 7a 58 5a 00")).toBe(true);
    expect(needsDecompression("50 4b 03 04 14 00")).toBe(true);
    expect(needsDecompression("1f 8b 08 00 00 00")).toBe(false);
    expect(needsDecompression("50 47 44 4d 50 01")).toBe(false);
  });
});

describe("CleanupDatabaseImport::commands() is Coolify's", () => {
  const data = { container: CONTAINER, containerTmpPath: PATH, scriptPath: `${PATH}.sh`, operationUuid: OP };
  it("after a server-path import", () => expect(importCleanupCommands(data)).toEqual(GOLDENS.cleanup.server));
  it("after an upload", () => expect(importCleanupCommands({ ...data, serverTmpPath: `/tmp/database-import-${OP}`, containerName: `backup-decompress-${OP}` })).toEqual(GOLDENS.cleanup.upload));
  it("after an S3 import", () => expect(importCleanupCommands({ ...data, containerName: `s3-restore-${OP}` })).toEqual(GOLDENS.cleanup.s3));
  it("stopping the restore", () => expect(importCleanupCommands(data, true)).toEqual(GOLDENS.cleanup.stop));
  it("skipping unsafe paths", () => expect(importCleanupCommands({ ...data, containerTmpPath: "/var/lib/x", scriptPath: "/tmp/../etc/passwd", serverTmpPath: "/tmp/" })).toEqual(GOLDENS.cleanup["unsafe paths"]));
});

describe("StandaloneSqlite's restore file", () => {
  const files = ["app.db", "logs.db"];
  it("defaultRestoreFile(): the file named in the backup, else the first", () => {
    expect(sqliteDefaultRestoreFile(files, "/data/coolify/backups/databases/team-1/x/sqlite-backup-logs.db-1700000000-abc.gz")).toBe("logs.db");
    expect(sqliteDefaultRestoreFile(files, "logs.db.gz")).toBe("logs.db");
    expect(sqliteDefaultRestoreFile(files, "dump.gz")).toBe("app.db");
    expect(sqliteDefaultRestoreFile([], null)).toBeNull();
  });
});
