# Docker cleanup goldens (DP-146)

What Coolify's own PHP does when it cleans a server's Docker data, so that the TypeScript port in
`apps/deploy-core-worker/src/servers/docker-cleanup.ts` can be held to it (`src/docker-cleanup.test.ts`).

- `cases.json` — the cases, written by hand: `defaults` and 15 `runs` (DP-162's two `nonroot.*` on a server
  reached as the SSH user `deploy`, its `server`), each what differs from the
  defaults — the server's settings (`force_docker_cleanup`, `docker_cleanup_threshold`, the two prune
  switches, `disable_application_image_retention`, reachability), its applications (uuid, registry
  image name, `docker_images_to_keep`), a deployment queued or running on it, what runs (`job`: a
  `DockerCleanupJob`, manual or not, with its prune switches; `after-stop`: what
  `CleanupDocker::dispatchAfterStop()` queues), and what each SSH process answers (`responses`).
- `emit.php` — runs every case through Coolify's real code and prints the results. Nothing in it is
  a port. It boots the Laravel application as Coolify's test suite does, builds each case's team,
  server, destination, project, applications and deployment as real models and rows, and runs
  `(new DockerCleanupJob($server, $manual, $volumes, $networks))->handle()` or
  `CleanupDocker::run($server, false, false, true)`. `Process::fake()` answers every SSH process and
  records its script; notifications and events are Laravel's fakes; time stands still at
  2026-11-20 10:11:12 UTC.
- `goldens.json` — its output: every SSH process, the log `CleanupDocker::run()` answered, the
  server's executions (status, message, cleanup log), the notifications and their throttles.

## The cases

A manual cleanup with both prune switches and two applications whose images exercise the retention
(images a container uses, the newest kept per repository, a Docker Compose service's repository,
`pr-*` and `-build` images, a registry image name, an untagged image, a nested repository); a forced
cleanup; the scheduled cleanup below and above the threshold, with nothing saved, and without a disk
usage; a deployment that keeps the build cache, and a manual cleanup that prunes it anyway; a server
that is not functional; a failing prune; the retention switched off; and a stop's cleanup below and
above the threshold.

## How the tests use it

`src/docker-cleanup.test.ts` makes each case's world on the API fixture's server 1 (its settings and
name, the fixture's applications given the case's uuids, image names and images to keep, the
deployment), runs `dockerCleanupOnce()` over an executor that answers what the case scripts, and
compares every process byte for byte, the executions, the notification classes and the throttles.
Nothing is read with a rule.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e` with `vendor/` and the `.env` of
`../database-start/README.md`:

```sh
php /path/to/freeploy/tests/deploy-core-worker/fixtures/docker-cleanup/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/docker-cleanup/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/docker-cleanup/goldens.json
```

The committed file was emitted with PHP 8.3.6 (cli); two runs give the same file.
