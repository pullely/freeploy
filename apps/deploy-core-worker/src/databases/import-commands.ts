// Derived from coollabsio/coolify@91b7e3e:app/Support/DatabaseImport/DatabaseImportCommandBuilder.php,
// app/Support/PostgresUser.php (shellExpression, clientHost), app/Actions/Database/StartDatabaseImport.php
// (copyIntoContainer, streamFromHelper, startS3Helper, setMinioClientAlias, the restore script's commands),
// app/Listeners/CleanupDatabaseImport.php (commands, stopRestoreCommand), app/Models/StandaloneSqlite.php (databaseFiles,
// databaseFilePath, defaultRestoreFile) and bootstrap/helpers/shared.php (isSafeTmpPath) (Apache-2.0), modified.
//
// DP-148: the shell Coolify runs to restore a backup into a database — the restore script of each engine (PostgreSQL
// with pg_restore or psql, the "all databases" variants, MySQL and MariaDB, MongoDB with mongorestore, SQLite), the
// helper's decompression of bz2, xz and zip backups, PostgreSQL's scan for COPY … PROGRAM and psql shell commands, the
// commands that copy the backup into the container and run the script, and the cleanup after the import. Byte for
// byte Coolify's (goldens: tests/deploy-core-worker/fixtures/database-imports). ClickHouse, Redis, KeyDB and Dragonfly
// have no import in Coolify.
import { escapeshellarg } from "../deployments/php.js";
import { postgresClientHost } from "./backup-job.js";

/** DatabaseImportCommandBuilder::databaseType()'s answer. */
export type ImportDatabaseType = "postgresql" | "mysql" | "mariadb" | "mongodb" | "sqlite" | "unsupported";

const PRELUDE = `fail() { echo "$1" >&2; exit 1; }
is_gzip() { [ "$(head -c 2 "$backup" | od -An -tx1 | tr -d ' \\n')" = 1f8b ]; }
stream() { if is_gzip; then gunzip -c "$backup"; else cat "$backup"; fi; }
header() { stream | head -c "$1" | od -An -tx1 | tr -d ' \\n'; }
is_tar() { [ "$(stream | head -c 262 | tail -c 5)" = ustar ]; }
is_text() { [ "$(stream | head -c 65536 | tr -d '\\000' | wc -c | tr -d ' ')" = "$(stream | head -c 65536 | wc -c | tr -d ' ')" ]; }
extract_tar() { work=$(mktemp -d) && trap 'rm -rf "$work"' EXIT && stream | tar -xf - -C "$work" || fail 'The tar backup cannot be extracted.'; }
use_single_tar_member() { [ "$(find "$work" -type f | wc -l | tr -d ' ')" = 1 ] && backup=$(find "$work" -type f); }
if is_gzip; then
  gunzip -t "$backup" || fail 'The gzip backup is corrupt or incomplete. Nothing was changed.'
fi
`;

const MYSQL_SYSTEM_DATABASE_FILTER = `function database(line) {
  if (index(line, "\`") > 0) { sub(/^[^\`]*\`/, "", line); sub(/\`.*$/, "", line); return tolower(line) }
  gsub(/\\/\\*[^*]*\\*\\//, " ", line)
  line = tolower(line)
  sub(/^[ \\t]*(use|create[ \\t]+(database|schema))[ \\t]+/, "", line)
  sub(/^if[ \\t]+not[ \\t]+exists[ \\t]+/, "", line)
  sub(/[ \\t;].*$/, "", line)
  return line
}
function is_system(name) { return name == "mysql" || name == "sys" || name == "performance_schema" || name == "information_schema" }
/^-- Current Database: \`/ { skip = is_system(database($0)) }
tolower($0) ~ /^[ \\t]*use[ \\t]/ { skip = is_system(database($0)) }
tolower($0) ~ /^[ \\t]*create[ \\t]+(database|schema)[ \\t]/ { if (is_system(database($0))) { next } skip = 0 }
/^\\/\\*!40103 SET TIME_ZONE=@OLD_TIME_ZONE/ { skip = 0 }
!skip { print }`;

