// Derived from coollabsio/coolify@91b7e3e:app/Actions/Proxy/{StartProxy,StopProxy,CheckProxy,GetProxyConfiguration,
// SaveProxyConfiguration}.php, app/Jobs/RestartProxyJob.php, app/Listeners/ProxyStatusChangedNotification.php,
// bootstrap/helpers/proxy.php (generateDefaultProxyConfiguration, applyTrafficAnalyticsToProxyConfigArray,
// applyTraefikAccessLogCommands, isTraefikAccessLogCommand, isCaddyTrafficVolume, extractCustomProxyCommands,
// collectDockerNetworksByServer, ensureProxyNetworksExist, connectProxyToNetworks), bootstrap/helpers/docker.php
// (serverDockerConfigPrefix, buildContainerStatusCommand, getContainerStatus), bootstrap/helpers/shared.php
// (getTopLevelNetworks of a service) and app/Models/Server.php (proxyPath, proxyType, isProxyShouldRun,
// markProxyConfigurationApplied, caddyBaseCaddyfile, PROXY_ERROR_PAGE_CONTAINER, RECOMMENDED_CADDY_PROXY_IMAGE)
// (Apache-2.0), modified.
//
// Starting, stopping and restarting a server's proxy (DP-129), over apps/ssh-executor. Each of Coolify's
// instant_remote_process() calls is one /exec batch. What Coolify queues (StartProxy::dispatch, the remote_process of a
// start, StopProxy::dispatch, RestartProxyJob, the ProxyStatusChanged listener) runs in the server's Workflow
// (servers/install-workflow.ts, a "proxy" instance): runProxyJob() below is its steps.
//
// Where it differs from Coolify:
// - The start's output is not kept (Coolify shows it in its activity monitor); the proxy's status, read from its
//   container when the start ends (ProxyStatusChanged), is what the page shows.
// - markProxyTransitionStarted() / Finished() are a cache entry in Coolify that its periodic status checks read;
//   Freeploy has no such check, so there is nothing to mark.
// - When the proxy runs, the default redirect, maintenance pages and dynamic configuration and the Traefik version
//   check (ProxyStatusChangedNotification) are servers/proxy-files.ts's (DP-209), given to the steps as hooks. The
//   start's base Caddyfile has no maintenance blocks: setupMaintenancePages() writes them once the proxy runs.
//   ProxyDashboardCacheService is not ported.
// - GetProxyConfiguration's legacy repairs (removeLegacyTraefikDashboardExposure for configurations of old Coolify
//   versions, replaceDevHostDockerProxyPaths in development) are not ported: no such configuration exists here.
// - CheckProxy's port checks run one batch per port, all at once (Coolify's parallel path); a batch that fails counts
//   as no conflict, as Coolify's does. Its sequential fallback is not ported.
// - A build server's proxy is not cleared by CheckProxy; it is not started either.
// - DP-162: a non-root SSH user's commands run with sudo (instant_remote_process() and remote_process():
//   sudoCommands()); the port checks run as given, as Coolify's do.
import { PhpArray, type PhpKey, type PhpValue } from "../compose/php.js";
import { dumpYaml, parseDockerComposeYaml, parseYaml, parseYamlWithCustomTags, TaggedValue } from "../compose/yaml.js";
import { base64Encode, escapeshellarg, phpRtrim, phpTrim } from "../deployments/php.js";
import { execBatch, instantRemoteProcess, sudoCommands } from "../executor.js";
import { dockerRemoveCommand, dockerStopCommand, md5 } from "../helpers/docker.js";
import { dockerNetworkEnsureCommand, dockerProxyNetworkEnsureCommand, isDockerPredefinedNetwork, isUsableDockerNetworkName, traefikAccessLogCommands, traefikAccessLogRotationScript } from "../helpers/proxy.js";
import { remoteCommandWithTimeout } from "../helpers/remote-process.js";
import { containerNameError, proxyHostAddressesByPort, ProxyPortsInvalid, publishesOnlyUncheckedPorts } from "./proxy-ports.js";
import { connectionOf, loadServerSsh, SERVER_CONNECTION_MESSAGES, type ServerSsh } from "./connection.js";

/** config('constants.coolify.base_config_path') */
const BASE_CONFIG_PATH = "/data/coolify";
/** RESTART_MODE */
const RESTART_MODE = "unless-stopped";
export const PROXY_CONTAINER = "coolify-proxy";
/** TRAEFIK_LOGROTATE_CONTAINER */
export const TRAEFIK_LOGROTATE_CONTAINER = "coolify-proxy-logrotate";
/** Server::PROXY_ERROR_PAGE_CONTAINER */
export const PROXY_ERROR_PAGE_CONTAINER = "coolify-proxy-error-pages";
/** Server::RECOMMENDED_CADDY_PROXY_IMAGE */
export const RECOMMENDED_CADDY_PROXY_IMAGE = "lucaslorentz/caddy-docker-proxy:2.13-alpine";
/** TRAEFIK_USER_ACCESSLOG_COMMANDS_KEY */
export const TRAEFIK_USER_ACCESSLOG_COMMANDS_KEY = "traffic_analytics_user_accesslog_commands";
/** GetProxyConfiguration::MAX_CONFIGURATION_SIZE_BYTES */
export const MAX_CONFIGURATION_SIZE_BYTES = 5 * 1024 * 1024;
/** SaveProxyConfiguration::MAX_BACKUPS */
const MAX_BACKUPS = 10;
/** How long the start's batch (the image pull, `up --wait`) may run on the server. */
export const PROXY_START_TIMEOUT_SECONDS = 600;

/** Copy shown to the user: Coolify's, word for word ("Coolify" reads "Freeploy" where it names the product). */
export const SERVER_PROXY_MESSAGES = {
  notSynced: "Configuration is not synced",
  couldNotGenerate: "Could not get or generate proxy configuration",
  tooLarge: "Proxy configuration exceeds the 5 MiB size limit.",
  customProxy: "Proxy should not run. You selected the Custom Proxy.",
  portInUse: (port: number) =>
    `Port ${port} is in use.<br>You must stop the process using this port.<br><br>Docs: <a target='_blank' class='dark:text-white hover:underline' href='https://coolify.io/docs'>https://coolify.io/docs</a><br>Discord: <a target='_blank' class='dark:text-white hover:underline' href='https://coolify.io/discord'>https://coolify.io/discord</a>`,
  /** ValidateAndInstall's toast when the proxy starts after the validation. */
  validatedProxyStarting: "Server validated, proxy is starting in a moment.",
  /** The API's restart (ServerProxyController::restart). */
  restartQueued: "Proxy restart queued.",
  /** Freeploy's: the toasts of the proxy page's actions, which Coolify shows through its activity monitor and events. */
  starting: "Proxy is starting.",
  restarting: "Proxy is restarting.",
  stopping: "Proxy is stopping.",
} as const;

/** The server as the proxy steps see it (its row, its settings, its destinations' networks). */
export interface ProxyServer {
  id: string | number;
  uuid: string;
  user: string;
  /** $server->proxy: written back whole by ProxyStore.saveProxy(). */
  proxy: Record<string, unknown>;
  functional: boolean;
  /** isSwarm(): a manager or a worker. */
  swarm: boolean;
  swarmManager: boolean;
  buildServer: boolean;
  cloudflareTunnel: boolean;
  trafficAnalytics: boolean;
  dockerVersion: string | null;
  /** $server->standaloneDockers (or swarmDockers)'s networks, in order. */
  destinationNetworks: string[];
  /** DP-209: proxy_error_page (the custom 503.html). */
  proxyErrorPage?: string | null;
  /** DP-209: settings.traefik_certificate_resolver as stored. */
  traefikCertificateResolver?: string | null;
}

