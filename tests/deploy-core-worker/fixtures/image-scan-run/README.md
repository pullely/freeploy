# Coolify's image scanning commands and parsers (DP-180)

What Coolify's own `ScannerCommands`, `GrypeReportParser`, `SyftPackageParser`, `ScannerText::title()` and
`ScanImage`'s time limits and `readPayload()` answer for fixed inputs, so that the port
(`apps/deploy-core-worker/src/image-scan/scanner-commands.ts`, `scan-parsers.ts`) can be compared with them byte for byte
by `src/image-scan-scanner.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: the servers (SSH user, `server_metadata`, `image_scan_*` settings), each command list asked for (method, run ID, arguments, invalid ones included), batch outputs for `parseOutput()`, step results for `readPayload()`, Grype and Syft NDJSON rows and title inputs |
| `cases.json` | its output, the inputs only |
| `emit.php` | calls Coolify's classes on `cases.json` and prints `goldens.json`. Nothing in it is a port |
| `goldens.json` | its output. Never edited by hand |

No database and no server: each server is an unsaved `Server` with an unsaved `ServerSetting` as its `settings`
relation. Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```