const MYSQL_CLIENT_COMMAND_PATTERN = String.raw`(^|[^\\])(\\\\)*\\[!TPe.]`;
const MYSQL_NAMED_CLIENT_COMMAND_PATTERN = "^[[:space:]]*(system|tee|pager|edit|source)([[:space:]]|;|$)";
const POSTGRES_COPY_DATA_FILTER = String.raw`data { if ($0 == "\\.") data = 0; next } { print } /^COPY .* FROM stdin;$/ { data = 1 }`;

/** PostgresUser::ENV_NAMES and DEFAULT. */
const POSTGRES_USER_ENV_NAMES = ["POSTGRES_USER", "PGUSER", "POSTGRESQL_USERNAME"];

/** PostgresUser::shellExpression(): ${POSTGRES_USER:-${PGUSER:-${POSTGRESQL_USERNAME:-postgres}}}. */
export function postgresUserShellExpression(): string {
  return [...POSTGRES_USER_ENV_NAMES].reverse().reduce((fallback, name) => `\${${name}:-${fallback}}`, "postgres");
}

/** What the builder reads of the database. */
export interface ImportResource {
  type: ImportDatabaseType;
  image: string | null;
  /** StandaloneSqlite::databaseFiles() (SQLite only). */
  sqliteFiles?: string[];
}

/** The restore's options (DatabaseImportSource). */
export interface RestoreOptions {
  dumpAll: boolean;
  replaceExisting: boolean;
  keepOwners: boolean;
  sqliteDatabase: string | null;
  restoreMysqlUsers: boolean;
}

/** DatabaseImportCommandBuilder::databaseType() of a type text (the morph class, or a service database's type). */
export function importDatabaseType(text: string): ImportDatabaseType {
  const t = text.toLowerCase();
  if (t.includes("postgres")) return "postgresql";
  if (t.includes("mariadb")) return "mariadb";
  if (t.includes("mysql")) return "mysql";
  if (t.includes("mongo")) return "mongodb";
  if (t.includes("sqlite")) return "sqlite";
  return "unsupported";
}

/** supports() */
export const importSupported = (type: ImportDatabaseType): boolean => type !== "unsupported";

/** StandaloneSqlite::DATA_DIRECTORY and DATABASES_PATTERN. */
const SQLITE_DATA_DIRECTORY = "/var/lib/sqlite";
const SQLITE_DATABASES_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** StandaloneSqlite::databaseFiles() */
export function sqliteDatabaseFiles(sqliteDatabases: string | null): string[] {
  return String(sqliteDatabases ?? "")
    .split(",")
    .map((f) => f.trim())
    .filter((f) => f !== "" && SQLITE_DATABASES_PATTERN.test(f));
}

export const SQLITE_NOT_OWN_FILE = "The SQLite database file is not one of the files of this database.";

/** StandaloneSqlite::databaseFilePath() */
export function sqliteDatabaseFilePath(files: string[], file: string | null): string {
  const chosen = file ?? files[0] ?? null;
  if (chosen === null || !files.includes(chosen)) throw new Error(SQLITE_NOT_OWN_FILE);
  return `${SQLITE_DATA_DIRECTORY}/${chosen}`;
}

/** StandaloneSqlite::defaultRestoreFile() */
export function sqliteDefaultRestoreFile(files: string[], backupName: string | null): string | null {
  const name = String(backupName ?? "").replace(/\/+$/, "").split("/").pop() ?? "";
  const matches = files.filter((f) => name === f || name.startsWith(`${f}.`) || name.startsWith(`sqlite-backup-${f}-`)).sort((a, b) => b.length - a.length);
  return matches[0] ?? files[0] ?? null;
}

/** postgresqlPrelude() */
function postgresqlPrelude(image: string | null): string {
  const host = postgresClientHost(image);
  const hostExport = host === null ? "" : `export PGHOST=${escapeshellarg(host)}\n`;
  return `${hostExport}pg_user=${postgresUserShellExpression()}\ncheck_connection() {
  psql -U "$pg_user" -d template1 -Atc 'SELECT 1' >/dev/null 2>&1 || fail "Cannot connect to PostgreSQL as user \\"$pg_user\\". Set POSTGRES_USER on the database container to its superuser. Nothing was changed."
}
check_superuser() {
  [ "$(psql -U "$pg_user" -d template1 -Atc 'SELECT rolsuper FROM pg_roles WHERE rolname = current_user' 2>/dev/null)" = t ] || fail "Restoring all databases needs a PostgreSQL superuser, and \\"$pg_user\\" is not one or cannot connect. Set POSTGRES_USER on the database container to its superuser. Nothing was changed."
}
`;
}