/** What collectDockerNetworksByServer() reads besides the destinations. */
export interface NetworkSources {
  /** Each service's networks ($service->networks(): serviceNetworks()) and whether it runs. */
  services: Array<{ networks: string[]; running: boolean }>;
  /** dockerComposeBasedApplications() */
  composeApplications: Array<{ uuid: string; running: boolean }>;
  /** dockerComposeBasedPreviewDeployments(): the network `{application uuid}-{pull request id}`. */
  composePreviews: Array<{ network: string; running: boolean }>;
}

export interface ProxyStore {
  /** The server, fresh; null when it is gone. */
  load(): Promise<ProxyServer | null>;
  /** $server->save() of the proxy attribute. */
  saveProxy(proxy: Record<string, unknown>): Promise<void>;
  networkSources(): Promise<NetworkSources>;
}

export interface ProxyDeps {
  ssh: ServerSsh;
  store: ProxyStore;
  /** Carbon's now(), for the backup's name. */
  now?: () => Date;
}

/** InvalidArgumentException / ValidationException / RuntimeException of the proxy actions: Coolify's message. */
export class ProxyError extends Error {
  constructor(
    message: string,
    /** InvalidArgumentException (ProxyPortParser) or ValidationException: RestartProxyJob sets no error status for them. */
    readonly invalidConfiguration = false,
  ) {
    super(message);
  }
}

// ── the server ──────────────────────────────────────────────────────────────

/** Server::proxyType() */
export function proxyType(s: Pick<ProxyServer, "proxy">): string | null {
  const type = s.proxy.type;
  return type === undefined || type === null ? null : String(type);
}

/** Server::proxyPath() */
export function proxyPath(s: Pick<ProxyServer, "proxy">): string {
  const type = proxyType(s);
  const path = `${BASE_CONFIG_PATH}/proxy`;
  if (type === "TRAEFIK") return path + "/";
  if (type === "CADDY") return path + "/caddy";
  if (type === "NGINX") return path + "/nginx";
  return path;
}

/** Server::isProxyShouldRun() */
export function isProxyShouldRun(s: Pick<ProxyServer, "proxy" | "buildServer">): boolean {
  return proxyType(s) !== "NONE" && !s.buildServer;
}

/** PHP's truthiness of a stored value. */
const truthy = (v: unknown): boolean => !(v === undefined || v === null || v === false || v === 0 || v === "" || v === "0" || (Array.isArray(v) && v.length === 0));
/** blank(trim($value ?? '')) */
const emptyText = (v: unknown): boolean => typeof v !== "string" || phpTrim(v) === "";

/** serverDockerConfigPrefix() */
export function serverDockerConfigPrefix(s: Pick<ProxyServer, "user">): string {
  return s.user !== "root" ? 'DOCKER_CONTEXT=default DOCKER_CONFIG="$(find "$HOME/.docker/config.json" -maxdepth 0 -exec dirname {} \\; 2>/dev/null)" ' : "";
}

/** Server::caddyBaseCaddyfile() without maintenance resources. */
export const CADDY_BASE_CADDYFILE = "import /dynamic/*.caddy\n";

// ── generateDefaultProxyConfiguration ───────────────────────────────────────

const list = (values: PhpValue[]): PhpArray => PhpArray.list(values);
const map = (entries: Array<[PhpKey, PhpValue]>): PhpArray => PhpArray.from(entries);
const child = (a: PhpArray, key: PhpKey): PhpArray => a.get(key) as PhpArray;

/** isTraefikAccessLogCommand() */
function isTraefikAccessLogCommand(command: PhpValue): boolean {
  if (typeof command !== "string") return false;
  const flag = command.split("=", 1)[0]!.toLowerCase();
  return flag === "--accesslog" || flag.startsWith("--accesslog.");
}

/** applyTraefikAccessLogCommands(): `server.proxy` remembers the user's own flags while analytics replaces them. */
function applyTraefikAccessLogCommands(s: ProxyServer, commands: PhpValue[], enabled: boolean): PhpValue[] {
  const managed = traefikAccessLogCommands(true);
  const stored = s.proxy[TRAEFIK_USER_ACCESSLOG_COMMANDS_KEY];
  const hasStored = Array.isArray(stored) || (stored !== null && typeof stored === "object");
  let userCommands: PhpValue[] = hasStored ? (Object.values(stored as object) as PhpValue[]) : [];
  const addedByCoolify = hasStored || managed.every((m) => commands.some((c) => String(c) === m));
  if (addedByCoolify) commands = commands.filter((c) => !managed.includes(c as string));
  if (enabled) {
    for (const c of commands) if (isTraefikAccessLogCommand(c) && !userCommands.includes(c)) userCommands = [...userCommands, c];
    commands = [...commands.filter((c) => !isTraefikAccessLogCommand(c)), ...managed];
    if (!hasStored || JSON.stringify(stored) !== JSON.stringify(userCommands)) s.proxy[TRAEFIK_USER_ACCESSLOG_COMMANDS_KEY] = userCommands;
  } else if (hasStored) {
    for (const c of userCommands) if (!commands.includes(c)) commands.push(c);
    delete s.proxy[TRAEFIK_USER_ACCESSLOG_COMMANDS_KEY];
  }
  return commands;
}

/** isCaddyTrafficVolume() */
function isCaddyTrafficVolume(volume: PhpValue): boolean {
  if (volume instanceof PhpArray) return phpRtrim(String(volume.get("target") ?? ""), "/") === "/traffic";
  if (typeof volume !== "string") return false;
  const parts = volume.split(":");
  return parts.length >= 2 && phpRtrim(parts[1]!, "/") === "/traffic";
}

/** updateTaggedProxyComposeList() of an untagged list (the generated configuration has no merge tags). */
function updateList(value: PhpValue | undefined, update: (list: PhpValue[]) => PhpValue[], error: string): PhpArray {
  const current = value ?? new PhpArray();
  if (!(current instanceof PhpArray)) throw new Error(error);
  return list(update(current.values()));
}

