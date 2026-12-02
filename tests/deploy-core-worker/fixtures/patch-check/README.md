# Coolify's package updates (DP-237)

What Coolify's own `CheckUpdates`, `UpdatePackage`, `RemoveUnusedPackages`, `RebootServer` and `ServerPatchCheckJob`
do for fixed inputs, so that the port (`apps/deploy-core-worker/src/servers/package-updates.ts`) can be compared with
it by `src/patch-check.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: the checks (each distribution's os-release and what each SSH process answers: apt with security, risky, held and phased updates; dnf with epochs, a repeated package and advisories; zypper's XML with entities and CDATA; pacman on Manjaro; apk with a pinned package; an unsupported system; failed commands; an unreachable server; a non-root user), the updates and removals (each package manager, invalid names, a full-upgrade-only system), the reboots and the patch check jobs (scheduled and manual, a new and a repeated error, a server that is not functional or transferred away) |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), builds each server as real rows (a Discord channel with the server patch toggle on) and runs the actions; `Process::fake()` answers and records every SSH process, time stands still at 2026-11-20 10:11:12 UTC. Nothing in it is a port |
| `goldens.json` | its output: CheckUpdates' command constants and RebootServer::COMMAND, UpdatePackage's and RemoveUnusedPackages' commands per package manager, each check's answer and processes, each update's or removal's error or activity command, each reboot's exception and the check it queues, and each job's stored result, error and notifications. Never edited by hand |

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```

Found while emitting: zypper output that is not XML fails with libxml's warning as the error ("Error parsing zypper
output: simplexml_load_string(): Entity: line 1: parser error : Start tag expected, '<' not found"), not with "Failed
to parse XML output", which only empty output gets; a manual check of a server that is not functional stores `[]` as
its result (Arr::only() of an error without an osId); ServerPatchCheck goes out only when a channel has the
`server_patch` toggle on.