/** postgresqlSingle(); `suffix`: bin2hex(random_bytes(16)) of the temporary database names. */
function postgresqlSingle(replaceExisting: boolean, keepOwners: boolean, suffix: string): string {
  const owners = keepOwners ? "" : " --no-owner --no-acl";
  const clean = replaceExisting ? " --clean --if-exists" : "";
  const sqlRestore = replaceExisting
    ? `\n  new=coolify_restore_new_${suffix}\n  old=coolify_restore_old_${suffix}\n` +
      `
  check_connection
  echo 'SQL backups cannot replace single objects. The backup is restored into a new database first; the current database is replaced only when that restore succeeds.'
  if ! existing=$(printf '%s\\n' "SELECT 1 FROM pg_database WHERE datname IN (:'new', :'old');" | psql -v ON_ERROR_STOP=1 -At -v new="$new" -v old="$old" -U "$pg_user" -d template1); then
    fail 'The temporary database names could not be checked. Nothing was changed.'
  fi
  [ -z "$existing" ] || fail 'A temporary database name is already in use. Nothing was changed.'
  createdb -U "$pg_user" "$new" || exit 1
  if ! stream | psql -v ON_ERROR_STOP=1 --single-transaction -U "$pg_user" -d "$new"; then
    PGOPTIONS='-c client_min_messages=warning' dropdb --maintenance-db=template1 -U "$pg_user" --if-exists "$new"
    fail 'The SQL restore failed. The current database was not changed.'
  fi
  if ! printf '%s\\n' "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = :'db' AND pid <> pg_backend_pid();" 'ALTER DATABASE :"db" RENAME TO :"old";' 'ALTER DATABASE :"new" RENAME TO :"db";' | psql -v ON_ERROR_STOP=1 -v db="$db" -v old="$old" -v new="$new" -U "$pg_user" -d template1 >/dev/null; then
    # Undo a half-done swap: the current database keeps its name and data.
    printf '%s\\n' 'ALTER DATABASE :"old" RENAME TO :"db";' | psql -v db="$db" -v old="$old" -U "$pg_user" -d template1 >/dev/null 2>&1
    PGOPTIONS='-c client_min_messages=warning' dropdb --maintenance-db=template1 -U "$pg_user" --if-exists "$new"
    fail 'The current database is in use and could not be replaced. Nothing was changed.'
  fi
  PGOPTIONS='-c client_min_messages=warning' dropdb --maintenance-db=template1 -U "$pg_user" --if-exists "$old" || exit 1`
    : `
  check_connection
  stream | psql -v ON_ERROR_STOP=1 --single-transaction -U "$pg_user" -d "$db"`;
  return `db=\${POSTGRES_DB:-$pg_user}
if [ "$(stream | head -c 5)" = PGDMP ] || is_tar; then
  check_connection
  stream | pg_restore --exit-on-error --single-transaction${owners}${clean} -U "$pg_user" -d "$db"
elif ! is_text; then
  fail 'Unsupported PostgreSQL backup format. Use a pg_dump archive (custom or tar format) or an SQL file.'
elif stream | head -c 4096 | grep -q 'PostgreSQL database cluster dump'; then
  fail 'This backup contains all databases. Select "Backup contains all databases" to restore it.'
else${sqlRestore}
fi`;
}