/** applyTrafficAnalyticsToProxyConfigArray() */
export function applyTrafficAnalyticsToProxyConfigArray(s: ProxyServer, config: PhpArray): PhpArray {
  const enabled = s.trafficAnalytics;
  const services = child(config, "services");
  if (proxyType(s) === "TRAEFIK") {
    const traefik = services.get("traefik") instanceof PhpArray ? child(services, "traefik") : new PhpArray();
    traefik.set("command", updateList(traefik.get("command"), (commands) => applyTraefikAccessLogCommands(s, commands, enabled), "Traefik commands must be a YAML list."));
    services.set("traefik", traefik);
    services.delete("traefik-logrotate");
    if (enabled && !s.swarm) {
      services.set(
        "traefik-logrotate",
        map([
          ["container_name", TRAEFIK_LOGROTATE_CONTAINER],
          ["image", "alpine:3.24"],
          ["restart", RESTART_MODE],
          ["network_mode", "none"],
          ["volumes", list([`${proxyPath(s)}:/traefik`])],
          ["labels", list(["coolify.managed=true"])],
          // Docker Compose interpolates `$VAR`, so every `$` is escaped as `$$`.
          ["entrypoint", list(["/bin/sh", "-c", traefikAccessLogRotationScript().replaceAll("$", "$$$$")])],
        ]),
      );
    }
  } else if (proxyType(s) === "CADDY") {
    const trafficVolume = phpRtrim(proxyPath(s), "/") + ":/traffic";
    const caddy = child(services, "caddy");
    caddy.set(
      "volumes",
      updateList(
        caddy.get("volumes"),
        (volumes) => {
          const kept = volumes.filter((v) => !isCaddyTrafficVolume(v));
          if (enabled) kept.push(trafficVolume);
          return kept;
        },
        "Caddy volumes must be a YAML list.",
      ),
    );
  }
  return config;
}

/** The destinations' networks: unique, or the default one (coolify, coolify-overlay on a swarm). */
function proxyNetworks(s: ProxyServer): string[] {
  const unique = [...new Set(s.destinationNetworks)];
  if (unique.length > 0) return unique;
  return [s.swarm ? "coolify-overlay" : "coolify"];
}

/**
 * generateDefaultProxyConfiguration(): Coolify's compose file of a Traefik or Caddy proxy, dumped as Yaml::dump($config,
 * 12, 2); null for another type. It updates `s.proxy` (the user's access log flags) as Coolify does; the caller saves
 * it (SaveProxyConfiguration).
 */
export function generateDefaultProxyConfiguration(s: ProxyServer, customCommands: string[] = []): string | null {
  const path = proxyPath(s);
  const type = proxyType(s);
  const arrayOfNetworks = new PhpArray();
  const filtered: PhpValue[] = [];
  for (const network of proxyNetworks(s)) {
    if (isDockerPredefinedNetwork(network)) continue;
    arrayOfNetworks.set(network, map([["external", true]]));
    filtered.push(network);
  }
  let config: PhpArray;
  if (type === "TRAEFIK") {
    const labels = ["traefik.enable=false", "coolify.managed=true", "coolify.proxy=true"];
    const commands: PhpValue[] = [
      "--ping=true",
      "--ping.entrypoint=http",
      "--api.dashboard=true",
      "--entrypoints.http.address=:80",
      "--entrypoints.https.address=:443",
      "--entrypoints.http.http.encodequerysemicolons=true",
      "--entryPoints.http.http2.maxConcurrentStreams=250",
      "--entrypoints.https.http.encodequerysemicolons=true",
      "--entryPoints.https.http2.maxConcurrentStreams=250",
      "--entrypoints.https.http3",
      "--providers.file.directory=/traefik/dynamic/",
      "--providers.file.watch=true",
      "--certificatesresolvers.letsencrypt.acme.httpchallenge=true",
      "--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http",
      "--certificatesresolvers.letsencrypt.acme.storage=/traefik/acme.json",
      // isDev() is false.
      "--api.insecure=false",
    ];
    const traefik = map([
      ["container_name", PROXY_CONTAINER],
      ["image", "traefik:v3.7"],
      ["restart", RESTART_MODE],
      ["extra_hosts", list(["host.docker.internal:host-gateway"])],
      ["networks", list(filtered)],
      ["ports", list(["80:80", "443:443", "443:443/udp", "8080:8080"])],
      [
        "healthcheck",
        map([
          ["test", "wget -qO- http://localhost:80/ping || exit 1"],
          ["interval", "4s"],
          ["timeout", "2s"],
          ["retries", 5],
        ]),
      ],
      ["volumes", list(["/var/run/docker.sock:/var/run/docker.sock:ro", `${path}:/traefik`])],
      ["command", list([])],
      ["labels", list(labels)],
    ]);
    if (s.swarm) {
      traefik.delete("container_name");
      traefik.delete("restart");
      traefik.delete("labels");
      commands.push("--providers.swarm.endpoint=unix:///var/run/docker.sock", "--providers.swarm.exposedbydefault=false");
      traefik.set(
        "deploy",
        map([
          ["labels", list(labels)],
          ["placement", map([["constraints", list(["node.role==manager"])]])],
        ]),
      );
    } else {
      commands.push("--providers.docker=true", "--providers.docker.exposedbydefault=false");
    }
    commands.push(...customCommands);
    traefik.set("command", list(commands));
    config = map([
      ["name", "coolify-proxy"],
      ["networks", arrayOfNetworks],
      ["services", map([["traefik", traefik]])],
    ]);
  } else if (type === "CADDY") {
    config = map([
      ["networks", arrayOfNetworks],
      [
        "services",
        map([
          [
            "caddy",
            map([
              ["container_name", PROXY_CONTAINER],
              ["image", RECOMMENDED_CADDY_PROXY_IMAGE],
              ["restart", RESTART_MODE],
              ["extra_hosts", list(["host.docker.internal:host-gateway"])],
              ["environment", list(["CADDY_DOCKER_POLLING_INTERVAL=5s", "CADDY_DOCKER_CADDYFILE_PATH=/dynamic/Caddyfile"])],
              ["networks", list(filtered)],
              ["ports", list(["80:80", "443:443", "443:443/udp"])],
              ["labels", list(["coolify.managed=true", "coolify.proxy=true"])],
              ["volumes", list(["/var/run/docker.sock:/var/run/docker.sock:ro", `${path}/dynamic:/dynamic`, `${path}/config:/config`, `${path}/data:/data`])],
            ]),
          ],
        ]),
      ],
    ]);
  } else {
    return null;
  }
  return dumpYaml(applyTrafficAnalyticsToProxyConfigArray(s, config), 12, 2);
}

/** withoutProxyComposeTags() */
function withoutTags(v: PhpValue | TaggedValue): PhpValue {
  if (v instanceof TaggedValue) return withoutTags(v.value);
  if (v instanceof PhpArray) {
    const out = new PhpArray();
    for (const [k, x] of v) out.set(k, withoutTags(x as PhpValue | TaggedValue));
    return out;
  }
  return v;
}

const hasTags = (v: PhpValue | TaggedValue): boolean => v instanceof TaggedValue || (v instanceof PhpArray && v.values().some((x) => hasTags(x as PhpValue | TaggedValue)));

/**
 * DP-323: applyTrafficAnalyticsToProxyConfiguration(): the saved proxy configuration with the traffic analytics
 * settings of `s` applied (the Traefik access log flags and log rotation sidecar, or Caddy's /traffic volume), dumped
 * as Yaml::dump($config, 12, 2). Freeploy's dumper writes no Compose merge tags (`!reset`, `!override`), so a
 * configuration that uses them is refused, unchanged, instead of being written back without them.
 */
