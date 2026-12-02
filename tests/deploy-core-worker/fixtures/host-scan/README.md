# Coolify's host package scan (DP-217)

What Coolify's own `ScanHostPackages::run()` does for fixed inputs, so that the port
(`apps/deploy-core-worker/src/image-scan/host-scan.ts`) can be compared with it by `src/host-scan.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: each case's server (scanning on or off, a held scan lock, a stored host scan) and what each SSH process answers (`responses`: every string of `match` in the script) — the database status, the size of the package databases, the free disk, the copy and Syft run, Grype's rows (exploited, likely, fixable and unfixed findings, kernels of the running and of another installed kernel, a CPE-only OS match, a medium and a low) and `uname -r` |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), builds each server as real rows and runs `ScanHostPackages::run()`; `Process::fake()` answers and records every SSH process, time stands still at 2026-11-20 10:11:12 UTC and `Str::random()` gives `r…` for the run. Nothing in it is a port |
| `goldens.json` | its output: the answer, every process and the server_host_scans row afterwards. Never edited by hand |

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```

Found while emitting: a copy step that prints `copy 1` without the `sbom` marker is `unknown` (runStep() asks for
the `sbom` step first), not `no_package_database`; the port does the same.
