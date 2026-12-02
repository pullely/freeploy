# Missed-backup goldens (DP-194)

What Coolify's own `CheckMissingDatabaseBackupsJob` sends, so that `apps/deploy-core-worker/src/databases/missing-backups.ts`
can be held to it (`src/missing-backups.test.ts`).

- `emit.php` — boots Coolify as its test suite does (SQLite in memory, every migration), builds two teams and nine
  backup schedules (the head comment lists them), and runs the job three times at a frozen clock. Nothing in it is a port.
- `goldens.json` — its output, never edited by hand: per step, the notifications sent (`toWebhook()`, the Telegram
  message, the Discord description) and the throttle rows.

    php emit.php <coolify root with vendor/ and a .env> > goldens.json
