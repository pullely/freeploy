# Proxy goldens (DP-129)

What Coolify's own PHP returns for its proxy code, so that the TypeScript ports in
`apps/deploy-core-worker/src/servers/proxy.ts` and `src/servers/proxy-ports.ts` can be held to it byte for byte
(`src/server-proxy.test.ts`).

- `cases.json` — the cases: a function of Coolify's, a stub server (proxy attributes, destinations' networks, swarm,
  traffic analytics, SSH user, Docker version, services and Docker Compose applications) and arguments.
- `emit.php` — runs every case through Coolify's real code: `generateDefaultProxyConfiguration`,
  `extractCustomProxyCommands` (bootstrap/helpers/proxy.php), `StartProxy::startCommands`,
  `CheckProxy::buildPortCheckScript` and `ProxyPortParser::hostAddressesByPort` / `publishesOnlyUncheckedPorts`.
  Nothing in it is a port. The Laravel application is not booted: the helper files and classes are loaded as they
  are, with a stub `Server` and stubs for the facades and actions they name; `isDev()` is false.
- `goldens.json` — its output. Never edited by hand.

## Regenerating

With a checkout of coollabsio/coolify at commit `91b7e3e`, and `symfony/yaml` (Coolify's locked version) and
`illuminate/collections` installed with Composer in a scratch directory:

```sh
composer require symfony/yaml:v8.1.11 illuminate/collections -W --ignore-platform-reqs --no-interaction
php tests/deploy-core-worker/fixtures/proxy/emit.php /path/to/coolify /path/to/scratch/vendor/autoload.php \
  tests/deploy-core-worker/fixtures/proxy/cases.json > tests/deploy-core-worker/fixtures/proxy/goldens.json
```
