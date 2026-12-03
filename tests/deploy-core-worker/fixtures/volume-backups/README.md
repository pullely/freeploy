# Volume backup goldens (DP-220)

What Coolify's own PHP does when it backs up a persistent volume or a directory mount, and when it recovers an
interrupted backup, so that the TypeScript port in `apps/deploy-core-worker/src/volume-backups/job.ts` can be held to
it (`src/volume-backup-job.test.ts`).

- `cases.json` — the cases, written by hand: `defaults` and the `runs`, each what differs from the defaults — the
  owner (the application `a1parityimageapp00000001`, or the web part `g1paritywebapplication01` of the service
  `f1parityservice000000001`), the target (a volume with its name and host path, or a directory with its path), the
  schedule's columns, its S3 storages, earlier executions (with an S3 copy when `replica`), throttle rows, and what each
  SSH process answers (`responses`: the first rule whose `match` is in the script answers). A case with `recovery`
  runs `VolumeBackupRecoveryJob::recoverWithBounds()` of its first execution instead of the backup.
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it is a port. It boots
  the Laravel application as Coolify's test suite does (the `testing` connection: SQLite in memory, every migration),
  builds each case's world as real models and rows (the volume and directory as rows, since `LocalFileVolume::created()`
  would write on the server), and runs `(new VolumeBackupJob($backup))->handle()` (and `failed()` when it throws).
  `Process::fake()` answers every SSH process and records its script — for `setMinioClientAlias()` and the curl config,
  which run one command with its own stdin, the command and the stdin. The S3 storages point at
  `../database-backups/fake-s3.php` on 127.0.0.1:9766. Sleep, notifications, events and the queue are Laravel's
  fakes; time stands still at 2026-11-20 10:11:12 UTC; `../s3/aws-clock.php` makes the SDK sign at that time.
- `goldens.json` — its output. Never edited by hand. The head comment of `emit.php` describes the format. The uuids
  Coolify generates for a run's executions are random: each is written as `{{execution:<n>}}`; the team's folder as
  `{{team}}`.

## The cases

A volume (the defaults), a volume with a host path, a relative and an absolute directory (75 % of the CPUs for
compression), the containers that use the volume stopped and started again (and none found), a source that does not
exist, a failing archive, a failing archive with stopped containers (the recovery inside the run), an empty archive,
an S3 upload, two destinations with the local archive deleted after them, a failing upload (two retries, the partial
upload deleted), the S3-only stream with `mc pipe` and its failure, an S3 endpoint with a path (curl), the local and
the S3 retention, a run after a failure (ScheduledJobRecovered), a service's volume and directory; the recovery of
stopped containers, with the server unreachable (exit 255), with a failing start, and of a partial S3 upload.

## How the tests use it

`src/volume-backup-job.test.ts` makes each case's world in the API fixture's database and runs the Workflow job (or
the recovery) over an executor that answers what the case scripts. Compared: the processes byte for byte, every
execution and replica, the notifications' classes, the throttles, the retry sleeps, the queued recoveries and the S3
deletes. Read with a rule: Coolify's `--resolve '<host>:<port>=<ip>'` option of `mc` (also inside the stream's script)
and curl's `resolve` line are removed (Freeploy does not pin the endpoint's address); every S3 request is compared
(the connection test's listing before each upload and stream since DP-234, with the fake storage's localhost read as a
public host, and the deletes); SshRetryHandler's second and third attempt of a
command that ended with exit 255 are not repeated (the executor has its own connection handling); the presigned URL's
signature is a placeholder.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-backups/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-backups/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-backups/goldens.json
```

Port 9766 must be free. A third argument keeps only the cases whose id starts with it. The committed file was emitted
with PHP 8.3.6 (cli).
