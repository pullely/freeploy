# Database import goldens (DP-148)

What Coolify's own PHP builds when it restores a backup into a database, so that the TypeScript port in
`apps/deploy-core-worker/src/databases/import-commands.ts` can be held to it
(`src/database-import-commands.test.ts`, and `src/database-imports.test.ts` for the scripts inside the commands an
import sends).

- `emit.php` — calls Coolify's real code and prints the results; nothing in it is a port. It boots the Laravel
  application as Coolify's test suite does, but writes no row: the databases are unsaved models with their raw
  attributes set as the original ones (`BaseModel::image()` reads `getRawOriginal('image')`).
  `DatabaseImportCommandBuilder::buildRestoreCommand()` for PostgreSQL (and a Supabase image), MySQL, MariaDB,
  MongoDB, SQLite (files `app.db, logs.db,bad name`; no file, `logs.db`, and `other.db`, which is refused), ClickHouse
  and Redis (refused), each with every combination of `dumpAll`, `replaceExisting`, `keepOwners` and
  `restoreMysqlUsers`; the import form's preview path `<temp_backup_file>` and a path with a quote;
  `buildNormalizeScript()`, `buildPostgresRestoreScanScript()`, `buildPostgresSafetyCommand()`;
  `StartDatabaseImport::streamFromHelper()` (private, called by reflection — it only builds commands); and
  `CleanupDatabaseImport::commands()` after a server-path import, an upload, an S3 import, with the restore stopped,
  and with paths that are not safe.
- `goldens.json` — its output. Never edited by hand. A PostgreSQL SQL restore that replaces the database names its
  temporary databases with `bin2hex(random_bytes(16))`: written as `{{suffix}}`.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/database-imports/emit.php "$PWD" \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/database-imports/goldens.json
```

The committed file was emitted with PHP 8.3.6 (cli); two runs give the same file.
