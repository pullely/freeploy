# The proxy once it runs: goldens (DP-209)

What Coolify's own PHP runs over SSH for the proxy's files, so that the TypeScript port in
`apps/deploy-core-worker/src/servers/proxy-files.ts` can be held to it byte for byte (`src/proxy-files.test.ts`).

- `cases.json` — written by hand: `defaults` (a Traefik server that runs, as root, the default redirect enabled)
  and the `runs`, each what differs from the defaults: the server (its proxy, settings, SSH user, custom error page,
  stored Traefik version info), the applications and services in maintenance mode (domains, custom labels, a
  Docker Compose application's domains, a service's parts), what each SSH batch answers (`responses`: the first rule
  whose `match` the script contains), and the arguments of a dynamic configuration action.
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it is a port. It
  boots the Laravel application as Coolify's test suite does (sqlite in memory, the migrations run), builds each
  case's team, server, destination, applications and services as real models, answers every SSH process with
  `Process::fake()` — recording each batch's script and each `instant_scp()` upload's destination and content
  (the random temporary name read as `coolify-upload-X`) — and calls `Server::setupDefaultRedirect()`,
  `setupMaintenancePages()`, `setupDynamicProxyConfiguration()`, `ProxyStatusChangedNotification::handle()`,
  `CheckTraefikVersionForServerJob::handle()` (with `get_traefik_versions()`: upstream.json),
  `CheckTraefikVersionJob::handle()`, or the Livewire components `DynamicConfigurations::loadDynamicConfigurations()`,
  `NewDynamicConfiguration::addDynamicConfiguration()` and `DynamicConfigurationNavbar::delete()` (instantiated
  directly; their dispatched events read from Livewire's store; the gate allows `view`, and `update` as the case
  says). Queued jobs, notifications and the UI events are Laravel's fakes; time stands still at 2026-11-20 10:11:12
  UTC; a Discord channel has `traefik_outdated` on, so the notification is sent.
- `goldens.json` — its output: `pages` (the default error and maintenance pages as Blade renders them) and for each
  run the processes, the component's value and events, each server's proxy and Traefik fields afterwards, the
  notifications (with each server's outdated info) and the queued jobs. Never edited by hand.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/proxy-files/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/proxy-files/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/proxy-files/goldens.json
```
