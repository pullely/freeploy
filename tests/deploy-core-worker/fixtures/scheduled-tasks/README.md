# Scheduled task goldens (DP-191)

What Coolify's own PHP does when it runs a scheduled task, so that the TypeScript port in
`apps/deploy-core-worker/src/applications/scheduled-task-job.ts` can be held to it
(`src/scheduled-task-job.test.ts`).

- `cases.json` — written by hand: `commands` (task commands with and without a shell, the quoting and
  the two errors of the shell-less split), `serving` (sets of containers for
  `selectServingContainer()`), and `defaults` with 25 `runs`, each what differs from the defaults —
  the server's SSH user, the resource (application 1 with its status and build pack, or service 1 with
  the status of its `web` application and `db` database), the task (command, container, shell,
  timeout, its failure streak), a `TaskFailed` throttle already sent, and what each SSH process
  answers (`responses`).
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it is
  a port. It boots the Laravel application as Coolify's test suite does and, for the runs, builds each
  case's team, server, destination, project, the application or the service (the API fixture's uuids
  and variables, `../api/cases.json`, so that container names and redaction match the TypeScript
  test's world), the task and its throttle as real models and rows, then runs
  `(new ScheduledTaskJob($task))->handle()` and, when it throws, `failed()` — what the queue does
  with a job whose `maxExceptions` is 1. `Process::fake()` answers every SSH process and records its
  script; notifications and events are Laravel's fakes; time stands still at 2026-11-20 10:11:12 UTC.
  The commands are `ScheduledTask::containerCommand()` and `ScheduledTaskJob::boundedTaskCommand()`
  (by reflection) of the `docker exec` it makes as root and as a non-root SSH user.
- `goldens.json` — its output: the commands, the serving container of each set, and for each run
  every SSH process, the task's executions, the task's streak afterwards, the notifications (class,
  output, whether it says the task was disabled) and the throttles.

## The cases

An application's serving container (one, a rolling update, a running container named exactly, a
name that matches nothing, a preview's container ignored), a stopped application (skipped), a failing
command whose output holds a locked variable, a successful one that prints the variables, a command
without a shell (and one with an unclosed quote), a Docker Compose application (two containers and no
name, a service name, a name that matches nothing), a service (its database, one part running, two
parts and no name, a failing command with a locked variable, nothing running), a non-root SSH user
for both, and the failure streak: the tenth failure after a day (the task is disabled), a young
streak (throttled, not disabled), the daily reminder, and the success after failures
(`ScheduledJobRecovered`).

Coolify's SSH layer retries a connection that fails (`SshRetryHandler`); Freeploy's executor does not,
so no case scripts an unreachable server.

## How the tests use it

`src/scheduled-task-job.test.ts` makes each case's world in the API fixture's database (server 1's
SSH user, application 1 or service 1's parts, a new task), runs `handleScheduledTask()` over an
executor that answers what the case scripts, and compares every process byte for byte, the
executions, the task's streak, the notifications and the throttles. The database's clock is the
case's transaction's: the case's times are moved by its difference to the frozen clock, and the
answers moved back.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/scheduled-tasks/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/scheduled-tasks/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/scheduled-tasks/goldens.json
```

The committed file was emitted with PHP 8.3.6 (cli); two runs give the same file.
