# Database backup goldens (DP-145)

What Coolify's own PHP does when it runs a database backup, so that the TypeScript port in
`apps/deploy-core-worker/src/databases/backup-job.ts` can be held to it
(`src/database-backup-job.test.ts`).

- `cases.json` — the cases, written by hand: `defaults` and 25 `runs`, each what differs from the
  defaults — the engine, the database's row (name, image, status, credentials), the server's
  settings, the backup schedule's columns, its S3 storages, earlier executions (with an S3 copy when
  `replica`), and what each SSH process answers (`responses`: the first rule whose `match` is in the
  script answers; a `sequence` answers its n-th match with its n-th entry).
- `fake-s3.php` — the S3 endpoint of the storages, served on 127.0.0.1:9766 by `emit.php` while it
  runs. It records every request and answers a GET with an empty listing and a DELETE with 204.
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it is
  a port. It boots the Laravel application as Coolify's test suite does (the `testing` connection:
  SQLite in memory, every migration), builds each case's team, server, destination, project,
  environment, database, schedule, storages and executions as real models and rows, and runs
  `(new DatabaseBackupJob($backup))->handle()` (and `failed()` when it throws). `Process::fake()`
  answers every SSH process and records its script — for `setMinioClientAlias()`, which runs one
  command with its own stdin, the command and the stdin. The instance settings let a storage be on
  localhost, and `SafeWebhookUrl::resolveHostsUsing()` resolves it without DNS. Sleep,
  notifications and events are Laravel's fakes; time stands still at 2026-11-20 10:11:12 UTC.
- `goldens.json` — its output. Never edited by hand. The head comment of `emit.php` describes the
  format. The uuids Coolify generates for a run's executions are random: each is written as
  `{{execution:<n>}}`; the team's folder as `{{team}}`.

## The cases

PostgreSQL: the defaults, two named databases, `dump_all` with 50 % of the CPUs for compression, a
Supabase image, one database of two failing, a dump killed (exit 137), an empty dump file, a
database that does not run, a database name with a shell metacharacter, the local retention by
amount and by days, an S3 upload, an S3-only backup (virtual-hosted style, TLS check off), an S3
endpoint with a path (DP-167: curl with a presigned URL; `../s3/aws-clock.php` makes the SDK sign at
the frozen time, and the test compares the URL's signature as a placeholder, because it covers the
run's team folder and execution uuid — `../s3/curl-transfer-goldens.json` holds exact signatures), an
S3 upload that keeps failing (two retries), and the S3 retention. MySQL and MariaDB: the defaults
(MySQL's root password with a quote) and `dump_all`. MongoDB: all databases, databases with
excluded collections, and `mongo:4`. ClickHouse and SQLite: the defaults.

DP-197, a service's database (engine `service`: the case's `service` and `serviceDatabase` are made as a `Service`
on the destination and its `ServiceDatabase`, container `<name>-svc0000000000000000000001`): PostgreSQL with its
user, password and database in the container's environment, with configured databases (a pgvector image), with an S3
upload on the service's network; MySQL as root; MariaDB as the application user after root without a password fails;
MySQL without `MYSQL_DATABASE` (no database to back up); MongoDB with its root login; a database that does not run.

## How the tests use it

`src/database-backup-job.test.ts` makes each case's world in the API fixture's database (the
fixture's database of the engine, given the uuid `db0000000000000000000001`) and runs the Workflow
job over an executor that answers what the case scripts. Everything the golden records is compared:
the processes byte for byte, the executions, replicas, the schedule, the notifications' classes,
the throttles, the retry sleeps and the S3 deletes. Two things are read with a rule: Coolify's
`--resolve '<host>:<port>=<ip>'` option of `mc` is removed from its processes (Freeploy does not pin
the endpoint's address), and of the S3 requests only the DELETEs are compared (Freeploy does not
test the connection before an upload). The fixture has no SQLite database, so SQLite's two dump
batches are compared as commands.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/database-backups/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/database-backups/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/database-backups/goldens.json
```

Port 9766 must be free. A third argument keeps only the cases whose id starts with it. The committed
file was emitted with PHP 8.3.6 (cli); two runs give the same file.
