# Docker Swarm goldens (DP-183)

What Coolify's own PHP does on a Docker Swarm manager outside a deployment, so that the TypeScript in
`apps/deploy-core-worker` can be held to it (`src/swarm-status.test.ts`). The deployment itself on a Swarm server is
golden-tested with the `swarm.*` runs of `../deployments` (DP-182).

- `emit.php` — boots Coolify's Laravel application as `../deployments/emit.php` does (the `testing` connection, SQLite in
  memory, every migration) and runs each of its cases on a Swarm manager whose destination is a SwarmDocker on
  `coolify-overlay`: `GetContainersStatus::run($server, $services, $replicas)` with the services `docker service inspect`
  answers (Spec.Name, Spec.Labels) and the lines of `docker service ls` (Name, Replicas), recording the application's and
  the preview's status after; `CleanupPreviewDeployment::run()` of a closed pull request and `StopApplication::run()`
  over `Process::fake()`, recording each SSH process's remote script. Nothing in it is a port.
- DP-208: the `proxy.*` cases add a PostgreSQL (`pgs…1`, public or not, public port 5433) and run
  `GetContainersStatus::run()` on a Swarm manager (its services, the TCP proxy as the service `coolify-proxy_<uuid>`) and,
  with `"swarm": false`, on a standalone server (its containers with `Name`, `Config.Labels` and `State`, the proxy as
  the container `<uuid>-proxy` and its `coolify.databaseProxyConfigVersion`), recording the scripts StartDatabaseProxy or
  StopDatabaseProxy ran and the database's `is_public` after (`src/database-proxy-check.test.ts`).
- `goldens.json` — its output, never edited by hand: per case, the case itself, the statuses, the scripts and what was
  thrown.

## Regenerating

With a checkout of coollabsio/coolify at `91b7e3e` that has its `vendor/` and a `.env` (see `../deployments/README.md`):

```sh
php tests/deploy-core-worker/fixtures/swarm/emit.php /path/to/coolify > tests/deploy-core-worker/fixtures/swarm/goldens.json
```

Emitted with PHP 8.3.6 (cli). Two runs give the same file.

## What the port reads differently, on purpose

Coolify reads every service with `docker service inspect $(docker service ls -q) --format '{{json .}}'` and the
replicas with `docker service ls --format '{{json .}}'`; Freeploy's one SSH batch asks Docker for the fields it reads
(the service's name and labels; the name and replicas), as its container read already does
(`swarmServicesScript()` in `deployments/containers-status.ts`). The test hands the port what that script prints for
the services of each case.
