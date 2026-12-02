# Docker Compose application parser goldens (DP-135)

What Coolify's own PHP does with the Compose file of a Docker Compose application (`build_pack` `dockercompose`),
so that the TypeScript port in `apps/deploy-core-worker/src/applications/compose-parser.ts` can be held to it
(`src/application-compose-parser.test.ts`). Nothing in `emit.php` is a port: it calls Coolify's code and prints what
it returns.

| File | What it is |
|---|---|
| `cases.mjs` | writes `cases.json` (`node cases.mjs cases.json`): the Compose files, and per case the columns of the application and its settings, the server, the variables and storages it had, and the domains the user set |
| `cases.json` | the cases; `defaults` holds what a case does not say |
| `emit.php` | runs every case through Coolify's real code |
| `goldens.json` | its output. Never edited by hand |

## What a case does (`emit.php`)

Database: Coolify's `testing` connection — SQLite in memory — with all of Coolify's migrations (`artisan migrate`), as
its own test suite runs. Each case runs in a transaction that is rolled back, so every application has id 1. Fixed: one
team, one server (`203.0.113.10`) and its default destination (network `coolify`), the project "Fixture Project" and
its `production` environment, the application's uuid, and the clock (2026-01-01T00:00:00Z, which a container name
carries). Jobs and the two broadcast events are faked.

The server is one of four variants: `default` (as Coolify creates a server: no proxy chosen, so both proxies' labels),
`traefik-exact` and `caddy-exact` (that proxy, "generate exact labels" on) and `wildcard` (the wildcard domain
`https://apps.example.com`).

Per case, emitted as the rows are in the database (the application's `fqdn`, Compose columns, `domain_port_overrides`,
`noindex_domains` and `docker_compose_image_overrides`; its environment variables, production and preview, values
decrypted; `local_persistent_volumes`; `local_file_volumes`, content decrypted; the volume warnings):

- `before`: the rows the case starts from.
- `load`: `Application::loadComposeFile()` from the point where it has read the file from the repository: an empty
  file is refused, `validateDockerComposeForInjection()`, `docker_compose_raw` saved, `$application->parse()`
  (`applicationParser()`), and `reconcileDockerComposeDomains()` when the application has domains. An exception is
  emitted as `<class>: <message>` with the rows it left.
- `deploy`: what a deployment does next (`deploy_docker_compose_buildpack`): `loadComposeFile()` once more, then
  `parse(commit: …)`. `"same"` when the rows are those of `load`.

### What is random

`Str::password()` and `random_bytes()` cannot be seeded, so the generated values of `SERVICE_PASSWORD_*`,
`SERVICE_USER_*`, `SERVICE_BASE64_*` and `SERVICE_HEX_*` change on every run. The test replays them, as
`../services/README.md` describes: the port's generated value is the golden's, after both have been checked for the
command's shape. Everything derived from them is compared without a mask.

### What the test compares

Every column above of every row, in order, and `docker_compose` and `docker_compose_raw` as text. Two differences
are on purpose: a refusal that names Coolify in prose reads "Freeploy", and a YAML syntax error is compared up to
"Invalid YAML format:" (Symfony's parser and the port's explain it in their own words).

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e`, in a copy you can write to:

```sh
composer install --no-dev --no-scripts --ignore-platform-reqs --no-interaction
printf 'APP_ENV=testing\nAPP_KEY=base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\nAPP_DEBUG=true\nDB_CONNECTION=sqlite\nDB_DATABASE=:memory:\nCACHE_STORE=array\nCACHE_DRIVER=array\nSESSION_DRIVER=array\nQUEUE_CONNECTION=sync\n' > .env
node /path/to/freeploy/tests/deploy-core-worker/fixtures/compose-applications/cases.mjs \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/compose-applications/cases.json
php /path/to/freeploy/tests/deploy-core-worker/fixtures/compose-applications/emit.php "$PWD" \
  /path/to/freeploy/tests/deploy-core-worker/fixtures/compose-applications/cases.json \
  > /path/to/freeploy/tests/deploy-core-worker/fixtures/compose-applications/goldens.json
```

A third argument keeps only the cases whose id starts with it. It takes a few seconds. The committed file was emitted
with PHP 8.3.6 (cli), Laravel 12.72.0, symfony/yaml v8.1.11 and Coolify 4.7.6.

## Not covered

- DP-149 covers the pull request (preview) parse: a case with `preview` also emits, after `deploy`, the preview row and
  its preview variables (`preview.before`), `generate_preview_fqdn_compose()` with the case's flags (`preview.domains`),
  the deployment's `parse(pull_request_id, preview_id, commit)` — with the pull request's own file when the case gives
  `compose` — with the Compose file it returns as `Yaml::dump(…, 10, 2)`, the rows and
  `previewSharedNetworkHostnameWarnings()` (`preview.parse`), and the volumes the preview cleanup removes
  (`preview.cleanup`). Not covered there: a Compose preview's file storages with content, log drains.
- Servers with a log drain, with traffic analytics, or with a Caddy that supports `log_append`; a server in Coolify's
  development setup (`devHostDockerPath`).
- Shared variable references (`{{team.X}}`) with a shared variable that exists, variables saved with
  `preserve_compose_null`, legacy escaping, `traefik_certificate_resolver` on the application, noindex domains.
- Parser versions below 3 (`parseDockerComposeFile`): a new application gets version 5.
