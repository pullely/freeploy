# Coolify's Update image (DP-238)

What Coolify's own `UpdateResourceImage::run()` and `handleParts()` do for fixed inputs, so that the port
(`apps/deploy-core-worker/src/image-scan/update-image.ts`) can be compared with it by `src/update-image.test.ts`.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json`: 34 resources with scans and candidate entries — Docker image apps (a newer tag, the same tag with and without a digest, not a candidate, a major version, an app Coolify builds, an app that runs another image, a transferred server), standalone PostgreSQL (the name as written, a restart that refuses or throws, the same tag), Compose apps (overrides, two services of one image, variables with a default or a tag, a locked variable, one that refers to another, one used elsewhere or by another service's image, raw deployment, an old parser, a custom start command, the same tag) and services (an application's or a database's image, a variable, a restart that throws, a compose file that names another image, the same tag, a merged update of two parts, one without parts) |
| `cases.json` | its output, the inputs only |
| `emit.php` | boots Coolify as its test suite does (SQLite in memory, every migration), makes each case's rows, stands in for RestartDatabase and RestartService (subclasses bound in the container, as Coolify's tests mock them), runs the update as a team admin and reads back what changed. Nothing in it is a port |
| `goldens.json` | its output: the refusal, the restarts, the tag, the Compose overrides and deployments of an app, a database's image, a service's compose file and part images, the variables and the start pins. Never edited by hand |

Emitted with PHP 8.3.6 in a scratch copy of coollabsio/coolify@91b7e3e with `vendor/` and a `.env`:

```sh
node cases.mjs > cases.json
php emit.php <scratch copy> cases.json > goldens.json
```

Found while emitting: a new app's hooks set its compose parser version (the case's is written afterwards), and a
variable that refers to another (`{{ … }}`) never reaches setVariables()'s refusal — the image it resolves to matches
no scan, so the update is refused with "No service of the compose file runs this image …".