/** postgresqlDumpAll() */
const POSTGRESQL_DUMP_ALL = `db=\${POSTGRES_DB:-$pg_user}
if [ "$(stream | head -c 5)" = PGDMP ] || is_tar; then
  kind=archive
  stream | pg_restore -l >/dev/null 2>&1 || fail 'pg_restore cannot read this backup archive. Nothing was changed.'
elif is_text; then
  kind=sql
else
  fail 'Unsupported PostgreSQL backup format. Use a pg_dump archive (custom or tar format) or an SQL file. Nothing was changed.'
fi
check_superuser
psql -U "$pg_user" -d template1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IS NOT NULL AND pid <> pg_backend_pid()" || exit 1
psql -U "$pg_user" -d template1 -t -c "SELECT datname FROM pg_database WHERE NOT datistemplate" | xargs -I {} dropdb -U "$pg_user" --maintenance-db=template1 --if-exists {} || exit 1
createdb -U "$pg_user" "$db" || exit 1
[ "$db" = postgres ] || createdb -U "$pg_user" postgres || exit 1
if [ "$kind" = archive ]; then
  stream | pg_restore -U "$pg_user" -d "$db"
else
  stream | psql -U "$pg_user" -d "$db"
fi`;

/** mysql() */
function mysql(binary: string, prefix: string, dumpAll: boolean, restoreMysqlUsers: boolean): string {
  const commandPattern = escapeshellarg(MYSQL_CLIENT_COMMAND_PATTERN);
  const namedCommandPattern = escapeshellarg(MYSQL_NAMED_CLIENT_COMMAND_PATTERN);
  const variables = prefix === "MYSQL" ? "" : ["USER", "PASSWORD", "DATABASE", "ROOT_PASSWORD"].map((name) => `: "\${${prefix}_${name}:=\${MYSQL_${name}:-}}"\n`).join("");
  let preflight = `${variables}if is_tar; then
  extract_tar
  use_single_tar_member || fail 'A tar backup must contain exactly one SQL dump. Nothing was changed.'
fi
is_text || fail 'Unsupported backup format. Use an SQL dump. Nothing was changed.'
if stream | LC_ALL=C grep -Eq ${commandPattern} || stream | LC_ALL=C grep -Eiq ${namedCommandPattern}; then
  fail 'Blocked restore: the backup contains a ${binary} client command (system, tee, pager, edit or source). If you trust this dump, restore it from the database container terminal. Nothing was changed.'
fi
`;
  const clientSafety = `client_safety=
if ${binary} --help 2>/dev/null | grep -q -e '--sandbox'; then
  client_safety=--sandbox
elif ${binary} --help 2>/dev/null | grep -q -e '--commands'; then
  client_safety=--commands=FALSE
fi
`;
  if (!dumpAll) {
    return `${preflight}${clientSafety}if [ "$(stream | grep -c '^USE \`')" -gt 1 ]; then
  fail 'This backup contains more than one database. Select "Backup contains all databases" to restore it. Nothing was changed.'
fi
stream | ${binary} $client_safety -u $${prefix}_USER -p$${prefix}_PASSWORD $${prefix}_DATABASE`;
  }
  const rootLogin = '-u root ${root_password:+"-p$root_password"}';
  const root = `${binary} ${rootLogin}`;
  const selectRootLogin = `root_password=\${${prefix}_ROOT_PASSWORD:-}
if ! ${root} -N -e 'SELECT 1' >/dev/null 2>&1 && ${binary} -u root -N -e 'SELECT 1' >/dev/null 2>&1; then
  root_password=
fi
`;
  const database = `\${${prefix}_DATABASE:-default}`;
  let source: string;
  if (restoreMysqlUsers) source = "stream";
  else {
    preflight += "command -v awk >/dev/null 2>&1 || fail 'awk is required to skip the system databases of the backup. Nothing was changed.'\n";
    source = `{ stream | awk ${escapeshellarg(MYSQL_SYSTEM_DATABASE_FILTER)} || echo 'Freeploy could not filter the system databases of the backup;'; }`;
  }
  return `${preflight}${clientSafety}${selectRootLogin}for pid in $(${root} -N -e "SELECT id FROM information_schema.processlist WHERE user != 'root';"); do ${root} -e "KILL $pid" 2>/dev/null || true; done
${root} -N -e "SELECT CONCAT('DROP DATABASE IF EXISTS \\\`',schema_name,'\\\`;') FROM information_schema.schemata WHERE schema_name NOT IN ('information_schema','mysql','performance_schema','sys');" | ${root} || exit 1
${root} -e "CREATE DATABASE IF NOT EXISTS \\\`${database}\\\`;" || exit 1
${source} | ${binary} $client_safety ${rootLogin} ${database}`;
}