export function applyTrafficAnalyticsToProxyConfiguration(s: ProxyServer, configuration: string): string {
  let config: PhpValue | TaggedValue;
  try {
    config = parseYamlWithCustomTags(configuration);
  } catch (e) {
    throw new ProxyError(e instanceof Error ? e.message : String(e));
  }
  if (!(config instanceof PhpArray) || config.isList()) throw new ProxyError("Proxy configuration must be a YAML mapping.");
  if (hasTags(config)) throw new ProxyError("Traffic analytics cannot update a proxy configuration that uses Compose merge tags (such as !reset or !override). Remove them, or reset the proxy configuration, then try again.");
  const services = config.get("services");
  if (!(services instanceof PhpArray)) throw new ProxyError("Proxy configuration must be a YAML mapping.");
  const name = proxyType(s) === "CADDY" ? "caddy" : "traefik";
  if (proxyType(s) === "CADDY" && !(services.get(name) instanceof PhpArray)) throw new ProxyError("Caddy volumes must be a YAML list.");
  return dumpYaml(applyTrafficAnalyticsToProxyConfigArray(s, config), 12, 2);
}

function dataGet(v: PhpValue | undefined, path: string): PhpValue | undefined {
  let cur: PhpValue | undefined = v;
  for (const seg of path.split(".")) {
    if (!(cur instanceof PhpArray) || !cur.has(seg)) return undefined;
    cur = cur.get(seg);
  }
  return cur;
}

const DEFAULT_COMMAND_PREFIXES = [
  "--ping=",
  "--api.",
  "--entrypoints.http.address=",
  "--entrypoints.https.address=",
  "--entrypoints.http.http.encodequerysemicolons=",
  "--entryPoints.http.http2.maxConcurrentStreams=",
  "--entrypoints.https.http.encodequerysemicolons=",
  "--entryPoints.https.http2.maxConcurrentStreams=",
  "--entrypoints.https.http3",
  "--providers.file.",
  "--certificatesresolvers.",
  "--providers.docker",
  "--providers.swarm",
  "--log.level=",
  "--accesslog.",
];

/** extractCustomProxyCommands(): the Traefik flags that are not Coolify's defaults. */
export function extractCustomProxyCommands(s: Pick<ProxyServer, "proxy">, existing: string): string[] {
  if (proxyType(s) !== "TRAEFIK" || existing === "") return [];
  try {
    const commands = dataGet(withoutTags(parseYamlWithCustomTags(existing)), "services.traefik.command");
    if (!(commands instanceof PhpArray) || commands.size === 0) return [];
    return commands
      .values()
      .map((c) => String(c))
      .filter((c) => !DEFAULT_COMMAND_PREFIXES.some((p) => c.startsWith(p)));
  } catch {
    return [];
  }
}

// ── GetProxyConfiguration / SaveProxyConfiguration ──────────────────────────

/** instant_remote_process() on the server. */
async function remote(deps: ProxyDeps, commands: string[], throwError = true, timeout?: number): Promise<string | null> {
  const conn = connectionOf(await loadServerSsh(deps.ssh));
  if (!conn) {
    if (!throwError) return null;
    throw new Error(SERVER_CONNECTION_MESSAGES.noPrivateKey);
  }
  return (await instantRemoteProcess(deps.ssh.fetcher, conn, commands, { throwError, ...(timeout ? { timeout } : {}) })).output;
}

/** instant_remote_process() on the proxy's server (DP-209's files use it too). */
export const proxyRemote = remote;

/** ProxyPortParser::fromConfiguration(): throws Coolify's InvalidArgumentException. */
function checkPorts(configuration: string): Map<number, string[] | null> {
  try {
    return proxyHostAddressesByPort(configuration);
  } catch (e) {
    if (e instanceof ProxyPortsInvalid) throw new ProxyError(e.message, true);
    throw e;
  }
}

/** GetProxyConfiguration::configMatchesProxyType() */
function configMatchesProxyType(type: string | null, configuration: string): boolean {
  try {
    const services = dataGet(parseYaml(configuration), "services");
    const has = (name: string) => services instanceof PhpArray && services.has(name) && services.get(name) !== null;
    if (type === "TRAEFIK") return has("traefik");
    if (type === "CADDY") return has("caddy");
    if (type === "NGINX") return has("nginx");
    return true;
  } catch {
    return true;
  }
}

/** GetProxyConfiguration::backfillFromDisk(): a configuration written before it was stored, read once. */
async function backfillFromDisk(deps: ProxyDeps, s: ProxyServer): Promise<string | null> {
  const path = proxyPath(s);
  const file = escapeshellarg(`${path}/docker-compose.yml`);
  const result = await remote(
    deps,
    [
      `mkdir -p ${path}`,
      `if [ -f ${file} ]; then`,
      `    if [ "$(stat -c %s ${file})" -gt ${MAX_CONFIGURATION_SIZE_BYTES} ]; then`,
      "        echo '__COOLIFY_PROXY_CONFIG_TOO_LARGE__'",
      "    else",
      `        head -c ${MAX_CONFIGURATION_SIZE_BYTES + 1} ${file}`,
      "    fi",
      "fi",
    ],
    false,
  );
  if (result === "__COOLIFY_PROXY_CONFIG_TOO_LARGE__" || new TextEncoder().encode(result ?? "").length > MAX_CONFIGURATION_SIZE_BYTES) throw new ProxyError(SERVER_PROXY_MESSAGES.tooLarge);
  if (!emptyText(result)) {
    checkPorts(result!);
    s.proxy.last_saved_proxy_configuration = result;
    await deps.store.saveProxy(s.proxy);
    return result;
  }
  return null;
}

/**
 * GetProxyConfiguration::handle(): the stored configuration (when it fits the proxy type), else the file on the
 * server, else Coolify's default (written to the server as Coolify writes it). "OK" for the NONE type.
 */
export async function getProxyConfiguration(deps: ProxyDeps, s: ProxyServer, forceRegenerate = false): Promise<string> {
  const type = proxyType(s);
  if (type === "NONE") return "OK";
  let configuration: string | null = null;
  if (!forceRegenerate) {
    const stored = s.proxy.last_saved_proxy_configuration;
    configuration = typeof stored === "string" ? stored : null;
    if (!emptyText(configuration) && !configMatchesProxyType(type, configuration!)) configuration = null;
    if (emptyText(configuration)) configuration = await backfillFromDisk(deps, s);
  }
  if (forceRegenerate || emptyText(configuration)) {
    const custom = !emptyText(configuration) ? extractCustomProxyCommands(s, configuration!) : [];
    const generated = generateDefaultProxyConfiguration(s, custom);
    // generateDefaultProxyConfiguration() saves what it generated (SaveProxyConfiguration::run).
    if (generated !== null) await saveProxyConfiguration(deps, s, generated);
    configuration = phpTrim(generated ?? "");
  }
  if (!configuration) throw new ProxyError(SERVER_PROXY_MESSAGES.couldNotGenerate);
  return configuration;
}

