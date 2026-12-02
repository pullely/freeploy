# Database operation reservation goldens (DP-196)

What Coolify's own `DatabaseOperationReservation` does, so that `apps/deploy-core-worker/src/databases/operation-reservation.ts`
(over `deploy.database_operation_cache`) can be held to it (`src/database-operation-reservation.test.ts`).

- `emit.php` — boots Coolify as its test suite does, with the array cache, and prints the messages and lengths Freeploy
  takes over and a trace of the reservation's rules (each call and its answer; tokens written as `token`). Nothing in
  it is a port.
- `goldens.json` — its output, never edited by hand.

    php emit.php <coolify root with vendor/ and a .env> > goldens.json