/** mongodb() */
function mongodb(replaceExisting: boolean): string {
  const drop = replaceExisting ? " --drop" : "";
  return `restore() { mongorestore --authenticationDatabase=admin --username $MONGO_INITDB_ROOT_USERNAME --password $MONGO_INITDB_ROOT_PASSWORD --uri mongodb://localhost:27017${drop} "$@"; }
if is_tar; then
  extract_tar
  if ! use_single_tar_member; then
    bson=$(find "$work" -type f \\( -name '*.bson' -o -name '*.bson.gz' \\) | head -n 1)
    [ -n "$bson" ] || fail 'The tar backup does not contain a mongodump directory. Nothing was changed.'
    root=$(dirname "$(dirname "$bson")")
    if find "$root" -type f -name '*.bson.gz' | grep -q .; then restore --gzip --dir="$root"; else restore --dir="$root"; fi
    exit $?
  fi
fi
[ "$(header 4)" = 6de29981 ] || fail 'Unsupported MongoDB backup format. Use a mongodump archive or a dump directory packed as tar. Single .bson files are not supported. Nothing was changed.'
if is_gzip; then restore --gzip --archive="$backup"; else restore --archive="$backup"; fi`;
}

/** sqlite() */
function sqlite(file: string): string {
  const escaped = escapeshellarg(file);
  return `stream > "$backup.db" || fail 'The backup cannot be read. Nothing was changed.'
[ "$(head -c 15 "$backup.db")" = 'SQLite format 3' ] || { rm -f "$backup.db"; fail 'The backup is not a SQLite database. Nothing was changed.'; }
sqlite3 -bail ${escaped} '.timeout 10000' ".restore $backup.db"; status=$?; rm -f "$backup.db"; exit $status`;
}

