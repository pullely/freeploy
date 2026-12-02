# Server actions as a non-root SSH user (DP-162)

What Coolify's own PHP sends to a server it reaches as the SSH user `deploy`, so that Freeploy's
`instantRemoteProcess()` / `sudoCommands()` (`apps/deploy-core-worker/src/executor.ts`) and the actions over them can
be held to it (`src/sudo-actions.test.ts`): every command of an `instant_remote_process()` or `remote_process()`
batch through `parseCommandsByLineForSudo()`, but where Coolify passes `no_sudo`.

- `emit.php` — runs Coolify's real actions and prints what each sent. Nothing in it is a port. It boots the Laravel
  application as Coolify's own test suite does (the `testing` connection: SQLite in memory and every migration),
  makes a team, a server (user `deploy`, its CA certificate already there), its destination and a Docker image
  application as real models for each action, in a transaction that is rolled back, and runs:
  `Server::validateConnection()`, `validateOS()`, `validatePrerequisites()`, `validateDockerEngine()`,
  `validateDockerCompose()`, `validateDockerEngineVersion()`, `InstallPrerequisites::run()`, `InstallDocker::run()`
  (their `remote_process()` runs: the `CoolifyTask` job is not faked), `StopProxy::run()`,
  `StartProxy::run($server, async: false, force: true)` and `StopApplication::run($application, false, false)`.
  `Process::fake()` answers every SSH process with what `ANSWERS` scripts and records its script.
- `goldens.json` — its output: each action's processes (script, output), its result and what it threw.

The database starts, restarts, stops and TCP proxies of a non-root server are emitted by `../database-start`
(`*.non-root *` runs of PostgreSQL and Redis), and its Docker cleanup by `../docker-cleanup` (`nonroot.*`).

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and a `.env` (see `../deployments/README.md`):

```sh
php tests/deploy-core-worker/fixtures/sudo-actions/emit.php /path/to/coolify > tests/deploy-core-worker/fixtures/sudo-actions/goldens.json
```

Two runs give the same file.
