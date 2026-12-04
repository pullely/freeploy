// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/Proxy/{Show,DynamicConfigurations,CertificatesShow,Logs}.php,
// app/Livewire/Server/Navbar.php (checkProxy, startProxy, restart, stop, checkProxyStatus),
// app/Livewire/Server/Security/{Index,HostKey,TerminalAccess,Patches}.php, app/Livewire/Server/CloudflareTunnel.php,
// app/Livewire/Server/Sentinel/Logs.php, app/Livewire/Server/Transfer.php, app/Livewire/Server/Resources.php,
// app/Livewire/Server/DockerImages.php, app/Livewire/Project/Shared/GetLogs.php (canReadSingleContainer),
// app/Helpers/SshMultiplexingHelper.php (hostKeyCheckingMode), app/Models/Server.php (proxySet, definedResources,
// loadUnmanagedContainers, assertNotTransferredAway) and app/Policies/ServerPolicy.php (view, update, viewSentinel,
// viewSecurity, transfer) (Apache-2.0), modified.
//
// /v1/organizations/{org}/deploy/servers/{uuid}/… — the server pages DP-96 ports, routed here by handleServers
// (servers.ts). Each reads the server and server_settings rows the other server pages and /api/v1 (DP-88) write, and
// reuses DP-88's helpers for them (findServer, functional, setTunnel, saveSettings, the transfer checks,
// definedResources and the status accessors). Where Coolify runs a command on the server, the route answers 501
// "… needs the SSH executor, which is not available yet." after Coolify's own checks and before anything is stored;
// where Coolify runs it and carries on whatever it answers, the change is stored and the answer carries `unavailable`.
//
//   GET   /proxy                          Proxy/Show (and the proxy submenu): the proxy's type and status
//   POST  /proxy/configuration            Server\Proxy::loadProxyConfiguration — DP-305: GetProxyConfiguration over SSH
//                                         (the stored file, else the server's, else Coolify's default); none for a
//                                         member who may not update the server (501 without SSH_SESSION)
//   POST  /proxy/configuration/save       Server\Proxy::submit { configuration } — SaveProxyConfiguration (its port and
//                                         container_name checks, the hash, a backup, the file on the server)
//   POST  /proxy/configuration/reset      Server\Proxy::resetProxyConfiguration — the default configuration regenerated
//                                         (Coolify's custom Traefik commands kept) and saved
//   POST  /proxy/dynamic                  DynamicConfigurations::loadDynamicConfigurations (DP-209: over SSH; the
//                                         contents only for writers; 501 without SSH_SESSION)
//   POST  /proxy/dynamic/save             NewDynamicConfiguration::addDynamicConfiguration { fileName, value, newFile }
//   POST  /proxy/dynamic/delete           DynamicConfigurationNavbar::delete { fileName } (dots as "|")
//   POST  /proxy/certificates             Proxy/Certificates::loadTraefikCertificates — DP-303: Traefik's acme.json (or
//                                         Caddy's certificate store) over SSH, without the keys; none from a server
//                                         that is not functional; 501 without SSH_SESSION
//   POST  /proxy/logs                     GetLogs for coolify-proxy: nothing on a server that is not functional (nor for a
//                                         member who may not update it), else
//                                         over the SSH executor (DP-228; 501 without it)
//   POST  /proxy/check                    Navbar::checkProxyStatus — CheckProxy over SSH (DP-129; 501 without SSH_SESSION)
//   POST  /proxy/start                    Navbar::checkProxy, then startProxy — CheckProxy, StartProxy(force), the start's
//                                         batch and ProxyStatusChanged in the server's Workflow (DP-129; 501 without it)
//   POST  /proxy/restart                  Navbar::restart — RestartProxyJob in the server's Workflow (DP-129; 501 without it)
//   POST  /proxy/stop                     Navbar::stop — StopProxy in the server's Workflow (DP-129; 501 without it)
//   GET   /security                       Security/Index with HostKey and TerminalAccess (update: writers)
//   POST  /security/terminal              TerminalAccess::toggleTerminal
//   POST  /security/host-key/{trust,reset,check}
//   PATCH /security/host-key/mode         HostKey's four changes: Coolify's checks, then ServerConnectionCheckJob (501)
//   GET   /security/patches               Security/Patches (viewSecurity: writers): the stored check, its updates and held
//                                         updates, whether a check or a package update runs, the last update's outcome
//   POST  /security/patches/check         Patches::checkForUpdates — DP-237: a "patch-check" instance (ServerPatchCheckJob)
//   POST  /security/patches/update        updateAllPackages { all: true } / updatePackage { package } /
//                                         updateSelectedPackages { packages } — DP-237: a "packages-update" instance
//   POST  /security/patches/reboot        rebootServer — DP-237: RebootServer over SSH, the check five minutes later
//   POST  /security/patches/remove-unused removeUnusedPackages — DP-237: a "packages-update" instance
//                                         (each 501 without SSH_SESSION and SERVER_INSTALL_WORKFLOW)
//   POST  /security/patches/settings      submit { frequency, time } — DP-251: the check frequency and the time of the
//                                         automatic security updates (a changed time of switched-on updates applied first)
//   POST  /security/patches/auto-security-updates   toggleAutomaticSecurityUpdates { time } — DP-251:
//                                         ConfigureAutomaticSecurityUpdates over SSH (501 without SSH_SESSION), then stored
//   POST  /security/patches/test-email    sendTestEmail — development only in Coolify: its error toast
//   GET   /cloudflare-tunnel              CloudflareTunnel
//   POST  /cloudflare-tunnel/manual       CloudflareTunnel::manualCloudflareConfig
//   POST  /cloudflare-tunnel/automated    CloudflareTunnel::automatedCloudflareConfig { cloudflareToken, sshDomain } —
//                                         DP-318: ConfigureCloudflared's Compose file written over SSH, the rest of it
//                                         and CloudflareTunnelChanged in a "cloudflared" instance of the server's
//                                         Workflow (servers/cloudflared.ts; 501 without SSH_SESSION and the Workflow)
//   POST  /cloudflare-tunnel/api          CloudflareTunnel::apiCloudflareConfig { integrationTokenUuid, sshDomain } and,
//                                         with `conflict`, replaceDnsAndConfigure — DP-327: CloudflareTunnelService::setUp()
//                                         through the Cloudflare API (servers/cloudflare-tunnel-api.ts), then DP-318's
//                                         ConfigureCloudflared with the tunnel token Cloudflare returned; a DNS record in
//                                         the way answers 409 with the conflict to confirm
//   GET   /cloudflare-tunnel/activity/{id}  the activity monitor of that instance
//   POST  /cloudflare-tunnel/disable      CloudflareTunnel::toggleCloudflareTunnels — DP-327: a managed tunnel torn down
//                                         (tearDown()), else `docker rm -f coolify-cloudflared` over SSH
//   POST  /cloudflare-tunnel/update       CloudflareTunnel::updateCloudflareTunnel — DP-327: UpdateCloudflared, the
//                                         directory found over SSH and the rest in a "cloudflared" instance (mode update)
//   GET   /sentinel/logs                  Sentinel/Logs (viewSentinel: writers)
//   POST  /sentinel/logs                  GetLogs for coolify-sentinel: likewise (DP-228)
//   GET   /transfer                       Transfer (update: writers): the transfer's metadata
//   POST  /transfer/migrate               Transfer::migrateServer { targetUrl, targetToken }: the migrator's checks, then 501
//   GET   /resources                      Resources: definedResources() with their project, environment and status
//   POST  /resources/unmanaged            Resources::loadUnmanagedContainers: none on a server that is not functional, else 501
//   GET   /images                         DockerImages
//   POST  /images                         DockerImages::load: nothing on a server that is not functional, else the
//                                         images and the disk usage over SSH (DP-302; 501 without SSH_SESSION)
//   POST  /images/delete                  DockerImages::delete { reference } (update: writers) over SSH (DP-302)
//
// Coolify's policy: view = team member; update, viewSentinel, viewSecurity and transfer = team admin (transfer the
// owner); manageProxy = team admin. Here deploy.resource.read and deploy.resource.write, as every server page; a denial
// answers 404.
import type { Env } from "../env.js";
import type { ActorContext } from "../router.js";
import { createSqlExecutor, type SqlExecutor } from "@saas/db/hyperdrive";
import { findServerByUuid, getImageScanCacheMany, saveAutomaticSecurityUpdates, savePatchSettings, withOrg, type ApiRow, type DeployServerRow } from "@saas/db/deploy";
import {
  autoSecurityUpdatesSupported,
  PATCH_SETTINGS_MESSAGES,
  PatchSettingsError,
  submitPatchSettings,
  toggleAutomaticSecurityUpdates,
  type PatchSettingsDeps,
  type PatchSettingsServer,
} from "../servers/patch-settings.js";
import { loadServerConnection } from "../deployments/sql.js";
import { sessionFetch } from "../deployments/session-executor.js";
import { instantRemoteProcess } from "../executor.js";
import { spaceship } from "../image-scan/php.js";
import { FULL_UPGRADE_ONLY, RISK_LABELS } from "../image-scan/server-scanning.js";
import { HELD_REASON_LABELS, removeUnusedSupported } from "../servers/package-updates.js";
import { checkForUpdates, PACKAGE_ACTION_MESSAGES, rebootServer, removeUnusedPackages, runUpdate, type PackageActionAnswer, type PackageActionServer } from "../servers/package-actions.js";
import { packagesUpdateKey, packagesUpdateRunningKey, patchCheckRunningKey } from "../servers/package-update-jobs.js";
import { errorResponse, methodNotAllowed, successResponse } from "../http.js";
import { serverShow, type ServerShow } from "../servers/service.js";
import { sentinelStatus, type SentinelStatus } from "../servers/settings.js";
import { dohResolver, type HostResolver } from "../s3-storages/safe-url.js";
import { DEFAULT_CONSOLE_URL } from "./notifications.js";
import { authorizeDeploy, readJson } from "./cloud-tokens.js";
import { rowsOf } from "../api-v1/context.js";
import { rowValue } from "../api-v1/models.js";
import { sshFingerprints } from "../api-v1/handler.js";
import { definedResources, resourceStatus } from "../api-v1/servers.js";
import { findServer, functional, isBuildServer, proxyOf, saveSettings, sentinelEnabled, setTunnel, transferredAway, type Found } from "../api-v1/server-settings.js";
import { metadataOf, transferStartError } from "../api-v1/server-registries-transfer.js";
import { checkProxy, getProxyConfiguration, prepareStartProxy, proxyPath, saveProxyConfiguration } from "../servers/proxy.js";
import { deleteDynamicConfiguration, DYNAMIC_CONFIGURATION_MESSAGES, loadDynamicConfigurations, saveDynamicConfiguration } from "../servers/proxy-files.js";
import { sqlProxyDeps } from "../servers/proxy-sql.js";
import { proxyDispatcherOf } from "../servers/connection-sql.js";
import { closeServerTerminals } from "../terminal/tokens.js";
import { serverRemoteOf } from "../servers/remote.js";
import { getLogs } from "../runtime-logs/get-logs.js";
import { deleteDockerImage, DOCKER_IMAGES_MESSAGES, loadDockerImages } from "../servers/docker-images.js";
import { proxyCertificates } from "../servers/proxy-certificates.js";
import { DOCKER_LOGS_LOCAL_TIMEOUT } from "../servers/container-logs.js";
import { CLOUDFLARED_FIND_DIRECTORY, CLOUDFLARED_NO_CONFIGURATION, cloudflaredDirectoryOf, cloudflaredWriteCommands, dispatchCloudflared, isCloudflaredOf, normalizeSshDomain } from "../servers/cloudflared.js";
import {
  CLOUDFLARE_TUNNEL_MESSAGES,
  CLOUDFLARED_DETACHED_STOP,
  CLOUDFLARED_REMOVE,
  DnsRecordConflictError,
  setUpTunnel,
  tearDownTunnel,
  tunnelTokens,
  type ConfirmedConflict,
  type TunnelApiDeps,
} from "../servers/cloudflare-tunnel-api.js";
import { hostnameError } from "../servers/ip.js";
import { columnCipher } from "./cloud-tokens.js";
import { newPublicId } from "../helpers/names.js";
import type { ProviderNetwork } from "../api-v1/cloud-providers.js";
import { sysboxInstallActivity } from "../servers/sysbox-install-job.js";