/** A new bin2hex(random_bytes(16)). */
export function randomSuffix(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const IMPORT_NOT_SUPPORTED = "Database import is not supported for this database type.";

/** buildRestoreCommand() */
export function buildRestoreCommand(resource: ImportResource, path: string, o: RestoreOptions, suffix: string = randomSuffix()): string {
  let script: string;
  switch (resource.type) {
    case "postgresql":
      script = postgresqlPrelude(resource.image) + (o.dumpAll ? POSTGRESQL_DUMP_ALL : postgresqlSingle(o.replaceExisting, o.keepOwners, suffix));
      break;
    case "mysql":
      script = mysql("mysql", "MYSQL", o.dumpAll, o.restoreMysqlUsers);
      break;
    case "mariadb":
      script = mysql("mariadb", "MARIADB", o.dumpAll, o.restoreMysqlUsers);
      break;
    case "mongodb":
      script = mongodb(o.replaceExisting);
      break;
    case "sqlite":
      script = sqlite(sqliteDatabaseFilePath(resource.sqliteFiles ?? [], o.sqliteDatabase));
      break;
    default:
      throw new Error(IMPORT_NOT_SUPPORTED);
  }
  return `backup=${escapeshellarg(path)}\n${PRELUDE}${script}`;
}

/** buildNormalizeScript() */
export function buildNormalizeScript(source: string, target: string): string {
  return `f=${escapeshellarg(source)}
out=${escapeshellarg(target)}
case "$(head -c 6 "$f" | od -An -tx1 | tr -d ' \\n')" in
  425a68*) bunzip2 -c "$f" > "$out" || { echo 'The bz2 backup cannot be decompressed.' >&2; exit 1; } ;;
  fd377a585a00) unxz -c "$f" > "$out" || { echo 'The xz backup cannot be decompressed.' >&2; exit 1; } ;;
  504b0304*)
    d=$(mktemp -d) && unzip -q "$f" -d "$d" || { echo 'The zip backup cannot be extracted.' >&2; exit 1; }
    [ "$(find "$d" -type f | wc -l | tr -d ' ')" = 1 ] || { echo 'A zip backup must contain exactly one file.' >&2; exit 1; }
    mv "$(find "$d" -type f)" "$out" ;;
  *) mv "$f" "$out" ;;
esac`;
}

/** buildPostgresRestoreScanScript() */
export function buildPostgresRestoreScanScript(type: ImportDatabaseType, path: string): string | null {
  if (type !== "postgresql") return null;
  const escapedPath = escapeshellarg(path);
  const sep = String.raw`([[:space:]]|~|/\*.*\*/|--[^~]*~)`;
  const sqlPattern = `(from|to)${sep}+program|lo_(import|export)${sep}*\\(|alter${sep}+system${sep}+(set|reset)`;
  const psqlPattern = String.raw`(^|[^\\])(\\\\)*\\(!|(o|out|gx?|w|write)[[:space:]][^\\]*\||copy[[:space:]].*program|(setenv|e|edit|ef|ev|i|ir|include|include_relative)([[:space:]]|$)|([^nbv[:space:]\\]|[nbv][^[:space:]\\])[^[:space:]\\]*[[:space:]][^\\]*` + "`)";
  const escapedSqlPattern = escapeshellarg(sqlPattern);
  const escapedPsqlPattern = escapeshellarg(psqlPattern);
  const contents = `{ gunzip -cf ${escapedPath} 2>/dev/null || cat ${escapedPath}; }`;
  const withoutCopyData = (source: string) => `{ ${source} | LC_ALL=C awk ${escapeshellarg(POSTGRES_COPY_DATA_FILTER)} || echo '\\! from program'; }`;
  const scan = (source: string) => `${withoutCopyData(source)} | LC_ALL=C grep -Eiq ${escapedPsqlPattern} || ${withoutCopyData(source)} | tr -d '~' | tr '\\n\\r' '~~' | LC_ALL=C grep -Eiq ${escapedSqlPattern}`;
  const customScan = scan('pg_restore -f - "$inspect" 2>/dev/null');
  const sqlScan = scan(contents);
  const blockedProgram = "echo 'Blocked PostgreSQL restore: the backup contains a COPY ... PROGRAM, psql shell command, lo_import/lo_export, or ALTER SYSTEM pattern. If you trust this dump, restore it from the database container terminal.'; exit 1";
  const blockedInspect = "echo 'Blocked PostgreSQL restore: unable to inspect custom archive.'; exit 1";
  return `command -v awk >/dev/null 2>&1 || { echo 'Blocked PostgreSQL restore: awk is required to scan the backup.'; exit 1; }
header=$(${contents} | head -c 5)
tar_magic=$(${contents} | head -c 262 | tail -c 5)
if [ "$header" = 'PGDMP' ] || [ "$tar_magic" = 'ustar' ]; then
  inspect=$(mktemp)
  trap 'rm -f "$inspect"' EXIT
  if ! ${contents} > "$inspect"; then
    ${blockedInspect}
  fi
  if ! pg_restore -l "$inspect" >/dev/null 2>&1; then
    ${blockedInspect}
  fi
  if ${customScan}; then
    ${blockedProgram}
  fi
elif ${sqlScan}; then
  ${blockedProgram}
fi`;
}

/** buildPostgresSafetyCommand(): the container name is not escaped, as in Coolify (it is a validated container name). */
export function buildPostgresSafetyCommand(type: ImportDatabaseType, container: string, path: string): string | null {
  const script = buildPostgresRestoreScanScript(type, path);
  return script === null ? null : `docker exec ${container} sh -c ${escapeshellarg(script)}`;
}

// ── StartDatabaseImport's commands ──────────────────────────────────────────

/** Whether the first bytes (od's hex) are a bz2, xz or zip backup: copyIntoContainer() sends those through the helper. */
export function needsDecompression(magic: string): boolean {
  return /^(425a68|fd377a585a00|504b0304)/.test(magic.replace(/[^0-9a-f]/gi, "").toLowerCase());
}

/** streamFromHelper() */
export function streamFromHelper(helper: string, container: string, containerPath: string): string[] {
  const target = escapeshellarg(containerPath);
  const writer = `cat > ${target} && [ -s ${target} ] || { echo 'The backup is empty or could not be read.' >&2; exit 1; }`;
  return [
    `docker exec ${escapeshellarg(helper)} sh -c ${escapeshellarg(buildNormalizeScript("/tmp/restore", "/tmp/restore.prepared"))}`,
    `docker exec ${escapeshellarg(helper)} cat /tmp/restore.prepared | docker exec -i ${escapeshellarg(container)} sh -c ${escapeshellarg(writer)}`,
  ];
}

/** copyIntoContainer()'s helper: its name and the commands that start it (run before the import). */
export const decompressHelperName = (operation: string): string => `backup-decompress-${operation}`;
export function decompressHelperStartCommands(helper: string, helperImage: string): string[] {
  return [`docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`, `docker run -d --network none --name ${escapeshellarg(helper)} ${escapeshellarg(helperImage)} sleep 86400`];
}

/** copyIntoContainer()'s commands of the import: a plain copy, or through the started helper. */
export function copyIntoContainerCommands(path: string, decompress: boolean, helper: string, container: string, containerPath: string): string[] {
  if (!decompress) return [`docker cp ${escapeshellarg(path)} ${escapeshellarg(`${container}:${containerPath}`)}`];
  return [`docker cp ${escapeshellarg(path)} ${escapeshellarg(`${helper}:/tmp/restore`)}`, ...streamFromHelper(helper, container, containerPath), `docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`];
}

/** startS3Helper(): the helper's name and its start (S3Storage::minioClientEnvOptions()). */
export const s3RestoreHelperName = (operation: string): string => `s3-restore-${operation}`;
export function s3HelperStartCommands(helper: string, network: string, region: string, skipTlsVerification: boolean, helperImage: string): string[] {
  return [
    `docker rm -f ${escapeshellarg(helper)} 2>/dev/null || true`,
    `docker run -d --network ${escapeshellarg(network)} --name ${escapeshellarg(helper)} ${`-e ${escapeshellarg(`MC_REGION=${region}`)}${skipTlsVerification ? " -e MC_INSECURE=true" : ""}`} ${escapeshellarg(helperImage)} sleep 86400`,
  ];
}

/** setMinioClientAlias()'s remote command (the key and the secret on its stdin). */
export function s3HelperAliasCommand(helper: string, usePathStyleEndpoint: boolean, endpoint: string): string {
  return `docker exec -i ${escapeshellarg(helper)} mc alias set --api S3v4${usePathStyleEndpoint ? "" : " --path off"} s3temp ${escapeshellarg(endpoint)} >/dev/null`;
}

/** startS3Helper()'s download command. */
export const s3DownloadCommand = (helper: string, bucket: string, key: string): string => `docker exec ${escapeshellarg(helper)} mc cp ${escapeshellarg(`s3temp/${bucket}/${key}`)} /tmp/restore`;

/** The commands that write the restore script, copy it into the container and run it (startImport()). */
export function restoreScriptCommands(container: string, scriptPath: string, restoreScript: string): string[] {
  const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(restoreScript)));
  return [
    `echo ${escapeshellarg(encoded)} | base64 -d > ${escapeshellarg(scriptPath)}`,
    `chmod +x ${escapeshellarg(scriptPath)}`,
    `docker cp ${escapeshellarg(scriptPath)} ${escapeshellarg(`${container}:${scriptPath}`)}`,
    `rm -f ${escapeshellarg(scriptPath)}`,
    `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg('"$0"; status=$?; [ "$status" -ne 124 ] && [ "$status" -ne 255 ] || status=1; exit "$status"')} ${escapeshellarg(scriptPath)}`,
  ];
}

