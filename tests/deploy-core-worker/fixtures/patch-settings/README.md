# The scheduled patch check and the Patching page's settings (DP-251)

What Coolify's own PHP answers for `ServerManagerJob::patchCheckCron()`, `shouldRunCronNow()`,
`Patches::isValidPatchCheckFrequency()`, `ConfigureAutomaticSecurityUpdates::TIME_PATTERN`, `::commands()`,
`::supportFor()` and `::handle()`'s refusals, so that `apps/deploy-core-worker/src/servers/patch-settings.ts` can be
held to it.

- `emit.php` — boots Coolify's Laravel application (as `../swarm/emit.php` does, no database rows needed: the
  servers are unsaved models with their settings relation set), with time standing still at 2026-11-20 10:11:12 UTC,
  and prints every answer. Nothing in it is a port.
- `goldens.json` — its output. Never edited by hand.

## Regenerating

```sh
php emit.php /path/to/coolify-at-91b7e3e-with-vendor > goldens.json
```

Emitted with PHP 8.3.6. Two runs give the same file.

## How the tests use it

`src/patch-settings.test.ts` checks `patchCheckCron()` for each server and frequency, `dueCronOccurrence()` with no
catch-up window against each `shouldRunCronNow()` (first run, no earlier dispatch), `isValidPatchCheckFrequency()`,
`isValidAutoSecurityUpdatesTime()`, `autoSecurityUpdatesCommands()` byte for byte, `autoSecurityUpdatesSupported()`
and `configureAutomaticSecurityUpdates()`'s errors.
