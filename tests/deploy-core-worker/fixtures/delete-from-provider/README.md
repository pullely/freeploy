# Deleting a server at its cloud provider: goldens (DP-210)

What Coolify's own `DeleteServer::handle()` asks Hetzner, Vultr, DigitalOcean and Hostinger, so that
`apps/deploy-core-worker/src/servers/delete-from-provider.ts` can be held to it (`src/delete-from-provider.test.ts`).

- `cases.json` — written by hand: the team's cloud provider tokens (test values, not real tokens), the server's
  provider ids and token, the providers' answers (`http`: by method and URL, in order) and DeleteServer's flags.
- `emit.php` — boots Coolify as its test suite does (sqlite in memory), builds each case's team, tokens and a server
  without resources, answers every HTTP request with `Http::fake()` and runs `DeleteServer::handle()` with the
  arguments the API's `delete_server()` passes. Nothing in it is a port.
- `goldens.json` — its output: each request (method, URL, which token it carries, its body), the exception that
  ends the action, the notifications (HetznerDeletionFailed with its message) and whether the server's row is gone.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/delete-from-provider/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/delete-from-provider/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/delete-from-provider/goldens.json
```
