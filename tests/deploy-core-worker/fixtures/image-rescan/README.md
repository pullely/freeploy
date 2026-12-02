# Coolify's daily image rescan (DP-216)

What Coolify's own `ImageRescanJob` and `ServerManagerJob::imageRescanCron()` answer for fixed inputs, so that the port
(`apps/deploy-core-worker/src/image-scan/rescan-job.ts`) can be compared with them by `src/image-rescan.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: server ids for the cron slot, sequences of failed and successful days, and the worlds — two servers, applications (on the server, on the other one with an additional destination, with previews, finished and failed deployments, `docker_images_to_keep`), a service with an application and a database, a database, scan rows (owner, image, ref, deployment, age, server) and the `docker inspect` lines of the running containers (or the batch's whole answer; `pad` repeats the last line past the output cap) |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), builds each world as real rows and calls `ImageRescanJob`'s private `runningContainers()` (over `Process::fake()`), `targets()` and `applyRetention()`; time stands still at 2026-11-20 10:11:12 UTC. Nothing in it is a port |
| `goldens.json` | its output. Never edited by hand |

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```
