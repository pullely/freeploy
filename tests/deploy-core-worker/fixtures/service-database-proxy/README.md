# A service database's TCP proxy goldens (DP-250)

What Coolify's own PHP runs for the TCP proxy of a service's public database (a `ServiceDatabase`), so that
`apps/deploy-core-worker/src/services/database-proxy.ts` and the service branch of
`servers/database-proxy-check.ts` can be held to it.

- `emit.php` — boots Coolify's Laravel application as `../swarm/emit.php` does (the `testing` connection, SQLite in
  memory, every migration), builds a team (with a Discord channel, so that notifications are sent), a server (a
  standalone one, or a Swarm manager), a service and one `ServiceDatabase` named `db`, and runs
  `StartDatabaseProxy::run()`, `StopDatabaseProxy::run()` or `GetContainersStatus::run()` over containers (or Swarm
  services) it gives. Every SSH process is answered by `Process::fake()` (a case's `responses` answer the scripts
  that contain their `match`) and recorded. Nothing in it is a port.
- `goldens.json` — its output: per case the case, every remote script in order, what was thrown, the database's
  `is_public` afterwards and the `ContainerRestarted` notifications' names. Never edited by hand.

The cases: the port of each image `databaseType()` maps (PostgreSQL, PostGIS, Supabase, TimescaleDB, MySQL with a
timeout and IPv6, MariaDB with a zero timeout, Redis, and KeyDB, Dragonfly, ClickHouse and MongoDB by their custom
type), two images Coolify does not know (`mongo`, `clickhouse/clickhouse-server` without a custom type: "Unsupported
database type"), a taken port (the database goes private, the team is told), a failing `up -d`, the stop and a
failing stop; then the status check on a standalone server (missing, found, outdated, orphaned, private, found by
its Compose service name, without a Compose service label, a service application) and on a Swarm manager (missing,
found, orphaned).

## Regenerating

With the Coolify checkout at `91b7e3e` that the other emitters use (vendor/ installed, the `.env` of
`../database-start/README.md`):

```sh
php emit.php /path/to/coolify > goldens.json
```

It was emitted with PHP 8.3.6. Two runs give the same file.

## How the tests use it

`src/service-database-proxy.test.ts` runs each start and stop case through `startServiceDatabaseProxy()` /
`stopServiceDatabaseProxy()` with an executor that answers as the case does, and compares the scripts, the error,
`is_public` and the notification's message; each status case through `databaseProxyActions()` (the action Coolify
ran, its refresh), and the start's scripts again.