/** The Cloudflare API's network (fetch and the waits between the tunnel's delete attempts); replaceable for tests. */
export const SERVER_PAGES_NETWORK: ProviderNetwork = { fetch: (input, init) => fetch(input, init), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };

export const SERVER_PAGES = ["proxy", "security", "cloudflare-tunnel", "transfer", "resources", "images"] as const;

/**
 * Freeploy's convention (needsExecutor() of applications/resources.ts), written out: this module loads inside the
 * router's import cycle, so its constants use no imported value. The texts DP-88 also answers are the same.
 */
const needsExecutor = (what: string): string => `${what} needs the SSH executor, which is not available yet.`;

export const SERVER_PAGE_MESSAGES = {
  dynamicUnavailable: needsExecutor("Reading the dynamic configurations on the server"),
  certificatesUnavailable: needsExecutor("Reading the TLS certificates on the server"),
  proxyLogsUnavailable: needsExecutor("Reading the proxy logs on the server"),
  sentinelLogsUnavailable: needsExecutor("Reading the Sentinel logs on the server"),
  /** DP-304: the SSH batch that reads a container's logs failed. */
  logsFailed: (error: string) => `Could not read the logs from the server: ${error}`,
  /** /api/v1's reset_host_key (DP-88). */
  hostKeyUnavailable: needsExecutor("Checking the server's connection with the new host key"),
  patchCheckUnavailable: needsExecutor("Checking the server for package updates"),
  packageUpdateUnavailable: needsExecutor("Updating the packages of the server"),
  rebootUnavailable: needsExecutor("Rebooting the server"),
  removeUnusedUnavailable: needsExecutor("Removing the unused packages of the server"),
  cloudflaredRemoveUnavailable: needsExecutor("Removing cloudflared from the server"),
  tunnelTeardownUnavailable: needsExecutor("Deleting the Cloudflare tunnel and removing cloudflared from the server"),
  cloudflaredUpdateUnavailable: needsExecutor("Updating cloudflared on the server"),
  cloudflaredConfigureUnavailable: needsExecutor("Configuring cloudflared on the server"),
  /** Laravel's required message of CloudflareTunnel's #[Validate] properties. */
  tunnelTokenRequired: "The cloudflare token field is required.",
  sshDomainRequired: "The ssh domain field is required.",
  unmanagedUnavailable: needsExecutor("Listing the containers on the server"),
  imagesUnavailable: needsExecutor("Reading the Docker images on the server"),
  /** /api/v1's migrate (DP-88). */
  migrateUnavailable: needsExecutor("Running the transfer checks"),
  /** The proxy's actions (DP-129): what runs them on the server. */
  proxyCheckUnavailable: needsExecutor("Checking the proxy on the server"),
  proxyStartUnavailable: needsExecutor("Starting the proxy on the server"),
  proxyRestartUnavailable: needsExecutor("Restarting the proxy"),
  proxyStopUnavailable: needsExecutor("Stopping the proxy on the server"),
  /** Freeploy's: Navbar shows the proxy's actions only when Server::proxySet(). */
  proxyNotSet: "This server has no proxy to manage: validate the server and choose a proxy type first.",
  /** Freeploy's toasts of the actions (Coolify shows its activity monitor and the status events). */
  proxyStarting: "Proxy is starting.",
  proxyRestarting: "Proxy is restarting.",
  proxyStopping: "Proxy is stopping.",
  /** DP-305: Server\Proxy's file section is there only for Traefik and Caddy. */
  proxyConfigurationUnavailable: needsExecutor("Reading the proxy configuration on the server"),
  proxyNoConfiguration: "Only a Traefik or Caddy proxy has a configuration file to edit.",
  /** Server\Proxy::submit() and resetProxyConfiguration() */
  proxyConfigurationSaved: "Proxy configuration saved.",
  proxyConfigurationReset: "Proxy configuration reset to default.",
  /** SaveProxyConfiguration::handle(string $configuration): what an empty editor sends. */
  proxyConfigurationRequired: "The configuration field is required.",
  /** HostKey::changeHostKey(): canBeValidated(). */
  transferred: "This server was transferred to another Coolify instance.",
  /** Server::assertNotTransferredAway(). */
  managedElsewhere: "This server is managed by another Coolify instance.",
  noPendingKey: "There is no new host key to trust.",
  pendingKeyChanged: "The server sent another new host key. Reload the page and compare the key again.",
  checkDisabled: "The host key check is disabled for this server. Reload the page and enable the check first.",
  localhostTransfer: "The Coolify host (localhost) cannot be transferred.",
  tunnelEnabled: "Cloudflare Tunnel enabled.",
  tunnelDisabledRestored: "Cloudflare Tunnel disabled. Manually updated the server IP address to its previous IP address.",
  tunnelDisabledActionRequired: "Cloudflare Tunnel disabled. Action required: Update the server IP address to its real IP address in the Advanced settings.",
  terminal: (enabled: boolean) => `Terminal access has been ${enabled ? "enabled" : "disabled"}.`,
} as const;