/** Carbon's now()->format('Y-m-d_H-i-s') in UTC. */
function backupStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}_${p(d.getUTCHours())}-${p(d.getUTCMinutes())}-${p(d.getUTCSeconds())}`;
}

/** SaveProxyConfiguration::handle(): the checks, the hash and text stored, then the file (and a backup) on the server. */
export async function saveProxyConfiguration(deps: ProxyDeps, s: ProxyServer, configuration: string): Promise<void> {
  checkPorts(configuration);
  if (!s.swarm) {
    const nameError = containerNameError(configuration);
    if (nameError !== null) throw new ProxyError(nameError, true);
  }
  const path = proxyPath(s);
  const encoded = base64Encode(configuration);
  const newHash = md5(encoded);
  const oldHash = s.proxy.last_saved_settings;
  const changed = truthy(oldHash) && oldHash !== newHash;
  s.proxy.last_saved_settings = newHash;
  s.proxy.last_saved_proxy_configuration = configuration;
  await deps.store.saveProxy(s.proxy);
  const backups = `${path}/backups`;
  const commands = [`mkdir -p ${path}`];
  if (changed) {
    const shortHash = String(oldHash).slice(0, 8);
    const file = `docker-compose.${backupStamp((deps.now ?? (() => new Date()))())}.${shortHash}.yml`;
    commands.push(
      `mkdir -p ${backups}`,
      `if [ -z "$(find ${backups} -maxdepth 1 -name 'docker-compose.*.${shortHash}.yml')" ]; then`,
      `    cp -f ${path}/docker-compose.yml ${backups}/${file} 2>/dev/null || true`,
      "fi",
      `find ${backups} -maxdepth 1 -name 'docker-compose.*.yml' | sort -r | tail -n +${MAX_BACKUPS + 1} | xargs -r rm -f`,
    );
  }
  commands.push(`echo '${encoded}' | base64 -d | tee ${path}/docker-compose.yml > /dev/null`);
  await remote(deps, commands);
}

/** Server::markProxyConfigurationApplied() */
async function markProxyConfigurationApplied(deps: ProxyDeps, s: ProxyServer, configuration: string): Promise<void> {
  s.proxy.last_applied_settings = md5(base64Encode(configuration));
  s.proxy.certificates_restart_required = false;
  await deps.store.saveProxy(s.proxy);
}

// ── the container's status ──────────────────────────────────────────────────

/** format_docker_command_output_to_json(): one JSON document a line; nothing when a line is not JSON. */
function dockerJsonLines(output: string): unknown[] {
  const out: unknown[] = [];
  for (const line of output.split("\n")) {
    if (line === "" || line === "0") continue;
    try {
      out.push(JSON.parse(line) as unknown);
    } catch {
      return [];
    }
  }
  return out.filter((c) => Boolean(c) && !(Array.isArray(c) && c.length === 0));
}

const at = (v: unknown, ...path: string[]): unknown => path.reduce<unknown>((cur, k) => (cur !== null && typeof cur === "object" ? (cur as Record<string, unknown>)[k] : undefined), v);

/** buildContainerStatusCommand() */
export function containerStatusCommand(s: Pick<ProxyServer, "swarm">, container: string): string {
  if (s.swarm) return remoteCommandWithTimeout("docker service ls --filter " + escapeshellarg(`name=${container}`) + " --format '{{json .}}' ");
  return remoteCommandWithTimeout("docker inspect --format '{{json .}}' " + escapeshellarg(container));
}

/** getContainerStatus(): the container's State.Status (a swarm service: running when every replica runs), else exited. */
export async function getContainerStatus(deps: ProxyDeps, s: ProxyServer, container: string): Promise<string> {
  const output = await remote(deps, [containerStatusCommand(s, container)], false, 30);
  if (!output) return "exited";
  const containers = dockerJsonLines(output);
  if (containers.length === 0) return "exited";
  if (s.swarm) {
    // (int) of each side of Replicas ("1/1"): its leading integer, else 0.
    const [active, total] = String(at(containers[0], "Replicas") ?? "").split("/").map((part) => Number(/^\s*[+-]?\d+/.exec(part)?.[0] ?? 0));
    return active === (total ?? 0) ? "running" : "starting";
  }
  const status = at(containers[0], "State", "Status");
  return typeof status === "string" ? status : "exited";
}

// ── CheckProxy ──────────────────────────────────────────────────────────────

/** CheckProxy::blockingListenerPattern() */
function blockingListenerPattern(port: number, hostAddresses: string[] | null): string | null {
  if (hostAddresses === null) return null;
  const addresses = ["0\\.0\\.0\\.0", "\\*", "\\[::\\]", "::"];
  for (const hostAddress of hostAddresses) {
    const address = hostAddress.replaceAll(".", "\\.");
    addresses.push(address, "\\[" + address + "\\]");
  }
  return "(^|[[:space:]])(" + addresses.join("|") + ")(%[^[:space:]]+)?:" + port + "([[:space:]]|$)";
}

/** CheckProxy::listenerInProcNetCommand() */
function listenerInProcNetCommand(port: number): string {
  const pattern = escapeshellarg(`^ *[0-9]+: [0-9A-F]+:${port.toString(16).toUpperCase().padStart(4, "0")} [0-9A-F]+:[0-9A-F]+ 0A `);
  return `cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | grep -qE ${pattern}`;
}

/** The indentation of the PHP literal's empty lines (kept: the script is compared byte for byte). */
const INDENT = " ".repeat(12);

/** CheckProxy::buildPortCheckScript(): prints proxy_using_port, port_free or port_conflict|… */
export function portCheckScript(port: number, proxyContainerName: string, hostAddresses: string[] | null = null): string {
  const pattern = blockingListenerPattern(port, hostAddresses);
  const filter = pattern === null ? "" : " | grep -E " + escapeshellarg(pattern);
  const dockerPortPattern = escapeshellarg(`"${port}/tcp"`);
  const socketPort = escapeshellarg(`:${port}`);
  const suffix = escapeshellarg(`:${port} `);
  const getProxyContainerId = `docker ps -a --filter name=${proxyContainerName} --format '{{.ID}}'`;
  const checkProxyPortScript = `
            CONTAINER_ID=$(${getProxyContainerId});
            if [ ! -z "$CONTAINER_ID" ]; then
                if docker inspect $CONTAINER_ID --format '{{json .NetworkSettings.Ports}}' | grep -q ${dockerPortPattern}; then
                    echo 'proxy_using_port';
                    exit 0;
                fi;
            fi;
        `;
  return `
            ${checkProxyPortScript}
${INDENT}
            # Try ss command first
            if command -v ss >/dev/null 2>&1; then
                ss_output=$(ss -Htuln state listening sport = ${socketPort} 2>/dev/null${filter});
                if [ -z "$ss_output" ]; then
                    echo 'port_free';
                    exit 0;
                fi;
                count=$(echo "$ss_output" | grep -c ${suffix});
                if [ $count -eq 0 ]; then
                    echo 'port_free';
                    exit 0;
                fi;
                echo "port_conflict|$ss_output";
                exit 0;
            fi;
${INDENT}
            # Try netstat as fallback
            if command -v netstat >/dev/null 2>&1; then
                netstat_output=$(netstat -tuln 2>/dev/null | grep ${suffix}${filter});
                if [ -z "$netstat_output" ]; then
                    echo 'port_free';
                    exit 0;
                fi;
                count=$(echo "$netstat_output" | grep -c 'LISTEN');
                if [ $count -eq 0 ]; then
                    echo 'port_free';
                    exit 0;
                fi;
                echo "port_conflict|$netstat_output";
                exit 0;
            fi;
