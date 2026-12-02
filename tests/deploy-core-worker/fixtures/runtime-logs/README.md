# Runtime logs goldens (DP-172)

What Coolify's own PHP answers for the runtime Logs page's pure parts, so that the TypeScript port in
`apps/deploy-core-worker/src/runtime-logs/` can be held to it (`src/runtime-logs.test.ts`).

- `cases.json` — the cases, written by hand: `select` (servers with the containers `docker ps` lists, the deployment
  and service asked for, whether deployments are grouped), `merge` (the output of a service's containers by label) and
  `sort` (one container's timestamped output, stdout and stderr interleaved).
- `emit.php` — runs every case through Coolify's real code and prints the results: `RuntimeLogTargets::select()`,
  `GetLogs::joinMergedLines()` for the four combinations of stripping and exporting, `GetLogs::stripDockerTimestamp()`
  (both private, called by reflection), and the sort of `GetLogs::runLogCommand()` — the one expression copied from
  it, as the method itself runs the SSH process. The application is booted as Coolify's test suite boots it.
- `goldens.json` — its output.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/runtime-logs/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/runtime-logs/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/runtime-logs/goldens.json
```

The committed file was emitted with PHP 8.3.6 (cli); two runs give the same file.
