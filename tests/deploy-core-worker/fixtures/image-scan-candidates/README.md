# Coolify's version check and scan notifications (DP-215)

What Coolify's own `RefreshCandidates`, `TagSelector`, `CandidateEvaluator`,
`DockerRegistryLogins::singleRegistryConfig()` and `ScanNotifications::afterScan()` answer for fixed inputs, so that the
port (`apps/deploy-core-worker/src/image-scan/{refresh-candidates,tag-selector,scan-notifications}.ts`,
`registries/logins.ts`) can be compared with them by `src/image-scan-candidates.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: tag lists, pairs of Grype reports, Docker configs, and the worlds of the runs — the application (build pack, image), its scan (image reference, image ID, repo digest, Grype rows, base image), the notification state, the server's daily count, a held lock, SBOMs already on the server, and what each SSH process answers (`responses`: every string of `match` in the script; `sequence` for the nth match) |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), builds each world as real rows and runs Coolify's classes; `Process::fake()` answers and records every SSH process, notifications and queued jobs are Laravel's fakes, time stands still at 2026-11-20 10:11:12 UTC and `Str::random()` gives `r…`. Nothing in it is a port |
| `goldens.json` | its output. Never edited by hand |

`runs` call `RefreshCandidates::run($scan)` (which ends with `ScanNotifications::afterScan(candidateCheck: true)`);
`after` call `ScanNotifications::afterScan()` alone, as ScanImage does after a scan. The credential in `private-login`
is made up.

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```

Found while emitting: Coolify's `RefreshCandidates::handle()` hands `$ranOnServer` by reference to an arrow function,
which captures it by value, so its cleanup batch never runs; the port does the same.