/** Runs fn in one transaction confined to the org (withOrg); replaceable for tests. */
export type ServerPagesRunner = <T>(env: Env, orgId: string, fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>;

export const runServerPagesInOrg: ServerPagesRunner = async (env, orgId, fn) => {
  const db = createSqlExecutor(env.PLATFORM_DB!);
  try {
    return await withOrg(db, orgId, fn);
  } finally {
    await db.dispose();
  }
};

/** Whether handleServers routes what follows /servers/{uuid} here. */
export function isServerPageRoute(rest: readonly string[]): boolean {
  return (SERVER_PAGES as readonly string[]).includes(rest[0] ?? "") || (rest[0] === "sentinel" && rest[1] === "logs" && rest.length === 2);
}

/** A refusal as handleError() shows it: the message as the error toast. */
class PageError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

interface Loaded {
  row: DeployServerRow;
  f: Found;
  server: ServerShow;
}

async function load(tx: SqlExecutor, uuid: string): Promise<Loaded | null> {
  const row = await findServerByUuid(tx, uuid);
  const f = row ? await findServer(tx, uuid) : null;
  return row && f ? { row, f, server: serverShow(row) } : null;
}

const setting = (f: Found, k: string): unknown => rowValue(f.settings, k);
const filled = (v: unknown): boolean => !(v === undefined || v === null || (typeof v === "string" && v.trim() === ""));

/** Server::proxySet(): a proxy type but NONE, on a functional server that is not a Swarm worker and can host resources. */
function proxySet(f: Found): boolean {
  const type = proxyOf(f).type;
  return filled(type) && type !== "NONE" && functional(f) && setting(f, "is_swarm_worker") !== true && !isBuildServer(f);
}

/**
 * The proxy as the proxy pages show it: its type and status, and (DP-305) Server\Proxy's callouts — the saved
 * configuration differs from the applied one ("Your configuration changed, please restart the proxy."), or the
 * running proxy waits for a restart for its TLS certificates (hasPendingProxyConfiguration()).
 */
function proxyState(proxy: Record<string, unknown>): { type: string | null; status: string | null; configurationChanged: boolean; restartRequired: boolean } {
  const status = typeof proxy.status === "string" ? proxy.status : null;
  const saved = proxy.last_saved_settings;
  const applied = proxy.last_applied_settings;
  const changed = filled(applied) && saved !== applied;
  const pending = status === "running" && (proxy.certificates_restart_required === true || (filled(saved) && filled(applied) && saved !== applied));
  return { type: typeof proxy.type === "string" ? proxy.type : null, status, configurationChanged: changed, restartRequired: !changed && pending };
}

/** trim() */
const phpTrimmed = (v: string): string => v.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
/** rtrim($path, '/') */
const phpRtrimSlash = (v: string): string => v.replace(/\/+$/, "");

/** Freeploy reads no SSH_HOST_KEY_CHECKING: the instance mode is Coolify's default, warn. */
const INSTANCE_HOST_KEY_MODE = "warn";

/** SshMultiplexingHelper::hostKeyCheckingMode() */
function hostKeyMode(f: Found): "warn" | "enforce" | "off" {
  if (setting(f, "is_ssh_host_key_check_disabled") === true) return "off";
  return setting(f, "is_ssh_host_key_check_enforced") === true ? "enforce" : "warn";
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Carbon's toDateTimeString() of a UTC timestamp column. */
function dateTime(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const s = v instanceof Date ? v.toISOString() : String(v);
  return s.replace("T", " ").replace(/(\.\d+)?(Z|[+-]\d\d:?\d\d)?$/, "").slice(0, 19);
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * segments: what follows /servers/{uuid} (["proxy"], ["security", "host-key", "trust"], …).
 * `runner` and `resolve` are replaceable for tests.
 */
export async function handleServerPages(
  env: Env,
  requestId: string,
  actor: ActorContext,
  orgId: string,
  uuid: string,
  segments: string[],
  request: Request,
  runner: ServerPagesRunner = runServerPagesInOrg,
  resolve: HostResolver = dohResolver,
  net: ProviderNetwork = SERVER_PAGES_NETWORK,
): Promise<Response> {
  const method = request.method;
  // DP-318: …/cloudflare-tunnel/activity/{id} names the activity in its last segment.
  const activityId = segments.length === 3 && segments[0] === "cloudflare-tunnel" && segments[1] === "activity" ? segments[2]! : null;
  const path = activityId !== null ? "cloudflare-tunnel/activity" : segments.join("/");
  const notFound = () => errorResponse("not_found", "Not found", 404, requestId);
  type Op = { write: boolean; run: (canWrite: boolean) => Promise<Response> };
  const routes: Record<string, Partial<Record<string, Op>>> = {
    proxy: { GET: { write: false, run: proxyPage } },
    "proxy/configuration": { POST: { write: false, run: (canWrite) => proxyConfiguration("load", canWrite) } },
    "proxy/configuration/save": { POST: { write: true, run: () => proxyConfiguration("save", true) } },
    "proxy/configuration/reset": { POST: { write: true, run: () => proxyConfiguration("reset", true) } },
    "proxy/dynamic": { POST: { write: false, run: (canWrite) => dynamicConfigurations("load", canWrite) } },
    "proxy/dynamic/save": { POST: { write: true, run: () => dynamicConfigurations("save", true) } },
    "proxy/dynamic/delete": { POST: { write: true, run: () => dynamicConfigurations("delete", true) } },
    "proxy/certificates": { POST: { write: false, run: certificates } },
    "proxy/logs": { POST: { write: false, run: (canWrite) => logs(SERVER_PAGE_MESSAGES.proxyLogsUnavailable, "coolify-proxy", canWrite) } },
    "proxy/check": { POST: { write: true, run: () => proxyAction("check") } },
    "proxy/start": { POST: { write: true, run: () => proxyAction("start") } },
    "proxy/restart": { POST: { write: true, run: () => proxyAction("restart") } },
    "proxy/stop": { POST: { write: true, run: () => proxyAction("stop") } },
    security: { GET: { write: true, run: securityPage } },
    "security/terminal": { POST: { write: true, run: toggleTerminal } },
    "security/host-key/trust": { POST: { write: true, run: () => hostKey("trust") } },
    "security/host-key/reset": { POST: { write: true, run: () => hostKey("reset") } },
    "security/host-key/check": { POST: { write: true, run: () => hostKey("check") } },
    "security/host-key/mode": { PATCH: { write: true, run: () => hostKey("mode") } },
    "security/patches": { GET: { write: true, run: patchesPage } },
    "security/patches/check": { POST: { write: true, run: () => packageAction("check") } },
    "security/patches/update": { POST: { write: true, run: () => packageAction("update") } },
    "security/patches/reboot": { POST: { write: true, run: () => packageAction("reboot") } },
    "security/patches/remove-unused": { POST: { write: true, run: () => packageAction("remove-unused") } },
    "security/patches/settings": { POST: { write: true, run: () => patchSettings("submit") } },
    "security/patches/auto-security-updates": { POST: { write: true, run: () => patchSettings("toggle") } },
    "security/patches/test-email": { POST: { write: true, run: patchTestEmail } },
    "cloudflare-tunnel": { GET: { write: false, run: tunnelPage } },
    "cloudflare-tunnel/manual": { POST: { write: true, run: enableTunnel } },
    "cloudflare-tunnel/disable": { POST: { write: true, run: disableTunnel } },
    "cloudflare-tunnel/automated": { POST: { write: true, run: automatedTunnel } },
    "cloudflare-tunnel/api": { POST: { write: true, run: apiTunnel } },
    "cloudflare-tunnel/activity": { GET: { write: true, run: tunnelActivity } },
    "cloudflare-tunnel/update": { POST: { write: true, run: updateTunnel } },
    "sentinel/logs": { GET: { write: true, run: sentinelLogsPage }, POST: { write: true, run: (canWrite) => logs(SERVER_PAGE_MESSAGES.sentinelLogsUnavailable, "coolify-sentinel", canWrite) } },
    transfer: { GET: { write: true, run: transferPage } },
    "transfer/migrate": { POST: { write: true, run: migrate } },
    resources: { GET: { write: false, run: resourcesPage } },
    "resources/unmanaged": { POST: { write: false, run: () => fromServer(SERVER_PAGE_MESSAGES.unmanagedUnavailable, { containers: [] }) } },
    images: { GET: { write: false, run: imagesPage }, POST: { write: false, run: () => dockerImages("load") } },
    "images/delete": { POST: { write: true, run: () => dockerImages("delete") } },
  };
  const route = routes[path];
  if (!route) return notFound();
  const op = route[method];
  if (!op) return methodNotAllowed(requestId);

  const page = <T>(fn: (l: Loaded, tx: SqlExecutor) => Promise<T>) =>
    runner(env, orgId, async (tx) => {
      const l = await load(tx, uuid);
      return l ? fn(l, tx) : null;
    });
  const ok = (data: unknown) => (data === null ? notFound() : successResponse(data, requestId));

  /** What Coolify reads from a functional server only: the empty answer it gives otherwise, else 501. */
  async function fromServer(text: string, empty: Record<string, unknown>): Promise<Response> {
    const isFunctional = await page(async (l) => functional(l.f));
    if (isFunctional === null) return notFound();
    return isFunctional ? errorResponse("unsupported", text, 501, requestId) : successResponse(empty, requestId);
  }

  /**
   * GetLogs::getLogs() of one container of the server (coolify-proxy, coolify-sentinel): a server that is not functional
   * has no logs to read, nor has a member who may not update the server (canReadSingleContainer() is false); DP-228: a
   * functional one's are `docker logs -n 100 -t` over the SSH executor (runtime-logs/get-logs.ts), 501 without it.
   * DP-304: the command is sent as executeLogCommand() sends it, without the sudo rewrite (which made the bounded
   * `(...) 2>&1 | head` command of a non-root SSH user a syntax error), with DOCKER_LOGS_LOCAL_TIMEOUT; a failed SSH
   * batch is the error toast, where every failure used to read as no logs.
   */
  async function logs(text: string, container: string, canRead: boolean): Promise<Response> {
    const read = await page(async (l, tx): Promise<{ logs: string } | "unavailable"> => {
      if (!functional(l.f) || !canRead) return { logs: "" };
      const remoteOf = serverRemoteOf(tx, orgId, env);
      const remote = remoteOf ? await remoteOf(l.row.id) : null;
      if (!remote) return "unavailable";
      const server = { uuid: l.row.uuid, name: l.row.name, functional: true, swarm: setting(l.f, "is_swarm_manager") === true || setting(l.f, "is_swarm_worker") === true };
      const run = async (_s: unknown, command: string): Promise<string> => {
        try {
          // no_sudo: the bounded command's exit code is head's, so only a failed SSH batch throws.
          return (await remote.run([command], true, DOCKER_LOGS_LOCAL_TIMEOUT, true)) ?? "";
        } catch (e) {
          throw new PageError(SERVER_PAGE_MESSAGES.logsFailed(e instanceof Error ? e.message : String(e)));
        }
      };
      return { logs: await getLogs(run, { server: server.uuid, container, sources: [], lines: 100, showTimeStamps: true }, [server]) };
    });
    if (read === null) return notFound();
    return read === "unavailable" ? errorResponse("unsupported", text, 501, requestId) : successResponse(read, requestId);
  }

  /**
   * DP-303: Certificates::loadTraefikCertificates() over the SSH executor (servers/proxy-certificates.ts): the proxy's
   * certificates, never their keys. A server that is not functional has none to read; without the executor, 501;
   * what fails on the server (or an unreadable acme.json), handleError()'s toast.
   */
  async function certificates(): Promise<Response> {
    return ok(
      await page(async (l, tx) => {
        const type = (proxyOf(l.f).type as string | undefined) ?? null;
        if (!functional(l.f)) return { certificates: [], proxyType: type };
        const remoteOf = serverRemoteOf(tx, orgId, env);
        const remote = remoteOf ? await remoteOf(l.row.id) : null;
        if (!remote) throw new PageError(SERVER_PAGE_MESSAGES.certificatesUnavailable, 501);
        try {
          const list = await proxyCertificates((commands, throwError) => remote.run(commands, throwError), type, proxyPath({ proxy: proxyOf(l.f) }));
          return { certificates: list, proxyType: type };
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
      }),
    );
  }

  async function proxyPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l) => {
        const proxy = proxyOf(l.f);
        return { server: l.server, proxy: proxyState(proxy), proxySet: proxySet(l.f), canUpdate: canWrite };
      }),
    );
  }

  /**
   * DP-305: Server\Proxy's file section (Traefik and Caddy): loadProxyConfiguration (nothing for a member who may not
   * update the server: the file can hold secrets), submit and resetProxyConfiguration, over SSH (servers/proxy.ts).
   * Saving writes the file; as in Coolify, the proxy applies it on its next restart, which the page asks for
   * (`configurationChanged`). The failures are handleError()'s toasts. Without the SSH executor, 501.
   */
  async function proxyConfiguration(action: "load" | "save" | "reset", canWrite: boolean): Promise<Response> {
    const body = action === "save" ? await readJson(request) : {};
    return ok(
      await page(async (l, tx) => {
        const type = proxyOf(l.f).type;
        if (type !== "TRAEFIK" && type !== "CADDY") throw new PageError(SERVER_PAGE_MESSAGES.proxyNoConfiguration);
        if (action === "load" && !canWrite) return { configuration: null, path: null, proxy: proxyState(proxyOf(l.f)) };
        const configuration = typeof body.configuration === "string" ? body.configuration : "";
        if (action === "save" && phpTrimmed(configuration) === "") throw new PageError(SERVER_PAGE_MESSAGES.proxyConfigurationRequired);
        const deps = await sqlProxyDeps(tx, orgId, env, rowValue(l.f.server, "id") as string | number);
        const s = deps ? await deps.store.load() : null;
        if (!deps || !s) throw new PageError(SERVER_PAGE_MESSAGES.proxyConfigurationUnavailable, 501);
        let shown: string;
        let message: string | null = null;
        try {
          if (action === "load") shown = await getProxyConfiguration(deps, s);
          else if (action === "save") {
            await saveProxyConfiguration(deps, s, configuration);
            shown = configuration;
            message = SERVER_PAGE_MESSAGES.proxyConfigurationSaved;
          } else {
            // GetProxyConfiguration::run($server, forceRegenerate: true), then SaveProxyConfiguration::run().
            shown = await getProxyConfiguration(deps, s, true);
            await saveProxyConfiguration(deps, s, shown);
            message = SERVER_PAGE_MESSAGES.proxyConfigurationReset;
          }
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
        const fresh = await deps.store.load();
        return { ...(message ? { message } : {}), configuration: shown, path: phpRtrimSlash(proxyPath(s)) + "/docker-compose.yml", proxy: proxyState(fresh?.proxy ?? {}) };
      }),
    );
  }

  /**
   * Navbar's proxy actions (manageProxy: writers), for a server whose proxy is set. CheckProxy runs here; what Coolify
   * queues (the start's batch, RestartProxyJob, StopProxy, then ProxyStatusChanged) runs in the server's Workflow. Its
   * errors answer as handleError() shows them. Without the SSH executor (or the Workflow) the action answers 501.
   */
  async function proxyAction(action: "check" | "start" | "restart" | "stop"): Promise<Response> {
    const dispatch = proxyDispatcherOf(orgId, env);
    const unavailable = { check: SERVER_PAGE_MESSAGES.proxyCheckUnavailable, start: SERVER_PAGE_MESSAGES.proxyStartUnavailable, restart: SERVER_PAGE_MESSAGES.proxyRestartUnavailable, stop: SERVER_PAGE_MESSAGES.proxyStopUnavailable }[action];
    return ok(
      await page(async (l, tx) => {
        if (!proxySet(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.proxyNotSet);
        const server = { id: rowValue(l.f.server, "id") as string | number, uuid: String(rowValue(l.f.server, "uuid")) };
        const deps = await sqlProxyDeps(tx, orgId, env, server.id);
        if (!deps || (action !== "check" && !dispatch)) throw new PageError(unavailable, 501);
        let message: string | null = null;
        try {
          if (action === "check") await checkProxy(deps, true);
          else if (action === "start") {
            // checkProxy(), then startProxy(): StartProxy::run($server, force: true); its remote_process is the Workflow's.
            await checkProxy(deps, true);
            if ((await prepareStartProxy(deps, true)) !== null) await dispatch!(server, "run");
            message = SERVER_PAGE_MESSAGES.proxyStarting;
          } else {
            await dispatch!(server, action);
            message = action === "restart" ? SERVER_PAGE_MESSAGES.proxyRestarting : SERVER_PAGE_MESSAGES.proxyStopping;
          }
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
        const fresh = await deps.store.load();
        const proxy = fresh?.proxy ?? {};
        return { ...(message ? { message } : {}), proxy: { type: (proxy.type as string | undefined) ?? null, status: (proxy.status as string | undefined) ?? null } };
      }),
    );
  }

  /**
   * DP-209: the proxy's dynamic configuration files over SSH (servers/proxy-files.ts), each as its Livewire action:
   * handleError()'s toast for what fails. Without the SSH executor, 501.
   */
  async function dynamicConfigurations(action: "load" | "save" | "delete", canWrite: boolean): Promise<Response> {
    const body = action === "load" ? {} : await readJson(request);
    return ok(
      await page(async (l, tx) => {
        const deps = await sqlProxyDeps(tx, orgId, env, rowValue(l.f.server, "id") as string | number);
        if (!deps) throw new PageError(SERVER_PAGE_MESSAGES.dynamicUnavailable, 501);
        try {
          if (action === "load") {
            const loaded = await loadDynamicConfigurations(deps, canWrite);
            return {
              files: loaded.contents.map(([key, content]) => ({ key, name: key.replaceAll("|", "."), content })),
              ...(loaded.warning ? { warning: loaded.warning } : {}),
              ...(canWrite ? { message: DYNAMIC_CONFIGURATION_MESSAGES.loaded } : {}),
              proxyType: (proxyOf(l.f).type as string | undefined) ?? null,
              canUpdate: canWrite,
            };
          }
          if (action === "save") {
            const saved = await saveDynamicConfiguration(deps, { fileName: typeof body.fileName === "string" ? body.fileName : "", value: typeof body.value === "string" ? body.value : "", newFile: body.newFile === true });
            return { message: DYNAMIC_CONFIGURATION_MESSAGES.saved, ...saved };
          }
          await deleteDynamicConfiguration(deps, typeof body.fileName === "string" ? body.fileName : "");
          return { message: DYNAMIC_CONFIGURATION_MESSAGES.deleted };
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
      }),
    );
  }

  async function securityPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l) => {
        const pending = setting(l.f, "ssh_host_key_pending");
        return {
          server: l.server,
          hostKey: {
            mode: hostKeyMode(l.f),
            instanceMode: INSTANCE_HOST_KEY_MODE,
            fingerprints: (await sshFingerprints(setting(l.f, "ssh_host_key"))) as string[],
            pendingFingerprints: (await sshFingerprints(pending)) as string[],
            pendingKeyHash: filled(pending) ? await sha256Hex(String(pending)) : null,
            source: (setting(l.f, "ssh_host_key_source") as string | null) ?? null,
            trustedAt: dateTime(setting(l.f, "ssh_host_key_trusted_at")),
            checkDisabled: setting(l.f, "is_ssh_host_key_check_disabled") === true,
            checkEnforced: setting(l.f, "is_ssh_host_key_check_enforced") === true,
          },
          terminal: { isTerminalEnabled: setting(l.f, "is_terminal_enabled") === true },
          canUpdate: canWrite,
        };
      }),
    );
  }

  /** toggleTerminal(): the setting flipped and saved (the password confirmation is not ported). */
  async function toggleTerminal(): Promise<Response> {
    const result = await page(async (l, tx) => {
      const enabled = setting(l.f, "is_terminal_enabled") !== true;
      await saveSettings(tx, l.f, { is_terminal_enabled: enabled });
      return { terminal: { isTerminalEnabled: enabled }, message: SERVER_PAGE_MESSAGES.terminal(enabled) };
    });
    // DP-192: turned off, the server's open terminals end (the terminal server's session check revokes them).
    if (result && !result.terminal.isTerminalEnabled) await closeServerTerminals(env.SSH_SESSION, uuid);
    return ok(result);
  }

  /**
   * HostKey::changeHostKey(): the server not transferred away, then the change's own checks; Coolify saves the change
   * and queues ServerConnectionCheckJob, which connects over SSH: 501 before anything is stored (as /api/v1's
   * reset_host_key, DP-88).
   */
  async function hostKey(action: "trust" | "reset" | "check" | "mode"): Promise<Response> {
    const body = await readJson(request);
    // setHostKeyCheckMode(): anything but warn or enforce changes nothing.
    if (action === "mode" && body.mode !== "warn" && body.mode !== "enforce") return (await page(async () => true)) ? successResponse({ changed: false }, requestId) : notFound();
    const found = await page(async (l) => {
      if (transferredAway(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.transferred);
      const pending = setting(l.f, "ssh_host_key_pending");
      if (action === "trust") {
        if (!filled(pending)) throw new PageError(SERVER_PAGE_MESSAGES.noPendingKey);
        if (typeof body.pendingKeyHash !== "string" || (await sha256Hex(String(pending))) !== body.pendingKeyHash) throw new PageError(SERVER_PAGE_MESSAGES.pendingKeyChanged);
      }
      if (action === "mode" && setting(l.f, "is_ssh_host_key_check_disabled") === true) throw new PageError(SERVER_PAGE_MESSAGES.checkDisabled);
      return true;
    });
    return found ? errorResponse("unsupported", SERVER_PAGE_MESSAGES.hostKeyUnavailable, 501, requestId) : notFound();
  }

  async function patchesPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l, tx) => {
        const result = asObject(setting(l.f, "patch_check_result"));
        const rawUpdates = (Array.isArray(result.updates) ? result.updates : []).filter((u): u is Record<string, unknown> => u !== null && typeof u === "object" && !Array.isArray(u));
        // render(): security updates first, then the risky ones, then by package (a stable sort).
        const rank = (u: Record<string, unknown>) => [u.security ? 0 : 1, filled(u.risk) ? 0 : 1];
        const updates = rawUpdates
          .map((u, i) => ({ u, i }))
          .sort((a, b) => {
            const [ra, rb] = [rank(a.u), rank(b.u)];
            return ra[0]! - rb[0]! || ra[1]! - rb[1]! || spaceship(String(a.u.package ?? ""), String(b.u.package ?? "")) || a.i - b.i;
          })
          .map(({ u }) => u);
        const held = (Array.isArray(result.held_updates) ? result.held_updates : [])
          .filter((u): u is Record<string, unknown> => u !== null && typeof u === "object")
          .map((u, i) => ({ u, i }))
          .sort((a, b) => spaceship(String(a.u.package ?? ""), String(b.u.package ?? "")) || a.i - b.i)
          .map(({ u }) => u);
        const packageManager = typeof result.package_manager === "string" ? result.package_manager : null;
        const serverId = String(rowValue(l.f.server, "id"));
        const cached = await getImageScanCacheMany(tx, [patchCheckRunningKey(l.row.uuid), packagesUpdateRunningKey(serverId), packagesUpdateKey(serverId)]);
        return {
          server: l.server,
          patches: {
            checkedAt: dateTime(setting(l.f, "patch_checked_at")),
            error: (setting(l.f, "patch_check_error") as string | null) ?? null,
            totalUpdates: updates.length,
            securityUpdates: typeof result.security_updates === "number" ? result.security_updates : null,
            rebootRequired: result.reboot_required === true,
            packageManager,
            frequency: (setting(l.f, "patch_check_frequency") as string | null) ?? "",
            // DP-251: syncSettings()'s automatic security updates and their time.
            autoSecurityUpdates: setting(l.f, "is_auto_security_updates_enabled") === true,
            autoSecurityUpdatesTime: (setting(l.f, "auto_security_updates_time") as string | null) ?? "03:00",
            autoSecurityUpdatesSupported: autoSecurityUpdatesSupported(packageManager),
            // DP-237: Cache::has(ServerPatchCheckJob::runningCacheKey($server)), the updates and the held updates.
            checking: cached.has(patchCheckRunningKey(l.row.uuid)),
            updates: updates.map((u) => ({
              package: String(u.package ?? ""),
              newVersion: String(u.new_version ?? ""),
              currentVersion: typeof u.current_version === "string" ? u.current_version : null,
              architecture: typeof u.architecture === "string" ? u.architecture : null,
              security: u.security === true,
              risk: typeof u.risk === "string" ? u.risk : null,
              riskLabel: typeof u.risk === "string" ? (RISK_LABELS[u.risk] ?? "") : null,
            })),
            heldUpdates: held.map((u) => ({
              package: String(u.package ?? ""),
              newVersion: String(u.new_version ?? ""),
              currentVersion: String(u.current_version ?? ""),
              reason: HELD_REASON_LABELS[String(u.held_reason ?? "")] ?? "Held",
            })),
            fullUpgradeOnly: packageManager !== null && FULL_UPGRADE_ONLY.includes(packageManager),
            riskyUpdates: updates.filter((u) => filled(u.risk)).length,
            removeUnusedSupported: removeUnusedSupported(packageManager),
            // The activity monitor: a package update that runs, and the last one's outcome.
            packagesUpdateRunning: cached.has(packagesUpdateRunningKey(serverId)),
            lastPackagesUpdate: cached.get(packagesUpdateKey(serverId)) ?? null,
          },
          canUpdate: canWrite,
        };
      }),
    );
  }

  /**
   * DP-237: the Patching page's actions — checkForUpdates, updateAllPackages / updatePackage / updateSelectedPackages
   * ({ all } / { package } / { packages }), rebootServer and removeUnusedPackages (servers/package-actions.ts): an error
   * toast as handleError() shows it, a 501 without the SSH executor and the server's Workflow; what they start runs
   * after the commit.
   */
  async function packageAction(action: "check" | "update" | "reboot" | "remove-unused"): Promise<Response> {
    const body = action === "update" ? await readJson(request) : {};
    let after: (() => Promise<void>) | null = null;
    const answer = await page(async (l, tx) => {
      const result = setting(l.f, "patch_check_result");
      const patchResult = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : null;
      const server: PackageActionServer = { id: String(rowValue(l.f.server, "id")), uuid: l.row.uuid, transferredAway: transferredAway(l.f), functional: functional(l.f), patchResult };
      let a: PackageActionAnswer;
      if (action === "check") a = await checkForUpdates(tx, orgId, env, server);
      else if (action === "reboot") a = await rebootServer(tx, orgId, env, server);
      else if (action === "remove-unused") a = await removeUnusedPackages(tx, orgId, env, server);
      else {
        const saved = (Array.isArray(patchResult?.updates) ? patchResult.updates : []).map((u) => (u && typeof u === "object" ? String((u as Record<string, unknown>).package ?? "") : ""));
        if (body.all === true) a = await runUpdate(tx, orgId, env, server, { all: true, packages: [] });
        else if (typeof body.package === "string") {
          // updatePackage(): only a package of the last check.
          if (!saved.includes(body.package)) throw new PageError(PACKAGE_ACTION_MESSAGES.noUpdate);
          a = await runUpdate(tx, orgId, env, server, { all: false, packages: [body.package] });
        } else {
          // updateSelectedPackages(): the selection, in the order of the last check.
          const selected = Array.isArray(body.packages) ? body.packages.filter((p): p is string => typeof p === "string") : [];
          const packages = saved.filter((p) => selected.includes(p));
          if (packages.length === 0) throw new PageError(PACKAGE_ACTION_MESSAGES.selectFirst);
          a = await runUpdate(tx, orgId, env, server, { all: false, packages: [...new Set(packages)] });
        }
      }
      if (a.kind === "toast") {
        if (a.type === "error") throw new PageError(a.message);
        return { message: a.message };
      }
      if (a.kind === "unavailable") {
        const text = { check: SERVER_PAGE_MESSAGES.patchCheckUnavailable, update: SERVER_PAGE_MESSAGES.packageUpdateUnavailable, reboot: SERVER_PAGE_MESSAGES.rebootUnavailable, "remove-unused": SERVER_PAGE_MESSAGES.removeUnusedUnavailable }[action];
        throw new PageError(text, 501);
      }
      after = a.after;
      // RebootServer's toast; the others show their progress on the page.
      return action === "reboot" ? { message: PACKAGE_ACTION_MESSAGES.rebootStarted } : action === "check" ? { checking: true } : { packagesUpdateRunning: true };
    });
    if (answer === null) return notFound();
    const pending = after as (() => Promise<void>) | null;
    if (pending) await pending();
    return successResponse(answer, requestId);
  }

  /**
   * DP-251: Patches::submit() and toggleAutomaticSecurityUpdates() (servers/patch-settings.ts): Coolify's checks and
   * toasts; ConfigureAutomaticSecurityUpdates' commands run over the SSH executor in the request (501 without it), and
   * nothing is stored when they fail.
   */
  async function patchSettings(action: "submit" | "toggle"): Promise<Response> {
    const body = await readJson(request);
    const answer = await page(async (l, tx) => {
      const serverId = String(rowValue(l.f.server, "id"));
      const result = asObject(setting(l.f, "patch_check_result"));
      const server: PatchSettingsServer = {
        transferredAway: transferredAway(l.f),
        frequency: (setting(l.f, "patch_check_frequency") as string | null) ?? null,
        autoSecurityUpdates: setting(l.f, "is_auto_security_updates_enabled") === true,
        time: (setting(l.f, "auto_security_updates_time") as string | null) ?? "03:00",
        packageManager: result.package_manager,
      };
      const ssh = env.SSH_SESSION;
      const deps: PatchSettingsDeps = {
        run: ssh
          ? async (commands) => {
              const connection = await loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverId);
              if (connection === null) throw new PatchSettingsError("The server has no private key.");
              await instantRemoteProcess(sessionFetch(ssh, connection.serverUuid), connection.conn, commands, { throwError: true });
            }
          : null,
        saveSettings: (frequency, time) => savePatchSettings(tx, serverId, frequency, time),
        saveAutomaticSecurityUpdates: (enabled, time) => saveAutomaticSecurityUpdates(tx, serverId, enabled, time),
      };
      try {
        if (action === "submit") return { message: await submitPatchSettings(deps, server, { frequency: body.frequency, time: body.time }) };
        const toggled = await toggleAutomaticSecurityUpdates(deps, server, { time: body.time });
        return { message: toggled.message, autoSecurityUpdates: toggled.enabled };
      } catch (e) {
        if (e instanceof PatchSettingsError) throw new PageError(e.message, e.unavailable ? 501 : 422);
        throw new PageError(e instanceof Error ? e.message : String(e));
      }
    });
    return ok(answer);
  }

  /** sendTestEmail(): only in development (isDev()), which Freeploy never is: Coolify's error toast. */
  async function patchTestEmail(): Promise<Response> {
    const found = await page(async () => true);
    if (!found) return notFound();
    throw new PageError(PATCH_SETTINGS_MESSAGES.testEmailDevOnly);
  }

  async function tunnelPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l, tx) => ({
        server: l.server,
        tunnel: {
          enabled: setting(l.f, "is_cloudflare_tunnel") === true,
          // CloudflareTunnelService::tunnelName() of a tunnel Coolify manages through the Cloudflare API.
          managedTunnelName: filled(setting(l.f, "cloudflare_tunnel_id")) ? `coolify-${l.row.uuid}` : null,
          ipPrevious: (rowValue(l.f.server, "ip_previous") as string | null) ?? null,
        },
        // DP-327: render()'s tunnelTokens (uuid and name only) and hasCloudflareTokens.
        ...(canWrite ? await tunnelTokens(tx) : { tokens: [], hasCloudflareTokens: false }),
        canUpdate: canWrite,
      })),
    );
  }

  /** DP-327: what CloudflareTunnelService reaches out with, in this request. */
  function tunnelDeps(): TunnelApiDeps {
    return {
      run: (fn) => runner(env, orgId, fn),
      orgId,
      net,
      decrypt: (tx, stored) => columnCipher(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, "integration_tokens.token").decrypt(stored),
      instance: env.ENVIRONMENT,
      newUuid: newPublicId,
      now: () => (net.now ?? (() => new Date()))(),
      sleep: (seconds) => net.sleep(seconds * 1000),
    };
  }

  /**
   * DP-327: apiCloudflareConfig() (and, with `conflict`, replaceDnsAndConfigure()): the SSH hostname normalized and
   * checked (ValidHostname), the token one of the org's Cloudflare tokens with the tunnel capability, then
   * CloudflareTunnelService::setUp() — the tunnel, its ingress and its DNS record through the Cloudflare API — and
   * ConfigureCloudflared with the tunnel token it returned (written over SSH, the rest in DP-318's Workflow). A record
   * already on the hostname answers 409 with the conflict, which the page asks the user to replace.
   */
  async function apiTunnel(): Promise<Response> {
    const body = await readJson(request);
    const tokenUuid = typeof body.integrationTokenUuid === "string" ? body.integrationTokenUuid.trim() : "";
    const hostname = normalizeSshDomain(typeof body.sshDomain === "string" ? body.sshDomain : "");
    const c = body.conflict && typeof body.conflict === "object" ? (body.conflict as Record<string, unknown>) : null;
    const confirmed: ConfirmedConflict | null = c && typeof c.recordId === "string" && typeof c.current === "string" ? { recordId: c.recordId, current: c.current } : null;
    if (c && !confirmed) throw new PageError(CLOUDFLARE_TUNNEL_MESSAGES.conflictGone);
    const ssh = env.SSH_SESSION;
    const workflow = env.SERVER_INSTALL_WORKFLOW;
    const checked = await page(async (l, tx) => {
      if (transferredAway(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.managedElsewhere);
      if (tokenUuid === "") throw new PageError(CLOUDFLARE_TUNNEL_MESSAGES.tokenRequired);
      if (hostname === "") throw new PageError(CLOUDFLARE_TUNNEL_MESSAGES.hostnameRequired);
      const invalid = hostnameError("SSH hostname", hostname);
      if (invalid) throw new PageError(invalid);
      if (!(await tunnelTokens(tx)).tokens.some((t) => t.uuid === tokenUuid)) throw new PageError(CLOUDFLARE_TUNNEL_MESSAGES.tokenNotTunnel);
      if (!ssh || !workflow) throw new PageError(SERVER_PAGE_MESSAGES.cloudflaredConfigureUnavailable, 501);
      return { id: rowValue(l.f.server, "id") as string | number, uuid: l.row.uuid, port: (rowValue(l.f.server, "port") as number | string | null) ?? 22 };
    });
    if (checked === null) return notFound();
    let tunnelToken: string;
    try {
      tunnelToken = (await setUpTunnel(tunnelDeps(), checked, tokenUuid, hostname, confirmed)).tunnelToken;
    } catch (e) {
      if (e instanceof DnsRecordConflictError) {
        // $this->dnsConflict: shown, with its Replace DNS record confirmation.
        return errorResponse("conflict", e.message, 409, requestId, { dnsConflict: { recordId: e.providerRecordId, current: e.currentValue, hostname, integrationTokenUuid: tokenUuid } });
      }
      throw new PageError(e instanceof Error ? e.message : String(e));
    }
    return ok(
      await page(async (l, tx) => {
        const connection = await loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, String(checked.id));
        if (connection === null) throw new PageError("The server has no private key.");
        try {
          await instantRemoteProcess(sessionFetch(ssh!, connection.serverUuid), connection.conn, cloudflaredWriteCommands(tunnelToken), { throwError: true });
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
        const activityId = await dispatchCloudflared(workflow as unknown as Parameters<typeof dispatchCloudflared>[0], { kind: "cloudflared", orgId, serverId: String(checked.id), serverUuid: l.row.uuid, sshDomain: hostname });
        return { activityId, sshDomain: hostname, integrationTokenUuid: tokenUuid };
      }),
    );
  }

  /**
   * DP-327: updateCloudflareTunnel() — UpdateCloudflared: the Compose file's directory found over SSH (none: Coolify's
   * message), the pull and the detached recreate in a "cloudflared" instance (mode update), the activity named.
   */
  async function updateTunnel(): Promise<Response> {
    const ssh = env.SSH_SESSION;
    const workflow = env.SERVER_INSTALL_WORKFLOW;
    return ok(
      await page(async (l, tx) => {
        if (!ssh || !workflow) throw new PageError(SERVER_PAGE_MESSAGES.cloudflaredUpdateUnavailable, 501);
        const remoteOf = serverRemoteOf(tx, orgId, env);
        const remote = remoteOf ? await remoteOf(l.row.id) : null;
        if (!remote) throw new PageError(SERVER_PAGE_MESSAGES.cloudflaredUpdateUnavailable, 501);
        let directory: string | null;
        try {
          directory = cloudflaredDirectoryOf(await remote.run([CLOUDFLARED_FIND_DIRECTORY], false));
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
        if (directory === null) throw new PageError(CLOUDFLARED_NO_CONFIGURATION);
        const activityId = await dispatchCloudflared(workflow as unknown as Parameters<typeof dispatchCloudflared>[0], {
          kind: "cloudflared",
          orgId,
          serverId: String(rowValue(l.f.server, "id")),
          serverUuid: l.row.uuid,
          sshDomain: "",
          mode: "update",
          directory,
        });
        return { activityId };
      }),
    );
  }

  /** manualCloudflareConfig(): not transferred away, then the setting saved (its updated hook forgets the host key). */
  async function enableTunnel(): Promise<Response> {
    return ok(
      await page(async (l, tx) => {
        if (transferredAway(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.managedElsewhere);
        await setTunnel(tx, l.f, true);
        return { enabled: true, message: SERVER_PAGE_MESSAGES.tunnelEnabled, level: "success", unavailable: null };
      }),
    );
  }

  /**
   * DP-318: automatedCloudflareConfig() — not transferred away, the SSH domain normalized, then ConfigureCloudflared:
   * its Compose file (with the tunnel token) written over the SSH executor now, the pull, the container's
   * replacement and CloudflareTunnelChanged's health checks in the server's Workflow, whose parameters never carry the
   * token. The answer names the activity ($this->dispatch('activityMonitor', $activity->id)).
   */
  async function automatedTunnel(): Promise<Response> {
    const body = await readJson(request);
    const token = typeof body.cloudflareToken === "string" ? body.cloudflareToken.trim() : "";
    const sshDomain = normalizeSshDomain(typeof body.sshDomain === "string" ? body.sshDomain : "");
    const ssh = env.SSH_SESSION;
    const workflow = env.SERVER_INSTALL_WORKFLOW;
    return ok(
      await page(async (l, tx) => {
        if (transferredAway(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.managedElsewhere);
        if (token === "") throw new PageError(SERVER_PAGE_MESSAGES.tunnelTokenRequired);
        if (sshDomain === "") throw new PageError(SERVER_PAGE_MESSAGES.sshDomainRequired);
        if (!ssh || !workflow) throw new PageError(SERVER_PAGE_MESSAGES.cloudflaredConfigureUnavailable, 501);
        const serverId = String(rowValue(l.f.server, "id"));
        const connection = await loadServerConnection(tx, orgId, env.DEPLOY_ENCRYPTION_KEY, serverId);
        if (connection === null) throw new PageError("The server has no private key.");
        try {
          await instantRemoteProcess(sessionFetch(ssh, connection.serverUuid), connection.conn, cloudflaredWriteCommands(token), { throwError: true });
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
        const activityId = await dispatchCloudflared(workflow as unknown as Parameters<typeof dispatchCloudflared>[0], { kind: "cloudflared", orgId, serverId, serverUuid: l.row.uuid, sshDomain });
        return { activityId, sshDomain };
      }),
    );
  }

  /** The activity monitor of a configuration of this server: its status and log, as the Sysbox installation's. */
  async function tunnelActivity(): Promise<Response> {
    const found = await page(async (l) => l.row.uuid);
    if (found === null || activityId === null || !isCloudflaredOf(found, activityId)) return notFound();
    const activity = await sysboxInstallActivity(env.SERVER_INSTALL_WORKFLOW as never, activityId);
    return activity ? successResponse({ activity }, requestId) : notFound();
  }

  /**
   * toggleCloudflareTunnels(): DP-327 — a tunnel Coolify manages is torn down (CloudflareTunnelService::tearDown():
   * cloudflared stopped detached over SSH, the DNS records released, the tunnel deleted through the Cloudflare API, its
   * ids forgotten; its warnings answered); otherwise `docker rm -f coolify-cloudflared` runs over SSH (throwError false,
   * 10 seconds). Then the setting is saved and the previous IP restored. Without the SSH executor a managed tunnel
   * answers 501 before anything changes, and a manual one is disabled with the answer saying cloudflared stays.
   */
  async function disableTunnel(): Promise<Response> {
    const state = await page(async (l, tx) => {
      if (transferredAway(l.f)) throw new PageError(SERVER_PAGE_MESSAGES.managedElsewhere);
      const managed = filled(setting(l.f, "cloudflare_tunnel_id"));
      const hasRemote = serverRemoteOf(tx, orgId, env) !== null;
      if (managed && !hasRemote) throw new PageError(SERVER_PAGE_MESSAGES.tunnelTeardownUnavailable, 501);
      return {
        id: l.row.id,
        uuid: l.row.uuid,
        managed,
        hasRemote,
        tunnelId: String(setting(l.f, "cloudflare_tunnel_id") ?? ""),
        accountId: (setting(l.f, "cloudflare_tunnel_account_id") as string | null) ?? null,
        tokenId: (setting(l.f, "cloudflare_tunnel_integration_token_id") as string | number | null) ?? null,
      };
    });
    if (state === null) return notFound();
    /** One command over SSH that may fail (remote_process / instant_remote_process with throwError false). */
    const onServer = (command: string, timeout?: number) =>
      runner(env, orgId, async (tx) => {
        const remote = await serverRemoteOf(tx, orgId, env)?.(state.id);
        try {
          await remote?.run([command], false, timeout);
        } catch {
          // throwError false: whatever it answers, the tunnel is disabled.
        }
      });
    let warnings: string[] = [];
    if (state.managed) {
      warnings = await tearDownTunnel(tunnelDeps(), { serverId: state.id, serverUuid: state.uuid, tunnelId: state.tunnelId, accountId: state.accountId, tokenId: state.tokenId }, () => onServer(CLOUDFLARED_DETACHED_STOP));
    } else if (state.hasRemote) {
      await onServer(CLOUDFLARED_REMOVE, 10);
    }
    const r = await page(async (l, tx) => {
      const restored = filled(rowValue(l.f.server, "ip_previous"));
      await setTunnel(tx, l.f, false);
      return {
        enabled: false,
        message: restored ? SERVER_PAGE_MESSAGES.tunnelDisabledRestored : SERVER_PAGE_MESSAGES.tunnelDisabledActionRequired,
        level: restored ? "success" : "warning",
        warnings,
        unavailable: state.hasRemote ? null : SERVER_PAGE_MESSAGES.cloudflaredRemoveUnavailable,
      };
    });
    return ok(r);
  }

  async function sentinelLogsPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l) => {
        const status: SentinelStatus = sentinelStatus({
          sentinel_waiting_since: rowValue(l.f.server, "sentinel_waiting_since") as string | null,
          sentinel_updated_at: rowValue(l.f.server, "sentinel_updated_at") as string | null,
          sentinel_push_interval_seconds: setting(l.f, "sentinel_push_interval_seconds") as number,
        } as never);
        return { server: l.server, sentinel: { enabled: sentinelEnabled(l.f), status }, canUpdate: canWrite };
      }),
    );
  }

  async function transferPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l) => {
        const metadata = metadataOf(l.f.server);
        const transfer = asObject(metadata.transfer);
        const migration = metadata.migration && typeof metadata.migration === "object" ? asObject(metadata.migration) : null;
        const consoleUrl = (env.DEPLOY_CONSOLE_URL || DEFAULT_CONSOLE_URL).replace(/\/+$/, "");
        const conflict = asObject(transfer.owner_marker_conflict);
        return {
          server: l.server,
          transfer: {
            // getIsLocalhostProperty(): the Coolify host (id 0), which Freeploy does not have.
            isCoolifyHost: Number(l.row.id) === 0,
            exportId: typeof transfer.export_id === "string" ? transfer.export_id : null,
            transferredAway: transferredAway(l.f),
            markerConflict: transfer.owner_marker_conflict ? { instanceUrl: typeof conflict.instance_url === "string" ? conflict.instance_url : null } : null,
            migration: migration
              ? {
                  status: typeof migration.status === "string" ? migration.status : null,
                  phase: typeof migration.phase === "string" ? migration.phase : null,
                  error: typeof migration.error === "string" ? migration.error : null,
                  targetUrl: typeof migration.target_url === "string" ? migration.target_url : null,
                  log: (Array.isArray(migration.log) ? migration.log : []).map((e) => {
                    const entry = asObject(e);
                    return { at: String(entry.at ?? ""), level: String(entry.level ?? "info"), message: String(entry.message ?? "") };
                  }),
                  checklist: (Array.isArray(migration.checklist) ? migration.checklist : []).filter((s): s is string => typeof s === "string"),
                  warnings: (Array.isArray(migration.warnings) ? migration.warnings : []).filter((s): s is string => typeof s === "string"),
                }
              : null,
            thisInstanceUrl: consoleUrl,
          },
          canUpdate: canWrite,
        };
      }),
    );
  }

  /** migrateServer(): the transfer policy, not the Coolify host, then ServerTransferMigrator::start()'s checks; its SSH and target checks need the executor (501). */
  async function migrate(): Promise<Response> {
    const body = await readJson(request);
    const found = await page(async (l) => {
      if (Number(l.row.id) === 0) throw new PageError(SERVER_PAGE_MESSAGES.localhostTransfer);
      const refused = await transferStartError({ env }, body.targetUrl, body.targetToken, l.f.server, resolve);
      if (refused) throw new PageError(refused);
      return true;
    });
    return found ? errorResponse("unsupported", SERVER_PAGE_MESSAGES.migrateUnavailable, 501, requestId) : notFound();
  }

  /** Resources::render() for the managed tab: definedResources() with what each row shows. */
  async function resourcesPage(canWrite: boolean): Promise<Response> {
    return ok(
      await page(async (l, tx) => {
        const rows = rowsOf(tx);
        const environments = new Map<string, ApiRow>((await rows("environments")).map((e) => [String(rowValue(e, "id")), e]));
        const projects = new Map<string, ApiRow>((await rows("projects")).map((p) => [String(rowValue(p, "id")), p]));
        const resources = [];
        for (const r of await definedResources(rows, l.f.server)) {
          const environment = environments.get(String(rowValue(r.row, "environment_id")));
          const project = environment ? projects.get(String(rowValue(environment, "project_id"))) : undefined;
          const resourceUuid = String(rowValue(r.row, "uuid"));
          const link = environment && project ? `/project/${String(rowValue(project, "uuid"))}/environment/${String(rowValue(environment, "uuid"))}/${r.kind}/${resourceUuid}` : null;
          resources.push({
            uuid: resourceUuid,
            name: String(rowValue(r.row, "name") ?? ""),
            type: r.type,
            status: await resourceStatus(rows, r),
            project: project ? String(rowValue(project, "name") ?? "") : null,
            environment: environment ? String(rowValue(environment, "name") ?? "") : null,
            link,
          });
        }
        return { server: l.server, resources, canUpdate: canWrite };
      }),
    );
  }

  /**
   * DP-302: DockerImages::load() and delete() over the SSH executor (servers/docker-images.ts). A server that is not
   * functional has no images to read; without the SSH executor, 501; what fails on the server, handleError()'s toast.
   */
  async function dockerImages(action: "load" | "delete"): Promise<Response> {
    const body = action === "delete" ? await readJson(request) : {};
    return ok(
      await page(async (l, tx) => {
        if (!functional(l.f)) {
          if (action === "load") return { images: [], usage: null };
          throw new PageError(DOCKER_IMAGES_MESSAGES.unknown);
        }
        const remoteOf = serverRemoteOf(tx, orgId, env);
        const remote = remoteOf ? await remoteOf(l.row.id) : null;
        if (!remote) throw new PageError(SERVER_PAGE_MESSAGES.imagesUnavailable, 501);
        const run = (commands: string[], throwError: boolean, timeout?: number) => remote.run(commands, throwError, timeout);
        try {
          if (action === "load") return await loadDockerImages(run);
          return { message: await deleteDockerImage(run, typeof body.reference === "string" ? body.reference : "") };
        } catch (e) {
          throw new PageError(e instanceof Error ? e.message : String(e));
        }
      }),
    );
  }

  async function imagesPage(canWrite: boolean): Promise<Response> {
    return ok(await page(async (l) => ({ server: l.server, canUpdate: canWrite })));
  }

  const auth = await authorizeDeploy(env, requestId, actor, orgId, op.write);
  if (!auth.ok) return auth.response;
  try {
    return await op.run(auth.canWrite);
  } catch (e) {
    if (e instanceof PageError) return errorResponse(e.status === 501 ? "unsupported" : "validation_failed", e.message, e.status, requestId);
    return errorResponse("internal_error", "Service unavailable", 503, requestId);
  }
}