// ── CleanupDatabaseImport ───────────────────────────────────────────────────

/** DatabaseImportCleanup's data: names and paths only, never a credential. */
export interface ImportCleanup {
  container: string;
  containerTmpPath: string;
  scriptPath: string;
  operationUuid: string;
  containerName?: string;
  serverTmpPath?: string;
}

/** isSafeTmpPath() */
export function isSafeTmpPath(path: string | null | undefined): boolean {
  if (path === null || path === undefined || path.trim() === "") return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path.replace(/\+/g, " "));
  } catch {
    decoded = path;
  }
  if (decoded.length < 6 || !decoded.startsWith("/tmp/") || decoded.includes("..") || decoded.includes("\0")) return false;
  const parts = decoded.replace(/\/+$/, "").split("/").filter((p) => p !== "" && p !== ".");
  return parts.length >= 2 && parts[0] === "tmp";
}

const STOP_ROUNDS = 30;
const STOP_TERM_ROUNDS = 10;
const STOP_RESTORE_SCRIPT = `op=__OPERATION_PATH__
info() {
  pp=; st=
  while read -r k v rest; do
    case "$k" in PPid:) pp=$v ;; State:) st=$v ;; esac
  done 2>/dev/null < "/proc/$1/status"
}
skip=" $$ "
p=$$
while [ "$p" -gt 1 ] 2>/dev/null; do
  info "$p"
  [ -n "$pp" ] || break
  skip="$skip$pp "
  p=$pp
done
scan() {
  all=; zombies=; pids=
  for d in /proc/[0-9]*; do
    p=\${d#/proc/}
    case "$skip" in *" $p "*) continue ;; esac
    info "$p"
    [ -n "$pp" ] || continue
    all="$all $p:$pp"
    if [ "$st" = Z ]; then zombies="$zombies $p"; continue; fi
    if tr '\\000' ' ' < "$d/cmdline" 2>/dev/null | grep -qF -- "$op"; then pids="$pids $p"; fi
  done
  found=1
  while [ -n "$found" ]; do
    found=
    for e in $all; do
      p=\${e%%:*}
      case "$pids " in *" $p "*) continue ;; esac
      case "$pids " in *" \${e#*:} "*) pids="$pids $p"; found=1 ;; esac
    done
  done
}
roots=
for round in __ROUNDS__; do
  scan
  [ -n "$pids" ] || exit 0
  sig=TERM
  [ "$round" -le __TERM_ROUNDS__ ] || sig=KILL
  previous=$roots; roots=; targets=
  for e in $all; do
    p=\${e%%:*}; pp=\${e#*:}
    case "$pids " in *" $p "*) ;; *) continue ;; esac
    case "$zombies " in *" $p "*) continue ;; esac
    case "$all " in *":$p "*) continue ;; esac
    [ "$pp" != 1 ] || continue
    case "$pids " in
      *" $pp "*) targets="$targets $p" ;;
      *) roots="$roots $p"; case "$previous " in *" $p "*) targets="$targets $p" ;; esac ;;
    esac
  done
  if [ -n "$targets" ]; then
    echo "Stopping the database import processes ($sig):$targets"
    kill -$sig $targets 2>/dev/null
  fi
  sleep 1
done
echo "Some database import processes still run:$pids" >&2
exit 0`;

