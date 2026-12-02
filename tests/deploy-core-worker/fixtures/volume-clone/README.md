# Volume clone goldens (DP-173)

What Coolify's own `App\Jobs\VolumeCloneJob` builds for a clone's target volume, so that the TypeScript port in
`apps/deploy-core-worker/src/deployments/volume-clone-job.ts` can be held to it (`src/volume-clone-job.test.ts`).

- `cases.json` — the cases, written by hand: the target volume, the source volume's driver and options, and the
  owner of the persistent volume (an application, a service application, or none) with its project uuid.
- `emit.php` — runs `createTargetVolumeCommand()` and `isBindVolume()` (protected: called by reflection on a job made
  without its constructor, with the target volume and a persistent volume whose resource relation is set) for every
  case. Nothing in it is a port. The application is booted as Coolify's test suite boots it.
- `goldens.json` — its output.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-clone/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-clone/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/volume-clone/goldens.json
```

The committed file was emitted with PHP 8.3.6 (cli).
