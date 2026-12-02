# Missed volume backup goldens (DP-220)

`emit.php` runs Coolify's own `CheckMissingVolumeBackupsJob` (coollabsio/coolify@91b7e3e) over a fixed world — seven
schedules of two teams' applications, described in its head comment — three times at a frozen clock (at NOW, an hour
later, and three days later after a new execution of `never-ran`), and prints each step's notifications (their webhook
payload and Discord description) and the BackupMissing throttle rows. `goldens.json` is its output, never edited by
hand. `src/volume-backup-actions.test.ts` builds the same world in the API fixture's database and holds
`checkMissingVolumeBackups()` (`apps/deploy-core-worker/src/volume-backups/schedule.ts`) to every step; the links are
compared from their resource on (the emitter's environment uuid is random).

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/missing-volume-backups/emit.php "$PWD" \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/missing-volume-backups/goldens.json
```

Run it from a checkout of coollabsio/coolify at `91b7e3e` with `vendor/` and the `.env` of `../database-start/README.md`.
