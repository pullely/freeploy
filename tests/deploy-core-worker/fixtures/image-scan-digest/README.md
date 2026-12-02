# Coolify's daily image security digest (DP-218)

What Coolify's own `ImageScanDigestJob` and `ServerManagerJob::imageScanDigestCron()` answer for fixed inputs, so that
the port (`apps/deploy-core-worker/src/image-scan/digest-job.ts`, with `digestPlan()`/`applyDigestWrite()` in
`scan-notifications.ts`) can be compared with them by `src/image-scan-digest.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: team ids for the cron slot, and each run's world — the Docker image application's scan (Grype rows, candidates, age), its notification state (baseline, the IDs and candidates named, `check_reported`, `held_digests`), the team's ignores (resource or team-wide, their end, named before) and the server's rescan failure count |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), builds each world as real rows (the scan's status stored with `SecurityStatus::store()`) and cache entries, and runs `ImageScanDigestJob::handle()`; notifications are Laravel's fake, time stands still at 2026-11-20 10:11:12 UTC. Nothing in it is a port |
| `goldens.json` | its output: the VulnerabilityDigest's `digest`, the state row afterwards, the ignores' marks, the failure state. Never edited by hand |

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```