/** stopRestoreCommand() */
export function stopRestoreCommand(container: string, operationUuid: string): string {
  const script = STOP_RESTORE_SCRIPT.replace("__OPERATION_PATH__", escapeshellarg(`/tmp/restore_${operationUuid}`))
    .replace("__ROUNDS__", Array.from({ length: STOP_ROUNDS }, (_, i) => String(i + 1)).join(" "))
    .replace("__TERM_ROUNDS__", String(STOP_TERM_ROUNDS));
  return `docker exec ${escapeshellarg(container)} sh -c ${escapeshellarg(script)} 2>/dev/null || true`;
}

/** CleanupDatabaseImport::commands(): the helper, the server's temporary file and the container's; the restore stopped first when asked. */
export function importCleanupCommands(data: ImportCleanup, stopRestore = false): string[] {
  const commands: string[] = [];
  if (stopRestore && data.container) commands.push(stopRestoreCommand(data.container, data.operationUuid));
  if (data.containerName) commands.push(`docker rm -f ${escapeshellarg(data.containerName)} 2>/dev/null || true`);
  if (isSafeTmpPath(data.serverTmpPath)) commands.push(`rm -f ${escapeshellarg(data.serverTmpPath!)} 2>/dev/null || true`);
  if (data.container) {
    for (const path of [data.containerTmpPath, data.scriptPath]) {
      if (isSafeTmpPath(path)) commands.push(`docker exec ${escapeshellarg(data.container)} rm -f ${escapeshellarg(path)} 2>/dev/null || true`);
    }
  }
  return commands;
}