${INDENT}
            # Final fallback without tools: the kernel socket table
            if ${listenerInProcNetCommand(port)}; then
                echo 'port_conflict|proc_net_tcp';
            else
                echo 'port_free';
            fi;
        `;
}

/** checkPortConflictsInParallel(): each port's script as its own batch; a batch that fails is no conflict. */
async function portConflicts(deps: ProxyDeps, hostAddressesByPort: Map<number, string[] | null>, proxyContainerName: string): Promise<Map<number, boolean>> {
  const conn = connectionOf(await loadServerSsh(deps.ssh));
  const ports = [...hostAddressesByPort.keys()];
  const results = await Promise.all(
    ports.map(async (port) => {
      if (!conn) return false;
      try {
        const r = await execBatch(deps.ssh.fetcher, conn, [portCheckScript(port, proxyContainerName, hostAddressesByPort.get(port) ?? null)], 10);
        return r.error === null && r.exitCode === 0 && phpTrim(r.stdout.join("\n")).startsWith("port_conflict|");
      } catch {
        return false;
      }
    }),
  );
  return new Map(ports.map((port, i) => [port, results[i]!]));
}

async function loadProxyServer(deps: ProxyDeps): Promise<ProxyServer> {
  const s = await deps.store.load();
  if (!s) throw new Error("The server is gone.");
  return s;
}

/**
 * CheckProxy::handle(): whether the proxy should be started. `fromUI`: Coolify's errors are thrown (a custom proxy,
 * a port in use) instead of answering false.
 */
export async function checkProxy(deps: ProxyDeps, fromUI = false): Promise<boolean> {
  const s = await loadProxyServer(deps);
  if (!s.functional) return false;
  if (s.buildServer) return false;
  const type = proxyType(s);
  if ((type === null || type === "NONE" || truthy(s.proxy.force_stop)) && !fromUI) return false;
  if (!isProxyShouldRun(s)) {
    if (fromUI) throw new ProxyError(SERVER_PROXY_MESSAGES.customProxy);
    return false;
  }
  const containerName = s.swarm ? "coolify-proxy_traefik" : PROXY_CONTAINER;
  const status = await getContainerStatus(deps, s, containerName);
  if (s.swarm) {
    s.proxy.status = status;
    await deps.store.saveProxy(s.proxy);
    return status !== "running";
  }
  if (status === "running") {
    s.proxy.status = "running";
    await deps.store.saveProxy(s.proxy);
    return false;
  }
  if (s.cloudflareTunnel) return false;
  let hostAddressesByPort = new Map<number, string[] | null>();
  let onlyUnchecked = false;
  try {
    if (type !== "NONE") {
      const compose = await getProxyConfiguration(deps, s);
      hostAddressesByPort = checkPorts(compose);
      onlyUnchecked = hostAddressesByPort.size === 0 && publishesOnlyUncheckedPorts(compose);
    }
  } catch {
    // Log::error('Error checking proxy: …')
    return false;
  }
  // Variable ports such as `${HTTP_PORT}:80` are only resolved by Compose on start.
  if (hostAddressesByPort.size === 0) return onlyUnchecked;
  for (const [port, conflict] of await portConflicts(deps, hostAddressesByPort, containerName)) {
    if (!conflict) continue;
    if (fromUI) throw new ProxyError(SERVER_PROXY_MESSAGES.portInUse(port));
    return false;
  }
  return true;
}

// ── the networks ────────────────────────────────────────────────────────────

/** PHP 8's loose == of two scalars (what Collection::contains() compares in getTopLevelNetworks). */
function looseEquals(a: PhpValue | undefined, b: PhpValue | undefined): boolean {
  const x = a ?? null;
  const y = b ?? null;
  if (x instanceof PhpArray || y instanceof PhpArray) {
    if (x instanceof PhpArray && y instanceof PhpArray) return x.size === y.size;
    const other = x instanceof PhpArray ? y : x;
    return other === null ? (x instanceof PhpArray ? x : (y as PhpArray)).size === 0 : other === false ? (x instanceof PhpArray ? x : (y as PhpArray)).size === 0 : false;
  }
  if (x === null || y === null) {
    const other = x === null ? y : x;
    return other === null || other === false || other === "" || other === 0;
  }
  if (typeof x === "boolean" || typeof y === "boolean") return truthy(x) === truthy(y);
  const numeric = (v: PhpValue) => typeof v === "number" || (typeof v === "string" && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v));
  if (typeof x === "string" && typeof y === "string") return numeric(x) && numeric(y) ? Number(x) === Number(y) : x === y;
  if (numeric(x as PhpValue) && numeric(y as PhpValue)) return Number(x) === Number(y);
  return String(x) === String(y);
}

/** getTopLevelNetworks() of a service: its compose file's top-level networks, those its services name, and its uuid. */
export function serviceNetworks(uuid: string, composeRaw: string | null): string[] {
  if (!composeRaw) return [];
  let yaml: PhpValue;
  try {
    yaml = parseDockerComposeYaml(composeRaw);
  } catch {
    return [uuid];
  }
  const top = dataGet(yaml, "networks");
  const topLevel = top instanceof PhpArray ? top.clone() : new PhpArray();
  const services = dataGet(yaml, "services");
  for (const service of services instanceof PhpArray ? services.values() : []) {
    const networks = dataGet(service, "networks");
    const networkMode = dataGet(service, "network_mode");
    const validMode = networkMode === "host" || (typeof networkMode === "string" && (networkMode.startsWith("service:") || networkMode.startsWith("container:")));
    if (validMode) continue;
    for (const [name, details] of networks instanceof PhpArray ? networks.entries() : []) {
      if (name === "default") continue;
      if (details instanceof PhpArray && truthy(details.get("aliases") as unknown)) continue;
      const exists = topLevel.entries().some(([key, value]) => looseEquals(value, name) || looseEquals(key, name));
      if (!exists && (typeof details === "string" || typeof details === "number")) topLevel.set(details, null);
    }
    // $topLevelNetworks->contains(fn ($value) => $value == $definedNetwork): never true of a Collection.
    topLevel.set(uuid, map([["name", uuid], ["external", true]]));
  }
  return topLevel.keys().map(String);
}

/** collectDockerNetworksByServer(): the networks of what runs (`networks`) and of everything (`allNetworks`). */
export function collectDockerNetworksByServer(s: ProxyServer, sources: NetworkSources): { networks: string[]; allNetworks: string[] } {
  const networks: string[] = [...s.destinationNetworks];
  const all: string[] = [...networks];
  for (const service of sources.services) {
    if (service.running) networks.push(...service.networks);
    all.push(...service.networks);
  }
  for (const app of sources.composeApplications) {
    if (app.running) networks.push(app.uuid);
    all.push(app.uuid);
  }
  for (const preview of sources.composePreviews) {
    if (!preview.running) continue;
    networks.push(preview.network);
    all.push(preview.network);
  }
  const usable = (values: string[]) => [...new Set(values)].filter((n) => isUsableDockerNetworkName(n));
  let n = usable(networks);
  let a = usable(all);
  if (n.length === 0) {
    n = [s.swarm ? "coolify-overlay" : "coolify"];
    a = [...n];
  }
  return { networks: n, allNetworks: a };
}

/** ensureProxyNetworksExist(): created before `docker compose up` (the compose file declares them external). */
export function ensureProxyNetworksExist(s: ProxyServer, sources: NetworkSources): string[] {
  return collectDockerNetworksByServer(s, sources).allNetworks.flatMap((network) => [
    `echo 'Ensuring network ${escapeshellarg(network)} exists...'`,
    s.swarm ? dockerNetworkEnsureCommand(network, true) : dockerProxyNetworkEnsureCommand(network),
  ]);
}

/** connectProxyToNetworks() */
export function connectProxyToNetworks(s: ProxyServer, sources: NetworkSources): string[] {
  if (s.swarm) {
    return collectDockerNetworksByServer(s, sources).networks.flatMap((network) => {
      const safe = escapeshellarg(network);
      return [dockerNetworkEnsureCommand(network, true, true), `docker network connect ${safe} coolify-proxy >/dev/null 2>&1 || true`, `echo 'Successfully connected coolify-proxy to ${safe} network.'`];
    });
  }
  return [
    `for network in $(docker inspect $(docker ps -a --filter label=coolify.managed=true --format "{{.ID}}") --format='{{range $network, $_ := .NetworkSettings.Networks}}{{println $network}}{{end}}' 2>/dev/null | sort -u); do`,
    '    if [ -z "$network" ] || [ "$network" = "bridge" ] || [ "$network" = "host" ] || [ "$network" = "none" ] || [ "$network" = "default" ]; then',
    "        continue",
    "    fi",
    '    if docker network inspect "$network" >/dev/null 2>&1; then',
    '        docker network connect "$network" coolify-proxy >/dev/null 2>&1 || true',
    "    fi",
    "done",
  ];
}

// ── StartProxy / StopProxy / RestartProxyJob / ProxyStatusChanged ───────────

/** StartProxy::startCommands(): they remove an existing proxy container only after the image pull. */
export function startCommands(s: ProxyServer, sources: NetworkSources): string[] {
  const path = proxyPath(s);
  const compose = phpRtrim(path, "/") + "/docker-compose.yml";
  if (s.swarmManager) {
    return [`mkdir -p ${path}/dynamic`, "echo 'Creating required Docker Compose file.'", "echo 'Starting coolify-proxy.'", `docker stack deploy --detach=true -c ${compose} coolify-proxy`, "echo 'Successfully started coolify-proxy.'"];
  }
  const commands = [
    `mkdir -p ${path}/dynamic`,
    `echo '${base64Encode(CADDY_BASE_CADDYFILE)}' | base64 -d | tee ${path}/dynamic/Caddyfile > /dev/null`,
    "echo 'Creating required Docker Compose file.'",
    "echo 'Pulling docker image.'",
    `${serverDockerConfigPrefix(s)}docker compose -f ${compose} pull`,
    'if docker ps -a --format "{{.Names}}" | grep -q "^coolify-proxy$"; then',
    "    echo 'Stopping and removing existing coolify-proxy.'",
    "    " + dockerStopCommand(30, "coolify-proxy", s.dockerVersion) + " 2>/dev/null || true",
    "    docker rm -f coolify-proxy 2>/dev/null || true",
    "    # Wait for container to be fully removed",
    "    for i in {1..10}; do",
    '        if ! docker ps -a --format "{{.Names}}" | grep -q "^coolify-proxy$"; then',
    "            break",
    "        fi",
    '        echo "Waiting for coolify-proxy to be removed... ($i/10)"',
    "        sleep 1",
    "    done",
    "    echo 'Successfully stopped and removed existing coolify-proxy.'",
    "fi",
  ];
  // The sidecar belongs to the Traefik compose project, so --remove-orphans of another proxy keeps it.
  if (proxyType(s) !== "TRAEFIK") commands.push(`docker rm -f ${TRAEFIK_LOGROTATE_CONTAINER} 2>/dev/null || true`);
  commands.push(...ensureProxyNetworksExist(s, sources));
  commands.push("echo 'Starting coolify-proxy.'", `docker compose -f ${compose} up -d --wait --remove-orphans`, "echo 'Successfully started coolify-proxy.'");
  commands.push(...connectProxyToNetworks(s, sources));
  return commands;
}

/**
 * StartProxy::handle() up to its remote_process: the configuration saved and applied, the status "starting", and the
 * commands to run; null when nothing starts (no proxy, a custom one, stopped on purpose, a build server — unless
 * `force`). Throws Coolify's errors.
 */
export async function prepareStartProxy(deps: ProxyDeps, force = false): Promise<string[] | null> {
  const s = await loadProxyServer(deps);
  const type = proxyType(s);
  if ((type === null || type === "NONE" || truthy(s.proxy.force_stop) || s.buildServer) && !force) return null;
  const configuration = await getProxyConfiguration(deps, s);
  if (!configuration) throw new ProxyError(SERVER_PROXY_MESSAGES.notSynced);
  checkPorts(configuration);
  s.proxy.status = "starting";
  await deps.store.saveProxy(s.proxy);
  await saveProxyConfiguration(deps, s, configuration);
  await markProxyConfigurationApplied(deps, s, configuration);
  return startCommands(s, await deps.store.networkSources());
}

/**
 * RestartProxyJob::handle() up to its remote_process: the status "restarting" (force_stop cleared), the
 * configuration saved and applied, and the commands; an error other than an invalid configuration sets the status
 * "error". Throws Coolify's errors.
 */
export async function prepareRestartProxy(deps: ProxyDeps): Promise<string[]> {
  const s = await loadProxyServer(deps);
  try {
    const configuration = await getProxyConfiguration(deps, s);
    if (!configuration) throw new ProxyError(SERVER_PROXY_MESSAGES.notSynced);
    checkPorts(configuration);
    s.proxy.status = "restarting";
    s.proxy.force_stop = false;
    await deps.store.saveProxy(s.proxy);
    await saveProxyConfiguration(deps, s, configuration);
    await markProxyConfigurationApplied(deps, s, configuration);
    return startCommands(s, await deps.store.networkSources());
  } catch (e) {
    if (!(e instanceof ProxyError && e.invalidConfiguration)) {
      const fresh = (await deps.store.load()) ?? s;
      fresh.proxy.status = "error";
      await deps.store.saveProxy(fresh.proxy);
    }
    throw e;
  }
}

/** The start's commands, as remote_process runs them: one batch; its exit code (the output is not kept). */
export async function runProxyCommands(deps: ProxyDeps, commands: string[]): Promise<number> {
  const conn = connectionOf(await loadServerSsh(deps.ssh));
  if (!conn) return 255;
  const r = await execBatch(deps.ssh.fetcher, conn, sudoCommands(conn, commands), PROXY_START_TIMEOUT_SECONDS);
  return r.exitCode;
}

/**
 * ProxyStatusChangedNotification::handle(): the status of the proxy's container; once it runs, `afterRunning` (DP-209:
 * the default redirect, maintenance pages and dynamic configuration) and `force_stop` cleared; a container left created
 * is removed.
 */
export async function proxyStatusChanged(deps: ProxyDeps, afterRunning?: () => Promise<void>): Promise<string> {
  const s = await loadProxyServer(deps);
  const status = await getContainerStatus(deps, s, PROXY_CONTAINER);
  s.proxy.status = status;
  await deps.store.saveProxy(s.proxy);
  if (status === "running") {
    if (afterRunning) await afterRunning();
    const fresh = await loadProxyServer(deps);
    fresh.proxy.force_stop = false;
    await deps.store.saveProxy(fresh.proxy);
  }
  if (status === "created") await remote(deps, [dockerRemoveCommand(PROXY_CONTAINER)]);
  return status;
}

/** StopProxy::handle(): the proxy (and its sidecars) stopped and removed; `forceStop` keeps it from starting again. */
export async function stopProxy(deps: ProxyDeps, forceStop = true, timeout = 30): Promise<void> {
  const s = await loadProxyServer(deps);
  const containerName = s.swarm ? "coolify-proxy_traefik" : PROXY_CONTAINER;
  s.proxy.status = "stopping";
  await deps.store.saveProxy(s.proxy);
  await remote(
    deps,
    [
      dockerStopCommand(timeout, containerName, s.dockerVersion) + " 2>/dev/null || true",
      `docker rm -f ${containerName} 2>/dev/null || true`,
      // The Traefik traffic analytics log rotation sidecar must not outlive the proxy.
      `docker rm -f ${TRAEFIK_LOGROTATE_CONTAINER} 2>/dev/null || true`,
      ...(s.swarm ? [] : [`docker rm -f ${PROXY_ERROR_PAGE_CONTAINER} 2>/dev/null || true`]),
      "# Wait for container to be fully removed",
      "for i in {1..10}; do",
      `    if ! docker ps -a --format "{{.Names}}" | grep -q "^${containerName}$"; then`,
      "        break",
      "    fi",
      "    sleep 1",
      "done",
    ],
    false,
  );
  s.proxy.force_stop = forceStop;
  s.proxy.status = "exited";
  await deps.store.saveProxy(s.proxy);
}

/**
 * After a validation that passed (ValidateAndInstall, ValidateAndInstallServerJob): CheckProxy::run($server, true),
 * and when the proxy should start, ensureProxyNetworksExist (instant_remote_process, errors ignored) and `dispatch`
 * (StartProxy::dispatch). Throws CheckProxy's errors; true when the start was dispatched.
 */
export async function startProxyAfterValidation(deps: ProxyDeps, dispatch: () => Promise<void>): Promise<boolean> {
  if (!(await checkProxy(deps, true))) return false;
  const s = await loadProxyServer(deps);
  // Ensure networks exist BEFORE dispatching async proxy startup.
  await remote(deps, ensureProxyNetworksExist(s, await deps.store.networkSources()), false);
  await dispatch();
  return true;
}

// ── the Workflow's proxy steps ──────────────────────────────────────────────

/**
 * What the server's Workflow runs for the proxy: "start" is StartProxy::dispatch() (after a validation), "run" the
 * remote_process of a start the request prepared (the proxy page's Start), "restart" RestartProxyJob, "stop" StopProxy.
 */
export type ProxyAction = "start" | "run" | "restart" | "stop" | "check-start";

export interface ProxySteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

/** The steps over fresh rows: each answers what the next one needs. */
export interface ProxyJobOps {
  /** StartProxy::handle(): whether something starts (errors end the job, as a failed queued action does). */
  prepareStart(): Promise<boolean>;
  /**
   * DP-233: PushServerUpdateJob::updateProxyStatus() — CheckProxy::run() over SSH, then StartProxy's preparation when it
   * says the proxy should start ("check-start").
   */
  prepareCheckStart?(): Promise<boolean>;
  /** DP-233: ContainerRestarted('coolify-proxy') to the team after that start. */
  restarted?(): Promise<void>;
  prepareRestart(): Promise<boolean>;
  run(): Promise<void>;
  stop(): Promise<void>;
  /** ProxyStatusChanged; whether CheckTraefikVersionForServerJob is dispatched after it (a Traefik proxy that runs). */
  statusChanged(): Promise<boolean | void>;
  /** DP-209: CheckTraefikVersionForServerJob. */
  traefikVersion?(): Promise<void>;
}

/** The proxy job: its preparation, the start's batch, then ProxyStatusChanged, each a step. */
export async function runProxyJob(steps: ProxySteps, ops: ProxyJobOps, action: ProxyAction): Promise<void> {
  if (action === "stop") {
    await steps.do("stop proxy", async () => {
      await ops.stop();
      return null;
    });
  } else {
    const ready =
      action === "start"
        ? await steps.do("prepare start", () => ops.prepareStart())
        : action === "check-start"
          ? await steps.do("check proxy", () => (ops.prepareCheckStart ? ops.prepareCheckStart() : Promise.resolve(false)))
          : action === "restart"
            ? await steps.do("prepare restart", () => ops.prepareRestart())
            : true;
    if (!ready) return;
    await steps.do("start proxy", async () => {
      await ops.run();
      return null;
    });
    if (action === "check-start" && ops.restarted) {
      await steps.do("proxy restarted", async () => {
        await ops.restarted!();
        return null;
      });
    }
  }
  const checkVersion = await steps.do("proxy status", async () => (await ops.statusChanged()) === true);
  if (checkVersion && ops.traefikVersion) {
    await steps.do("traefik version", async () => {
      await ops.traefikVersion!();
      return null;
    });
  }
}

/** DP-209: what the proxy's steps run besides the proxy's own actions (servers/install-sql.ts gives them). */
export interface ProxyJobHooks {
  /** ProxyStatusChanged once the proxy runs. */
  afterRunning?(deps: ProxyDeps): Promise<void>;
  /** CheckTraefikVersionForServerJob */
  traefikVersion?(deps: ProxyDeps): Promise<void>;
  /** DP-233: ContainerRestarted('coolify-proxy') after a push's restart. */
  restarted?(deps: ProxyDeps): Promise<void>;
}

/** The proxy job's steps over one server's ProxyDeps (fresh for each step). */
export function proxyJobOps(depsOf: () => Promise<ProxyDeps | null>, hooks: ProxyJobHooks = {}): ProxyJobOps {
  const withDeps = async <T>(fn: (deps: ProxyDeps) => Promise<T>, fallback: T): Promise<T> => {
    const deps = await depsOf();
    return deps ? fn(deps) : fallback;
  };
  const quietly = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch {
      // handleError(): logged by Coolify; the status says the rest.
      return false;
    }
  };
  return {
    prepareCheckStart: () =>
      withDeps(async (deps) => {
        try {
          // CheckProxy::run($this->server): false (or an error, which updateProxyStatus() swallows) starts nothing.
          if (!(await checkProxy(deps))) return false;
          return (await prepareStartProxy(deps)) !== null;
        } catch {
          return false;
        }
      }, false),
    ...(hooks.restarted ? { restarted: () => withDeps((deps) => hooks.restarted!(deps), undefined) } : {}),
    prepareStart: () =>
      withDeps(async (deps) => {
        try {
          return (await prepareStartProxy(deps)) !== null;
        } catch {
          return false;
        }
      }, false),
    prepareRestart: () => withDeps((deps) => quietly(() => prepareRestartProxy(deps)), false),
    run: () =>
      withDeps(async (deps) => {
        await quietly(async () => runProxyCommands(deps, startCommands((await deps.store.load())!, await deps.store.networkSources())));
      }, undefined),
    stop: () => withDeps(async (deps) => void (await quietly(() => stopProxy(deps))), undefined),
    statusChanged: () =>
      withDeps(async (deps) => {
        let status: string | null = null;
        await quietly(async () => {
          status = await proxyStatusChanged(deps, hooks.afterRunning ? () => hooks.afterRunning!(deps) : undefined);
        });
        // The version check is dispatched once the proxy runs, after the listener's files.
        return status === "running" && proxyType((await deps.store.load()) ?? { proxy: {} }) === "TRAEFIK";
      }, false),
    ...(hooks.traefikVersion ? { traefikVersion: () => withDeps((deps) => quietly(() => hooks.traefikVersion!(deps)).then(() => undefined), undefined) } : {}),
  };
}
