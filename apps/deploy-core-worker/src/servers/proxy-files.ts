// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (setupDefaultRedirect, defaultRedirectConfiguration,
// usesProxyErrorPage, proxyErrorPagesPath, proxyErrorPageHtml, maintenanceResources, setupProxyErrorPageContainer,
// uploadProxyFile, setupMaintenancePages, maintenanceTraefikConfiguration, caddyBaseCaddyfile,
// setupDynamicProxyConfiguration, reloadCaddy, traefikCertificateResolver), app/Traits/HasMaintenancePage.php,
// app/Models/{Application,Service}.php (maintenanceDomains, maintenanceProxyLabels),
// app/Listeners/ProxyStatusChangedNotification.php, app/Jobs/{CheckTraefikVersionJob,
// CheckTraefikVersionForServerJob}.php, bootstrap/helpers/proxy.php (getTraefikVersionFromDockerCompose,
// getExactTraefikVersionFromContainer), bootstrap/helpers/versions.php (get_traefik_versions, upstream.json's traefik),
// app/Livewire/Server/Proxy/{DynamicConfigurations,NewDynamicConfiguration,DynamicConfigurationNavbar}.php and
// app/Rules/ValidProxyConfigFilename.php (Apache-2.0), modified.
//
// DP-209: what the proxy gets once it runs, over apps/ssh-executor (each instant_remote_process() one /exec batch, each
// instant_scp() one /upload): the default redirect (the catch-all, the error page container and its 503.html), the
// maintenance pages of the applications and services in maintenance mode, the dynamic configuration Coolify keeps for
// its own dashboard, the Traefik version check, and the proxy page's dynamic configuration files.
//
// Where it differs from Coolify:
// - setupDynamicProxyConfiguration(): Coolify writes its dashboard's routes on the server it runs on (localhost).
//   Freeploy runs on no server of a user, so it always removes the file (and reloads Caddy), as Coolify does for every
//   other server.
// - instant_scp() is the executor's /upload of the same bytes to the same temporary path, then the same mv and chmod.
// - The error and maintenance pages' footer reads "Served by Freeploy" (servers/proxy-pages.ts).
// - get_traefik_versions() is upstream.json's at 91b7e3e (Freeploy keeps no versions.json from Coolify's CDN).
// - DP-304: loadDynamicConfigurations() lists only the files the server's proxy reads: Traefik's file provider reads
//   *.yaml, *.yml and *.toml, Caddy the Caddyfile and the *.caddy files it imports. Coolify lists the whole folder, so
//   a Traefik server showed the Caddyfile StartProxy writes for every proxy type (and a Caddy server the Traefik files
//   left from an earlier proxy).
import { PhpArray, type PhpKey, type PhpValue } from "../compose/php.js";
import { dumpYaml } from "../compose/yaml.js";
import { base64Encode, escapeshellarg, intval, isNumericString, phpTrim } from "../deployments/php.js";
import { uploadFile } from "../executor.js";
import { dockerProxyNetworkEnsureCommand } from "../helpers/proxy.js";
import { remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { phpVersionCompare } from "../databases/urls.js";
import { validateFilenameSafe } from "../databases/validation.js";
import { decodeBase64EncodedLabels } from "../labels/custom-labels.js";
import { caddySiteAddress, labelUrl } from "../labels/labels.js";
import { SymfonyYamlParseException, symfonyYamlParse } from "../yaml/symfony/index.js";
import { connectionOf, loadServerSsh, SERVER_CONNECTION_MESSAGES } from "./connection.js";
import { DEFAULT_MAINTENANCE_PAGE, DEFAULT_PROXY_ERROR_PAGE } from "./proxy-pages.js";
import { getContainerStatus, PROXY_CONTAINER, PROXY_ERROR_PAGE_CONTAINER, proxyPath, proxyRemote, proxyType, type ProxyDeps, type ProxyServer } from "./proxy.js";

/** Server::PROXY_ERROR_PAGE_IMAGE */
export const PROXY_ERROR_PAGE_IMAGE = "busybox:musl";
/** Server::proxyErrorPagesPath(): base_configuration_dir().'/proxy/error-pages' */
export const PROXY_ERROR_PAGES_PATH = "/data/coolify/proxy/error-pages";
/** ServerSetting::TRAEFIK_CERTIFICATE_RESOLVER_NONE */
const RESOLVER_NONE = "none";
const RESTART_MODE = "unless-stopped";

/** upstream.json's traefik at 91b7e3e: get_traefik_versions() of an instance without versions.json. */
export const TRAEFIK_VERSIONS: Readonly<Record<string, string>> = {
  "v3.7": "3.7.16",
  "v3.6": "3.6.25",
  "v3.5": "3.5.6",
  "v3.4": "3.4.5",
  "v3.3": "3.3.7",
  "v3.2": "3.2.5",
  "v3.1": "3.1.7",
  "v3.0": "3.0.4",
  "v2.11": "2.11.60",
};

/** The texts the dynamic configuration actions show: Coolify's. */
export const DYNAMIC_CONFIGURATION_MESSAGES = {
  loaded: "Dynamic configurations loaded.",
  skipped: (files: string[]) => `Some dynamic configurations were not loaded because they exceed the safe display limits: ${files.join(", ")}`,
  saved: "Dynamic configuration saved.",
  exists: "File already exists",
  reserved: "File name is reserved.",
  deleted: "File deleted.",
  caddyfile: "Cannot delete Caddyfile.",
  caddyRejected: (error: string, hint: boolean) =>
    "Caddy rejected the configuration, so it was not saved. " +
    error +
    (hint ? " Caddy reads global options only from the first block of the Caddyfile. Add them as labels of the proxy container on the Configuration page, for example caddy.email=you@example.com." : ""),
} as const;

/** An application or a service in maintenance mode, as HasMaintenancePage reads it. */
export interface MaintenanceResource {
  uuid: string;
  /** maintenance_page: the custom page, or null for Coolify's. */
  maintenancePage: string | null;
  /** maintenanceDomains() */
  domains: Array<{ url: string; forceHttps: boolean }>;
  /** maintenanceProxyLabels(): the custom labels' lines, or null when the domains route the resource. */
  proxyLabels: string[] | null;
}

/** The server's fields the proxy's files read besides ProxyServer's. */
export interface ProxyFilesServer extends ProxyServer {
  /** proxy_error_page */
  proxyErrorPage?: string | null;
  /** settings.traefik_certificate_resolver as stored */
  traefikCertificateResolver?: string | null;
}

export interface ProxyFilesDeps extends ProxyDeps {
  /** Server::maintenanceResources() before its proxy checks: the applications, then the services, in maintenance. */
  maintenanceResources(): Promise<MaintenanceResource[]>;
  /** random_bytes(8) as hex, for the upload's temporary name. */
  randomHex?: () => string;
}

const filled = (v: unknown): boolean => !(v === undefined || v === null || (typeof v === "string" && phpTrim(v) === ""));
/** PHP's truthiness of a string (Collection::filter() without a callback). */
const truthyText = (v: string): boolean => v !== "" && v !== "0";
const list = (values: PhpValue[]): PhpArray => PhpArray.list(values);
const map = (entries: Array<[PhpKey, PhpValue]>): PhpArray => PhpArray.from(entries);
const bytes = (text: string): number => new TextEncoder().encode(text).length;

function randomHex(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function loadServer(deps: ProxyDeps): Promise<ProxyFilesServer> {
  const s = await deps.store.load();
  if (!s) throw new Error("The server is gone.");
  return s;
}

const remote = (deps: ProxyDeps, commands: string[]) => proxyRemote(deps, commands);

const isTraefikOrCaddy = (s: Pick<ProxyServer, "proxy">): boolean => ["TRAEFIK", "CADDY"].includes(proxyType(s) ?? "");

// ── the server ──────────────────────────────────────────────────────────────

/** Server::traefikCertificateResolver() */
export function traefikCertificateResolver(s: Pick<ProxyFilesServer, "traefikCertificateResolver">): string | null {
  const resolver = s.traefikCertificateResolver;
  return filled(resolver) && resolver !== RESOLVER_NONE ? String(resolver) : null;
}

/** Server::usesProxyErrorPage(): a standalone Traefik or Caddy with the default redirect enabled and no redirect URL. */
export function usesProxyErrorPage(s: Pick<ProxyServer, "proxy" | "swarm">): boolean {
  return !s.swarm && isTraefikOrCaddy(s) && (s.proxy.redirect_enabled ?? true) !== false && !filled(s.proxy.redirect_url);
}

/** Server::proxyErrorPageHtml() */
export const proxyErrorPageHtml = (s: Pick<ProxyFilesServer, "proxyErrorPage">): string => (filled(s.proxyErrorPage) ? String(s.proxyErrorPage) : DEFAULT_PROXY_ERROR_PAGE);

/** Server::reloadCaddy() */
export async function reloadCaddy(deps: ProxyDeps): Promise<void> {
  await remote(deps, ["docker exec coolify-proxy caddy reload --config /config/caddy/Caddyfile.autosave"]);
}

/** Server::uploadProxyFile(): the file to a temporary path (instant_scp), then moved in place, readable by the proxy. */
export async function uploadProxyFile(deps: ProxyFilesDeps, path: string, contents: string): Promise<void> {
  const conn = connectionOf(await loadServerSsh(deps.ssh));
  if (!conn) throw new Error(SERVER_CONNECTION_MESSAGES.noPrivateKey);
  const uploadPath = `/tmp/coolify-upload-${(deps.randomHex ?? randomHex)()}`;
  await uploadFile(deps.ssh.fetcher, conn, uploadPath, new TextEncoder().encode(contents), "0600");
  await remote(deps, [`mv -f ${uploadPath} ${path}`, `chmod 644 ${path}`]);
}

/** Server::maintenanceResources(): none on a Swarm server or without Traefik or Caddy. */
async function maintenanceResources(deps: ProxyFilesDeps, s: ProxyServer): Promise<MaintenanceResource[]> {
  if (s.swarm || !isTraefikOrCaddy(s)) return [];
  return deps.maintenanceResources();
}

/** Server::setupProxyErrorPageContainer(): 503.html and its container, or the container removed when nothing uses it. */
async function setupProxyErrorPageContainer(deps: ProxyFilesDeps, s: ProxyFilesServer, resources: MaintenanceResource[]): Promise<void> {
  if (s.swarm) return;
  const container = PROXY_ERROR_PAGE_CONTAINER;
  if (!usesProxyErrorPage(s) && resources.length === 0) {
    await remote(deps, [`docker rm -f ${container} >/dev/null 2>&1 || true`]);
    return;
  }
  const path = PROXY_ERROR_PAGES_PATH;
  await remote(deps, [`mkdir -p ${path}`]);
  await uploadProxyFile(deps, `${path}/503.html`, proxyErrorPageHtml(s));
  await remote(deps, [
    dockerProxyNetworkEnsureCommand("coolify"),
    `docker start ${container} >/dev/null 2>&1 || docker run -d --name ${container} --network coolify --restart ${RESTART_MODE} --label coolify.managed=true -v ${path}:/www:ro ${PROXY_ERROR_PAGE_IMAGE} httpd -f -p 80 -h /www`,
    // A proxy on custom networks only must still reach the error page container.
    "docker network connect coolify coolify-proxy >/dev/null 2>&1 || true",
  ]);
}

// ── the default redirect ────────────────────────────────────────────────────

const REDIRECT_BANNER = "# This file is generated by Coolify, do not edit it manually.\n" + "# Disable the default redirect to customize (only if you know what are you doing).\n\n";

/** Server::defaultRedirectConfiguration(): the catch-all (without the banner) of an enabled default redirect. */
export function defaultRedirectConfiguration(s: ProxyFilesServer): string {
  const redirectUrl = s.proxy.redirect_url;
  const usesErrorPage = usesProxyErrorPage(s);
  if (proxyType(s) === "CADDY") {
    if (filled(redirectUrl)) return `:80, :443 {\n   redir ${String(redirectUrl)}\n}`;
    if (usesErrorPage) {
      // busybox httpd answers 200, so copy_response sets the 503 status.
      return `:80, :443 {\n    reverse_proxy ${PROXY_ERROR_PAGE_CONTAINER}:80 {\n        rewrite /503.html\n        handle_response {\n            copy_response 503\n        }\n    }\n}`;
    }
    return ":80, :443 {\n    respond 503\n}";
  }
  const resolver = traefikCertificateResolver(s);
  const catchall = map([
    ["entryPoints", list(["http", "https"])],
    ["service", "noop"],
    ["rule", "PathPrefix(`/`)"],
    ["tls", resolver ? map([["certResolver", resolver]]) : new PhpArray()],
    ["priority", -1000],
  ]);
  const noop = map([["loadBalancer", map([["servers", new PhpArray()]])]]);
  const services = map([["noop", noop]]);
  const http = map([
    ["routers", map([["catchall", catchall]])],
    ["services", services],
  ]);
  if (filled(redirectUrl)) {
    catchall.set("middlewares", list(["redirect-regexp"]));
    (noop.get("loadBalancer") as PhpArray).set("servers", list([map([["url", ""]])]));
    http.set("middlewares", map([["redirect-regexp", map([["redirectRegex", map([["regex", "(.*)"], ["replacement", redirectUrl as PhpValue], ["permanent", false]])]])]]));
  } else if (usesErrorPage) {
    // The noop service (no servers) keeps the 503; the errors middleware only replaces the body.
    catchall.set("middlewares", list(["error-pages"]));
    http.set("middlewares", map([["error-pages", map([["errors", map([["status", list(["503"])], ["service", "error-pages"], ["query", "/503.html"]])]])]]));
    services.set("error-pages", map([["loadBalancer", map([["servers", list([map([["url", `http://${PROXY_ERROR_PAGE_CONTAINER}:80`]])])]])]]));
  }
  // A router with `tls` matches only HTTPS, so plain HTTP needs its own catch-all router.
  if (!s.swarm) {
    const plain = catchall.clone();
    catchall.set("entryPoints", list(["https"]));
    plain.delete("tls");
    plain.set("entryPoints", list(["http"]));
    (http.get("routers") as PhpArray).set("catchall-http", plain);
  }
  return dumpYaml(map([["http", http]]), 12, 2);
}

/** Server::setupDefaultRedirect() */
export async function setupDefaultRedirect(deps: ProxyFilesDeps): Promise<void> {
  const s = await loadServer(deps);
  const dynamic = proxyPath(s) + "/dynamic";
  const type = proxyType(s);
  // An undefined $default_redirect_file for another proxy type reads as "".
  const file = type === "TRAEFIK" ? `${dynamic}/default_redirect_503.yaml` : type === "CADDY" ? `${dynamic}/default_redirect_503.caddy` : "";
  await remote(deps, [`mkdir -p ${dynamic}`, `rm -f ${dynamic}/default_redirect_404.yaml`, `rm -f ${dynamic}/default_redirect_404.caddy`]);
  // The error page container must run before the catch-all points to it.
  await setupProxyErrorPageContainer(deps, s, await maintenanceResources(deps, s));
  if ((s.proxy.redirect_enabled ?? true) === false) {
    await remote(deps, [`rm -f ${file}`]);
  } else {
    const conf = REDIRECT_BANNER + defaultRedirectConfiguration(s);
    await remote(deps, [`echo '${base64Encode(conf)}' | base64 -d | tee ${file} > /dev/null`]);
  }
  if (type === "CADDY") await reloadCaddy(deps);
}

// ── maintenance pages (HasMaintenancePage) ──────────────────────────────────

interface MaintenanceRoute {
  scheme: string;
  host: string;
  path: string;
  forceHttps: boolean;
}

interface TraefikRoute {
  name: string;
  rule: string;
  entryPoints: string[] | null;
  tls: PhpArray | null;
  priority: number;
}

/** maintenanceRoutes(): a domain with an unexpected scheme, host or path is skipped; each route once. */
export function maintenanceRoutes(r: Pick<MaintenanceResource, "domains">): MaintenanceRoute[] {
  const routes: MaintenanceRoute[] = [];
  const seen = new Set<string>();
  for (const domain of r.domains) {
    let url;
    try {
      url = labelUrl(phpTrim(domain.url));
    } catch {
      continue;
    }
    const path = url.path || "/";
    if (!["http", "https"].includes(url.scheme) || !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(url.host) || !/^\/[A-Za-z0-9/._~%-]*$/.test(path)) continue;
    const key = `${url.scheme}://${url.host}${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ scheme: url.scheme, host: url.host, path, forceHttps: domain.forceHttps });
  }
  return routes;
}

/** maintenanceLabelValues(): "key=value" lines (trimmed, not comments); the value as written. */
function labelValues(labels: string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of labels) {
    const label = phpTrim(raw);
    if (label.includes("=") && !label.startsWith("#")) {
      const at = label.indexOf("=");
      values.set(phpTrim(label.slice(0, at)), label.slice(at + 1));
    }
  }
  return values;
}

/** is_numeric() */
const isNumeric = (v: string | undefined): v is string => v !== undefined && isNumericString(v);

/** maintenanceTraefikRoutersFromLabels() */
function traefikRoutersFromLabels(labels: string[]): TraefikRoute[] {
  const values = labelValues(labels);
  if ((values.get("traefik.enable") ?? "true").toLowerCase() === "false") return [];
  const routers = new Map<string, Map<string, string>>();
  for (const [key, value] of values) {
    const m = /^traefik\.http\.routers\.([A-Za-z0-9_-]+)\.(.+)$/.exec(key);
    if (!m) continue;
    if (!routers.has(m[1]!)) routers.set(m[1]!, new Map());
    routers.get(m[1]!)!.set(m[2]!, value);
  }
  const out: TraefikRoute[] = [];
  for (const [name, router] of routers) {
    const rule = router.get("rule");
    if (!filled(rule)) continue;
    // array_change_key_case()
    const options = new Map<string, string>();
    for (const [k, v] of router) options.set(k.toLowerCase(), v);
    let tls: PhpArray | null = null;
    if ([...options.keys()].some((k) => k.startsWith("tls.")) || (options.get("tls") ?? "").toLowerCase() === "true") {
      tls = filled(options.get("tls.certresolver")) ? map([["certResolver", options.get("tls.certresolver")!]]) : map([["options", options.get("tls.options") ?? "default"]]);
    }
    const entry = options.get("entrypoints");
    const entryPoints = filled(entry) ? entry!.split(",").map((e) => phpTrim(e)).filter(truthyText) : null;
    const priority = isNumeric(options.get("priority")) ? intval(options.get("priority")!) : bytes(rule!);
    out.push({ name, rule: rule!, entryPoints, tls, priority: priority + 1 });
  }
  return out;
}

/** maintenanceTraefikRouters() */
export function maintenanceTraefikRouters(r: MaintenanceResource): TraefikRoute[] {
  if (r.proxyLabels !== null) return traefikRoutersFromLabels(r.proxyLabels);
  return maintenanceRoutes(r).flatMap((route, index) => {
    const rule = `Host(\`${route.host}\`) && PathPrefix(\`${route.path}\`)`;
    const router: TraefikRoute = { name: `${index}-http`, rule, entryPoints: ["http"], tls: null, priority: bytes(rule) + 1 };
    if (route.scheme !== "https") return [router];
    return [router, { ...router, name: `${index}-https`, entryPoints: ["https"], tls: map([["certResolver", "letsencrypt"]]) }];
  });
}

/** maintenanceCaddySitesFromLabels() */
function caddySitesFromLabels(labels: string[]): Array<{ address: string; path: string }> {
  const values = labelValues(labels);
  const sites: Array<{ address: string; path: string }> = [];
  for (const [key, value] of values) {
    if (!/^caddy(_\d+)?$/.test(key)) continue;
    const address = phpTrim(value);
    const trimmed = phpTrim(values.get(`${key}.handle_path`) ?? values.get(`${key}.handle`) ?? "");
    const path = truthyText(trimmed) ? trimmed : "/*";
    // The values go into the Caddyfile as plain text.
    if (!/^[A-Za-z0-9.*:/_[\], -]+$/.test(address) || !/^\/[A-Za-z0-9/._~%*-]*$/.test(path)) continue;
    sites.push({ address, path });
  }
  return sites;
}

/** maintenanceCaddySites() */
export function maintenanceCaddySites(r: MaintenanceResource): Array<{ address: string; path: string }> {
  if (r.proxyLabels !== null) return caddySitesFromLabels(r.proxyLabels);
  return maintenanceRoutes(r).map((route) => ({ address: caddySiteAddress(route.scheme, route.host, route.forceHttps), path: `${route.path}*` }));
}

/** maintenancePageFile() */
export const maintenancePageFile = (r: Pick<MaintenanceResource, "uuid">): string => `maintenance-${r.uuid}.html`;

/** maintenancePageHtml() */
export const maintenancePageHtml = (r: Pick<MaintenanceResource, "maintenancePage">): string => (filled(r.maintenancePage) ? String(r.maintenancePage) : DEFAULT_MAINTENANCE_PAGE);

/**
 * Server::maintenanceTraefikConfiguration(): routers with the resource routers' rules and a priority one higher; null
 * when no resource has one.
 */
export function maintenanceTraefikConfiguration(resources: MaintenanceResource[]): string | null {
  const routers = new PhpArray();
  const middlewares = new PhpArray();
  for (const r of resources) {
    const routes = maintenanceTraefikRouters(r);
    if (routes.length === 0) continue;
    const middleware = `coolify-maintenance-${r.uuid}`;
    middlewares.set(middleware, map([["errors", map([["status", list(["503"])], ["service", "coolify-maintenance-pages"], ["query", "/" + maintenancePageFile(r)]])]]));
    for (const route of routes) {
      const router = new PhpArray();
      if (route.entryPoints !== null) router.set("entryPoints", list(route.entryPoints));
      router.set("rule", route.rule);
      router.set("service", "coolify-maintenance-noop");
      router.set("middlewares", list(["coolify-maintenance-headers", middleware]));
      router.set("priority", route.priority);
      if (route.tls !== null) router.set("tls", route.tls);
      routers.set(`coolify-maintenance-${r.uuid}-${route.name}`, router);
    }
  }
  if (routers.size === 0) return null;
  middlewares.set("coolify-maintenance-headers", map([["headers", map([["customResponseHeaders", map([["Retry-After", "300"]])]])]]));
  return (
    "# This file is generated by Coolify, do not edit it manually.\n\n" +
    dumpYaml(
      map([
        [
          "http",
          map([
            ["routers", routers],
            ["middlewares", middlewares],
            [
              "services",
              map([
                // No servers: Traefik answers 503 and the errors middleware adds the page.
                ["coolify-maintenance-noop", map([["loadBalancer", map([["servers", new PhpArray()]])]])],
                ["coolify-maintenance-pages", map([["loadBalancer", map([["servers", list([map([["url", `http://${PROXY_ERROR_PAGE_CONTAINER}:80`]])])]])]])],
              ]),
            ],
          ]),
        ],
      ]),
      12,
      2,
    )
  );
}

/** Server::caddyBaseCaddyfile(): the base Caddyfile with a maintenance block per site address. */
export function caddyBaseCaddyfile(resources: MaintenanceResource[] = []): string {
  const sites = new Map<string, string[]>();
  for (const r of resources) {
    maintenanceCaddySites(r).forEach((site, index) => {
      const matcher = `@coolify-maintenance-${r.uuid}-${index}`;
      const block = [
        `\t${matcher} path ${site.path}`,
        `\thandle ${matcher} {`,
        `\t\treverse_proxy ${PROXY_ERROR_PAGE_CONTAINER}:80 {`,
        `\t\t\trewrite /${maintenancePageFile(r)}`,
        "\t\t\theader_down Retry-After 300",
        "\t\t\thandle_response {",
        "\t\t\t\tcopy_response 503",
        "\t\t\t}",
        "\t\t}",
        "\t}",
      ].join("\n");
      if (!sites.has(site.address)) sites.set(site.address, []);
      sites.get(site.address)!.push(block);
    });
  }
  let caddyfile = "import /dynamic/*.caddy";
  for (const [address, blocks] of sites) caddyfile += `\n\n${address} {\n${blocks.join("\n")}\n}`;
  return caddyfile + "\n";
}

/** Server::setupMaintenancePages(): the pages and the proxy configuration that shows them. Not on a Swarm server. */
export async function setupMaintenancePages(deps: ProxyFilesDeps): Promise<void> {
  const s = await loadServer(deps);
  if (s.swarm || !isTraefikOrCaddy(s)) return;
  const resources = await maintenanceResources(deps, s);
  const path = PROXY_ERROR_PAGES_PATH;
  const keep = resources.map((r) => `! -name '${maintenancePageFile(r)}' `).join("");
  await remote(deps, [`mkdir -p ${path}`, `find ${path} -maxdepth 1 -name 'maintenance-*.html' ${keep}-delete`]);
  await setupProxyErrorPageContainer(deps, s, resources);
  for (const r of resources) await uploadProxyFile(deps, `${path}/${maintenancePageFile(r)}`, maintenancePageHtml(r));
  const dynamic = proxyPath(s) + "/dynamic";
  await remote(deps, [`mkdir -p ${dynamic}`]);
  if (proxyType(s) === "TRAEFIK") {
    const file = `${dynamic}/coolify-maintenance.yaml`;
    const configuration = maintenanceTraefikConfiguration(resources);
    if (configuration === null) await remote(deps, [`rm -f ${file}`]);
    else await uploadProxyFile(deps, file, configuration);
  } else {
    // caddy-docker-proxy reads the base Caddyfile again on its next poll.
    await uploadProxyFile(deps, `${dynamic}/Caddyfile`, caddyBaseCaddyfile(resources));
  }
}

/** HasMaintenancePage::syncMaintenancePage(): setupMaintenancePages() on each functional server of the resource. */
export async function syncMaintenancePage(servers: Array<{ functional: boolean; deps: () => Promise<ProxyFilesDeps | null> }>): Promise<void> {
  for (const server of servers) {
    if (!server.functional) continue;
    const deps = await server.deps();
    if (deps) await setupMaintenancePages(deps);
  }
}

/** Server::setupDynamicProxyConfiguration() of a server that is not Coolify's own: its dashboard file removed. */
export async function setupDynamicProxyConfiguration(deps: ProxyDeps): Promise<void> {
  const s = await loadServer(deps);
  const dynamic = proxyPath(s) + "/dynamic";
  if (proxyType(s) === "TRAEFIK") {
    await remote(deps, [`rm -f ${dynamic}/coolify.yaml`]);
  } else if (proxyType(s) === "CADDY") {
    await remote(deps, [`rm -f ${dynamic}/coolify.caddy`]);
    await reloadCaddy(deps);
  }
}

/** ProxyStatusChangedNotification::handle() once the proxy runs: the default redirect, maintenance pages and dynamic configuration. */
export async function afterProxyRunning(deps: ProxyFilesDeps): Promise<void> {
  await setupDefaultRedirect(deps);
  await setupMaintenancePages(deps);
  await setupDynamicProxyConfiguration(deps);
}

// ── maintenance resources from rows ─────────────────────────────────────────

/** Application::maintenanceDomains() and maintenanceProxyLabels() of a row and its settings. */
export function applicationMaintenance(row: {
  uuid: string;
  build_pack: string | null;
  fqdn: string | null;
  docker_compose_domains: string | null;
  custom_labels: string | null;
  maintenance_page: string | null;
  is_force_https_enabled: boolean;
  is_container_label_readonly_enabled: boolean | null;
}): MaintenanceResource {
  let urls: string[];
  if (row.build_pack === "dockercompose") {
    let decoded: unknown = null;
    try {
      decoded = JSON.parse(row.docker_compose_domains || "[]");
    } catch {
      decoded = null;
    }
    const services = decoded && typeof decoded === "object" ? Object.values(decoded as Record<string, unknown>) : [];
    urls = services.flatMap((service) => {
      const domain = service && typeof service === "object" ? (service as Record<string, unknown>).domain : undefined;
      return String(domain ?? "").split(",");
    });
  } else {
    urls = row.fqdn === null ? [] : row.fqdn.split(",");
  }
  const domains = urls
    .map((u) => phpTrim(u))
    .filter(truthyText)
    .map((url) => ({ url, forceHttps: row.is_force_https_enabled }));
  let proxyLabels: string[] | null = null;
  if (row.build_pack !== "dockercompose" && row.is_container_label_readonly_enabled === false && filled(row.custom_labels)) {
    const labels = decodeBase64EncodedLabels(row.custom_labels!) ?? row.custom_labels!;
    proxyLabels = labels.split(/\r\n|\n|\r/);
  }
  return { uuid: row.uuid, maintenancePage: row.maintenance_page, domains, proxyLabels };
}

/** Service::maintenanceDomains(): its applications' URLs, each with its own force HTTPS. */
export function serviceMaintenance(row: { uuid: string; maintenance_page: string | null }, applications: Array<{ fqdn: string | null; is_force_https_enabled: boolean }>): MaintenanceResource {
  const domains = applications.flatMap((a) =>
    (a.fqdn === null ? [] : a.fqdn.split(","))
      .map((u) => phpTrim(u))
      .filter(truthyText)
      .map((url) => ({ url, forceHttps: a.is_force_https_enabled })),
  );
  return { uuid: row.uuid, maintenancePage: row.maintenance_page, domains, proxyLabels: null };
}

// ── the Traefik version check ───────────────────────────────────────────────

export interface TraefikOutdated {
  current: string;
  latest: string;
  type: "patch_update" | "minor_upgrade";
  checked_at: string;
  upgrade_target?: string;
}

export interface TraefikVersionStore {
  /** detected_traefik_version and traefik_outdated_info as stored. */
  load(): Promise<{ detected: string | null; outdated: Record<string, unknown> | null; name: string; uuid: string } | null>;
  /** $server->update([...]) */
  save(changes: { detected_traefik_version?: string | null; traefik_outdated_info?: TraefikOutdated | null }): Promise<void>;
}

const emptyOutput = (v: string | null): boolean => v === null || phpTrim(v) === "" || phpTrim(v) === "0";

/** getExactTraefikVersionFromContainer() */
async function exactTraefikVersion(deps: ProxyDeps): Promise<string | null> {
  try {
    const output = await proxyRemote(deps, [remoteCommandWithTimeout("docker exec coolify-proxy traefik version") + " 2>/dev/null | grep -oP 'Version:\\s+\\K\\d+\\.\\d+\\.\\d+'"], false, 30);
    if (!emptyOutput(output)) return phpTrim(output!);
    const label = await proxyRemote(deps, [`docker inspect coolify-proxy --format '{{index .Config.Labels "org.opencontainers.image.version"}}' 2>/dev/null`], false);
    if (!emptyOutput(label)) {
      const m = /(\d+\.\d+\.\d+)/.exec(phpTrim(label!));
      if (m) return m[1]!;
    }
    return null;
  } catch {
    return null;
  }
}

/** getTraefikVersionFromDockerCompose(): the exact version, else the image's tag. */
export async function traefikVersionOf(deps: ProxyDeps): Promise<string | null> {
  try {
    const exact = await exactTraefikVersion(deps);
    if (exact) return exact;
    const image = await proxyRemote(deps, [`docker inspect ${PROXY_CONTAINER} --format '{{.Config.Image}}' 2>/dev/null`], false);
    if (emptyOutput(image)) return null;
    const m = /traefik:(v?\d+\.\d+(?:\.\d+)?|latest)/i.exec(phpTrim(image!));
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

const ltrimV = (v: string): string => v.replace(/^v+/, "");

/** CheckTraefikVersionForServerJob::getNewerBranchInfo() */
function newerBranch(versions: Readonly<Record<string, string>>, currentBranch: string): { target: string; latest: string } | null {
  let newestBranch: string | null = null;
  let newestVersion: string | null = null;
  for (const [branch, version] of Object.entries(versions)) {
    const branchNum = ltrimV(branch);
    if (phpVersionCompare(branchNum, currentBranch) > 0 && (!newestVersion || phpVersionCompare(version, newestVersion) > 0)) {
      newestBranch = branchNum;
      newestVersion = version;
    }
  }
  return newestVersion ? { target: `v${newestBranch}`, latest: ltrimV(newestVersion) } : null;
}

/** Carbon's now()->toIso8601String() in UTC. */
function iso8601(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

/**
 * CheckTraefikVersionForServerJob::handle(): the version Traefik runs, the stored outdated info, and TraefikVersionOutdated
 * once per upgrade target or patch version (`notify`).
 */
export async function checkTraefikVersionForServer(
  deps: ProxyDeps,
  store: TraefikVersionStore,
  notify: (server: { uuid: string; name: string; outdatedInfo: TraefikOutdated }) => Promise<void>,
  versions: Readonly<Record<string, string>> = TRAEFIK_VERSIONS,
  now: () => Date = () => new Date(),
): Promise<void> {
  const stored = await store.load();
  if (!stored) return;
  let previous = stored.outdated;
  await store.save({ detected_traefik_version: null, traefik_outdated_info: null });
  const s = await loadServer(deps);
  if (proxyType(s) !== "TRAEFIK" || s.proxy.status !== "running") return;
  const currentVersion = await traefikVersionOf(deps);
  await store.save({ detected_traefik_version: currentVersion });
  if (!currentVersion) return;
  const imageTag = await proxyRemote(deps, [remoteCommandWithTimeout(`docker inspect ${PROXY_CONTAINER} --format '{{.Config.Image}}'`) + " 2>/dev/null"], false, 30);
  if (emptyOutput(imageTag)) return;
  if (phpTrim(imageTag!).toLowerCase().includes(":latest")) return;
  const current = ltrimV(currentVersion);
  const m = /^(\d+\.\d+)\.(\d+)$/.exec(current);
  if (!m) return;
  const currentBranch = m[1]!;

  const storeOutdated = async (latest: string, type: TraefikOutdated["type"], upgradeTarget?: string) => {
    const info: TraefikOutdated = { current, latest, type, checked_at: iso8601(now()) };
    if (type === "minor_upgrade" && upgradeTarget) info.upgrade_target = upgradeTarget;
    await store.save({ traefik_outdated_info: info });
    const p = previous ?? {};
    const alreadyNotified = (p.type ?? null) === type && (type === "minor_upgrade" ? (p.upgrade_target ?? null) === upgradeTarget : (p.latest ?? null) === latest);
    if (!alreadyNotified) await notify({ uuid: stored.uuid, name: stored.name, outdatedInfo: info });
    previous = info as unknown as Record<string, unknown>;
  };

  const latestForBranch = versions[`v${currentBranch}`];
  const newer = newerBranch(versions, currentBranch);
  if (!latestForBranch) {
    // A branch Freeploy does not track: only a newer branch counts.
    if (newer) await storeOutdated(newer.latest, "minor_upgrade", newer.target);
    else await store.save({ traefik_outdated_info: null });
    return;
  }
  const latest = ltrimV(latestForBranch);
  if (newer) await storeOutdated(newer.latest, "minor_upgrade", newer.target);
  else if (phpVersionCompare(current, latest) < 0) await storeOutdated(latest, "patch_update");
  else await store.save({ traefik_outdated_info: null });
}

// ── dynamic configuration files (the proxy page) ────────────────────────────

/** DynamicConfigurations' limits. */
export const MAX_CONFIGURATION_FILE_SIZE_BYTES = 1024 * 1024;
export const MAX_TOTAL_CONFIGURATION_SIZE_BYTES = 5 * 1024 * 1024;
export const MAX_CONFIGURATION_FILES = 100;

/** The page's error: Coolify's handleError() toast. */
export class DynamicConfigurationError extends Error {}

/** PHP's sort() of file names (SORT_REGULAR: numeric strings compare as numbers). */
function phpSort(names: string[]): string[] {
  return [...names].sort((a, b) => {
    if (isNumericString(a) && isNumericString(b)) return Number(a) - Number(b);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * DP-304: whether the proxy reads the dynamic folder's file: Traefik's file provider *.yaml, *.yml and *.toml; Caddy
 * (caddy-docker-proxy) the Caddyfile and the *.caddy files it imports. Another type's proxy: every file.
 */
export function readByProxy(type: string | null | undefined, file: string): boolean {
  if (type === "TRAEFIK") return /\.(ya?ml|toml)$/i.test(file);
  if (type === "CADDY") return file === "Caddyfile" || /\.caddy$/i.test(file);
  return true;
}

/**
 * DynamicConfigurations::loadDynamicConfigurations(): the files (dots as "|", Livewire's keys) with their contents, or
 * the names only for a member who may not update the server; a warning for what is too large to show.
 */
export async function loadDynamicConfigurations(deps: ProxyDeps, canUpdate: boolean): Promise<{ contents: Array<[string, string | null]>; warning: string | null }> {
  const s = await loadServer(deps);
  const path = proxyPath(s);
  const type = proxyType(s);
  const listed = (await proxyRemote(deps, [`mkdir -p ${path}/dynamic && ls -1 ${path}/dynamic | head -n ${MAX_CONFIGURATION_FILES + 1}`])) ?? "";
  const files = phpSort(
    listed
      .split("\n")
      .filter((f) => f !== "" && f !== "0")
      .map((f) => phpTrim(f))
      .filter((f) => readByProxy(type, f)),
  );
  const key = (file: string) => file.replaceAll(".", "|");
  if (!canUpdate) return { contents: files.slice(0, MAX_CONFIGURATION_FILES).map((f) => [key(f), null]), warning: null };
  const contents: Array<[string, string | null]> = [];
  const skipped: string[] = [];
  let total = 0;
  if (files.length > MAX_CONFIGURATION_FILES) skipped.push("additional files");
  for (const file of files.slice(0, MAX_CONFIGURATION_FILES)) {
    const content = (await proxyRemote(deps, [`head -c ${MAX_CONFIGURATION_FILE_SIZE_BYTES + 1} ${escapeshellarg(`${path}/dynamic/${file}`)}`])) ?? "";
    const size = bytes(content);
    if (size > MAX_CONFIGURATION_FILE_SIZE_BYTES || total + size > MAX_TOTAL_CONFIGURATION_SIZE_BYTES) {
      skipped.push(file);
      continue;
    }
    contents.push([key(file), content]);
    total += size;
  }
  return { contents, warning: skipped.length ? DYNAMIC_CONFIGURATION_MESSAGES.skipped(skipped) : null };
}

const RESERVED_FILENAMES = ["coolify.yaml", "coolify.yml", "Caddyfile"];

/** ValidProxyConfigFilename with `fileName` => required: the first message, as the page's toast shows it. */
export function validateProxyConfigFilename(fileName: string, value: string): string | null {
  const errors: string[] = [];
  const attr = "file name";
  if (phpTrim(fileName) === "") errors.push(`The ${attr} field is required.`);
  else {
    const filename = phpTrim(fileName);
    if (bytes(filename) > 255) errors.push(`The ${attr} must not exceed 255 characters.`);
    else if (filename.includes("/") || filename.includes("\\")) errors.push(`The ${attr} cannot contain path separators.`);
    else if (filename.startsWith(".")) errors.push(`The ${attr} cannot start with a dot (hidden files not allowed).`);
    else if (!/^[a-zA-Z0-9._-]+$/.test(filename)) errors.push(`The ${attr} may only contain letters, numbers, dashes, underscores, and dots.`);
    else if (RESERVED_FILENAMES.includes(filename)) errors.push(`The ${attr} uses a reserved filename.`);
  }
  if (phpTrim(value) === "") errors.push("The value field is required.");
  if (errors.length === 0) return null;
  // ValidationException's message: the first one, and how many more.
  return errors.length > 1 ? `${errors[0]} (and ${errors.length - 1} more error${errors.length > 2 ? "s" : ""})` : errors[0]!;
}

/** NewDynamicConfiguration::startsWithCaddyGlobalOptions() */
function startsWithCaddyGlobalOptions(caddyfile: string): boolean {
  for (const raw of caddyfile.split(/\r\n|\n|\r|\x0B|\f|\x85|\u2028|\u2029/)) {
    const line = phpTrim(raw);
    if (line === "" || line.startsWith("#")) continue;
    // "{$DOMAIN} {" is a site address from an environment variable, not a global block.
    return /^\{(\s|$)/.test(line);
  }
  return false;
}

function base64Decode(text: string): string {
  try {
    const binary = atob(text.replace(/[^A-Za-z0-9+/=]/g, ""));
    return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return "";
  }
}

/**
 * NewDynamicConfiguration::addDynamicConfiguration(): the file written to the proxy's dynamic folder (a Traefik file
 * read and dumped again as YAML; a Caddy file kept only when Caddy accepts it). Throws DynamicConfigurationError with
 * Coolify's toast.
 */
export async function saveDynamicConfiguration(deps: ProxyDeps, input: { fileName: string; value: string; newFile: boolean }): Promise<{ fileName: string; value: string }> {
  const s = await loadServer(deps);
  const invalid = validateProxyConfigFilename(input.fileName, input.value);
  if (invalid) throw new DynamicConfigurationError(invalid);
  let fileName = input.fileName;
  let value = input.value;
  try {
    validateFilenameSafe(fileName, "proxy configuration filename");
  } catch (e) {
    throw new DynamicConfigurationError(e instanceof Error ? e.message : String(e));
  }
  const type = proxyType(s);
  if (type === "TRAEFIK") {
    if (!fileName.endsWith(".yaml") && !fileName.endsWith(".yml")) fileName = `${fileName}.yaml`;
    if (fileName === "coolify.yaml") throw new DynamicConfigurationError(DYNAMIC_CONFIGURATION_MESSAGES.reserved);
  } else if (type === "CADDY") {
    if (!fileName.endsWith(".caddy")) fileName = `${fileName}.caddy`;
  }
  const file = escapeshellarg(`${proxyPath(s)}/dynamic/${fileName}`);
  if (input.newFile) {
    const exists = await proxyRemote(deps, [`test -f ${file} && echo 1 || echo 0`]);
    // $exists == 1
    if (exists !== null && isNumericString(phpTrim(exists)) && Number(exists) === 1) throw new DynamicConfigurationError(DYNAMIC_CONFIGURATION_MESSAGES.exists);
  }
  if (type === "TRAEFIK") {
    try {
      value = dumpYaml(symfonyYamlParse(value) as PhpValue, 10, 2);
    } catch (e) {
      if (e instanceof SymfonyYamlParseException) throw new DynamicConfigurationError(e.message);
      throw e;
    }
  }
  const write = (content: string) => proxyRemote(deps, [`echo '${base64Encode(content)}' | base64 -d | tee ${file} > /dev/null`]);
  const isCaddy = type === "CADDY";
  // Base64 keeps the exact bytes: the command output is trimmed.
  const previous = isCaddy && !input.newFile ? base64Decode((await proxyRemote(deps, [`base64 -w0 ${file}`])) ?? "") : null;
  await write(value);
  // Caddy keeps its running configuration when a reload fails, but would not load the file on the next start.
  if (isCaddy && (await getContainerStatus(deps, s, PROXY_CONTAINER)) === "running") {
    try {
      await reloadCaddy(deps);
    } catch (e) {
      if (previous === null) await proxyRemote(deps, [`rm -f ${file}`]);
      else await write(previous);
      throw new DynamicConfigurationError(DYNAMIC_CONFIGURATION_MESSAGES.caddyRejected(e instanceof Error ? e.message : String(e), startsWithCaddyGlobalOptions(value)));
    }
  }
  return { fileName, value };
}

/** DynamicConfigurationNavbar::delete(): `fileName` with "|" for its dots. Throws DynamicConfigurationError. */
export async function deleteDynamicConfiguration(deps: ProxyDeps, encodedName: string): Promise<void> {
  const s = await loadServer(deps);
  const file = encodedName.replaceAll("|", ".");
  try {
    validateFilenameSafe(file, "proxy configuration filename");
  } catch (e) {
    throw new DynamicConfigurationError(e instanceof Error ? e.message : String(e));
  }
  const type = proxyType(s);
  if (type === "CADDY" && file === "Caddyfile") throw new DynamicConfigurationError(DYNAMIC_CONFIGURATION_MESSAGES.caddyfile);
  await proxyRemote(deps, [`rm -f ${escapeshellarg(`${proxyPath(s)}/dynamic/${file}`)}`]);
  if (type === "CADDY") await reloadCaddy(deps);
}
