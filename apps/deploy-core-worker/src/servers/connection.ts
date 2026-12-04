// Derived from coollabsio/coolify@91b7e3e:app/Models/Server.php (validateConnection, recordHostKeyMismatch,
// canBeReEnabled, forceEnableServer, forceDisableServer, skipServer, validateOS, supportedOsFromOsRelease,
// validateDockerEngine, validateDockerCompose, validateDockerSwarm, validateDockerEngineVersion,
// dockerEngineVersionError, rememberDockerVersion, rememberComposeVersion, validateCoolifyNetwork,
// gatherServerMetadata, parseNvidiaSmiGpus, isProxyShouldRun), app/Actions/Server/{ValidateServer,
// ValidatePrerequisites}.php, app/Jobs/ValidateAndInstallServerJob.php, app/Livewire/Server/ValidateAndInstall.php,
// app/Livewire/Server/PrivateKey/Show.php (checkConnection, setPrivateKey, unreachableMessage),
// app/Livewire/Server/Show.php (refreshServerMetadata), app/Helpers/SshMultiplexingHelper.php (hostKeyCheckingMode,
// learnHostKey), bootstrap/helpers/docker.php (checkMinimumDockerEngineVersion) and bootstrap/helpers/constants.php
// (SUPPORTED_OS) (Apache-2.0), modified.
//
// What runs on a server to check its connection and to validate it (DP-126), over apps/ssh-executor. Each of
// Coolify's instant_remote_process() calls is one /exec batch here.
//
// Where it differs from Coolify:
// - The executor always refuses a host key that does not match the pinned one, also in Coolify's "warn" mode
//   (where ssh connects with a warning). A mismatch is recorded as Coolify records it: the key the server sent is
//   saved as pending, for an admin to compare and trust on the Security page. The executor reports the key it saw
//   in the same connection, so no second scan is needed; there is no notification or audit entry yet.
// - "off" connects without a pinned key and learns none, as Coolify does.
// - Coolify's validation rate limit (throttleValidation) is servers/validation-limit.ts (DP-127): the callers count
//   the attempt; a connection that works gives it back here (refundValidationAttempt). The cloud provider status
//   refreshes before a validation are not ported; nor are ServerReachabilityChanged / ServerValidated (no listeners
//   here yet).
// - DP-162: a non-root SSH user's commands run with sudo (parseCommandsByLineForSudo, in instantRemoteProcess()), but
//   `command -v docker` (no_sudo).
// - Installing the prerequisites or Docker (DP-128) is servers/install.ts: where Coolify starts an installation, the
//   validation starts the installation Workflow (ServerSsh.installer, when SERVER_INSTALL_WORKFLOW is bound) and
//   answers at once; without it the validation stops with installUnavailable (501). Starting the proxy after a
//   validation (DP-129) is servers/proxy.ts, through ServerSsh.startProxy when the server's Workflow is bound.
import type { DeployServerSshStateRow, ServerSshSettingsChanges } from "@saas/db/deploy";
import { execBatch, HOST_KEY_CHANGED_MESSAGE, instantRemoteProcess, RemoteConnectionError, remoteErrorMessage, sudoCommands, type ExecutorConn, type ExecutorFetch } from "../executor.js";
import { dockerEngineVersionFromJson, parseDockerEngineVersion } from "../helpers/docker.js";
import { dockerProxyNetworkEnsureCommand } from "../helpers/proxy.js";
import { e } from "../notifications/php.js";
import type { ValidationLimiter } from "./validation-limit.js";
import { MAX_INSTALL_TRIES, SERVER_INSTALL_MESSAGES, type InstallJob, type InstallStep } from "./install.js";

/** One server's rows, as the connection check and the validation read and write them. */
export interface ServerSshStore {
  /** The server and its settings, fresh; null when it is gone. */
  load(): Promise<ServerSshState | null>;
  saveSettings(changes: ServerSshSettingsChanges): Promise<void>;
  /** learnHostKey(): pin the key when none is pinned; false when one already is. */
  pinHostKey(key: string, source: "tofu" | "upgrade"): Promise<boolean>;
  setPendingHostKey(key: string): Promise<void>;
  saveServer(changes: { validation_logs?: string | null; is_validating?: boolean }): Promise<void>;
  mergeMetadata(metadata: Record<string, unknown>): Promise<void>;
  /** PrivateKey/Show::setPrivateKey(): the server's key. */
  setPrivateKey(privateKeyId: string | number): Promise<void>;
}

/** The server as these steps see it: its row, and its connection (null when its private key is gone). */
export interface ServerSshState {
  row: DeployServerSshStateRow;
  conn: ExecutorConn | null;
}

/** What runs a step on one server: its rows and its executor. */
export interface ServerSsh {
  store: ServerSshStore;
  fetcher: ExecutorFetch;
  /** Carbon's now(), for collected_at. */
  now?: () => Date;
  /** The org's SSH validation rate limit (DP-127): a connection that works gives its attempt back. */
  limiter?: ValidationLimiter;
  /** Starts an installation (DP-128): only when the worker has the installation Workflow (SERVER_INSTALL_WORKFLOW). */
  installer?: (job: InstallJob) => Promise<void>;
  /**
   * The proxy after a validation that passed (DP-129, servers/proxy.ts): CheckProxy::run($server, true), then — when
   * the proxy should start — ensureProxyNetworksExist and StartProxy::dispatch(). Throws CheckProxy's errors. Only
   * with the server's Workflow (SERVER_INSTALL_WORKFLOW).
   */
  startProxy?: () => Promise<void>;
}

/**
 * Freeploy (DP-308): what an unreachable server's copy adds when the SSH handshake timed out — the executor's error for
 * a server that accepts the TCP connection but never answers (DP-291). Found on prod: a 1 GB server out of memory
 * (16 MB free, no swap, load 8) did exactly that and never recovered without a reboot.
 */
export const SILENT_SERVER_HINT = "The server accepts connections but does not answer; it may be out of memory. Reboot it from your provider.";

/** The executor's handshake-deadline error (apps/ssh-executor dial(): "the SSH handshake timed out after …"). */
export const isSilentServerError = (error: string | null | undefined): boolean => typeof error === "string" && /SSH handshake timed out/i.test(error);

/** The hint after an unreachable server's error, as the copy's own markup: nothing for any other error. */
const silentServerHint = (error: string | null): string => (isSilentServerError(error) ? `<br><br>${SILENT_SERVER_HINT}` : "");

/** Copy shown to the user: Coolify's, word for word ("Coolify" reads "Freeploy" where it names the product). */
export const SERVER_CONNECTION_MESSAGES = {
  skipped: "Server skipped.",
  noPrivateKey: "The private key of this server was not found.",
  trustedKeyStillSent: "SSH host key verification failed, but the server still sends the trusted host key.",
  reachable: "Server is reachable.",
  unreachable: (error: string | null) =>
    'Server is not reachable.<br><br>Check this <a target="_blank" class="underline" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help.<br><br>Error: ' +
    e(error ?? "") +
    silentServerHint(error),
  keyUpdated: "Private key updated successfully.",
  cannotRevalidate: "This server was transferred to another Freeploy instance and cannot be revalidated here.",
  dockerNotInstalled: "Server is not usable. Docker Engine is not installed.",
  dockerNotRunning: "Server is not usable. Docker Engine is not running.",
  composeNotInstalled: "Server is not usable. Docker Compose is not installed.",
  swarmNotInitiated: "Docker Swarm is not initiated. Please join the server to a swarm before continuing.",
  swarmInitiated: "Docker Swarm is initiated.",
  validated: "Server validated.",
  detailsRefreshed: "Server details refreshed.",
  detailsFailed: "Could not collect server details. Check the application logs for the remote command output.",
  validateFirst: "Validate the server connection before fetching details.",
  /** Freeploy's: InstallPrerequisites and InstallDocker are not ported. */
  installUnavailable:
    "Installing the prerequisites or Docker Engine on the server is not available yet. Install them manually, then validate the server again.",
  /** Freeploy's: without the server's Workflow (SERVER_INSTALL_WORKFLOW) a validated server's proxy is not started. */
  proxyNotStarted: "Starting the proxy is not available yet: the proxy was not started.",
  /** ValidateAndInstall: the proxy starts after the validation (DP-129). */
  validatedProxyStarting: "Server validated, proxy is starting in a moment.",
} as const;

const DOCKER_DOCS = '<a target="_blank" class="underline" href="https://docs.docker.com/engine/install/#server">documentation</a>';
const DOCKER_DOCS_DARK = '<a target="_blank" class="text-black underline dark:text-white" href="https://docs.docker.com/engine/install/#server">documentation</a>';

/**
 * The three places Coolify validates, each with its own copy: the Validate & Install modal (ValidateAndInstall,
 * "page"), the ValidateServer action (the API's instant_validate and validate without install, "action") and
 * ValidateAndInstallServerJob (the API's validate with install, "job").
 */
export type ValidationFlow = "page" | "action" | "job";

const FLOW_MESSAGES = {
  page: {
    unreachable: (error: string | null) =>
      'Server is not reachable. Please validate your configuration and connection.<br>Check this <a target="_blank" class="text-black underline dark:text-white" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help. <br><br><div class="text-error">Error: ' +
      e(error ?? "") +
      "</div>" +
      silentServerHint(error),
    osUnsupported: `Server OS type is not supported. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
    prerequisitesMissing: (missing: string) => `Prerequisites (${missing}) are not installed. Please install them before continuing.`,
    dockerMissing: `Docker Engine is not installed. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
    prerequisitesGaveUp: (missing: string) => `Prerequisites (${missing}) could not be installed. Please install them manually before continuing.`,
    dockerGaveUp: `Docker Engine could not be installed. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
  },
  action: {
    unreachable: (error: string | null) =>
      'Server is not reachable. Please validate your configuration and connection.<br>Check this <a target="_blank" class="text-black underline dark:text-white" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help. <br><br><div class="text-error">Error: ' +
      e(error ?? "") +
      "</div>" +
      silentServerHint(error),
    osUnsupported: `Server OS type is not supported. Please install Docker manually before continuing: ${DOCKER_DOCS_DARK}.`,
    prerequisitesMissing: (missing: string) =>
      `Prerequisites (${missing}) are not installed. Please install them before continuing or use the validation with installation endpoint.`,
    dockerMissing: `Docker Engine is not installed. Please install Docker manually before continuing: ${DOCKER_DOCS_DARK}.`,
    // ValidateServer never installs.
    prerequisitesGaveUp: (missing: string) => `Prerequisites (${missing}) could not be installed. Please install them manually before continuing.`,
    dockerGaveUp: `Docker Engine could not be installed. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
  },
  job: {
    unreachable: (error: string | null) =>
      'Server is not reachable. Please validate your configuration and connection.<br>Check this <a target="_blank" class="underline" href="https://coolify.io/docs/knowledge-base/server/openssh">documentation</a> for further help. <br><br>Error: ' +
      e(error ?? "") +
      silentServerHint(error),
    osUnsupported: `Server OS type is not supported. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
    prerequisitesMissing: (missing: string) => `Prerequisites (${missing}) are not installed. Please install them before continuing.`,
    dockerMissing: `Docker Engine is not installed. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
    prerequisitesGaveUp: (missing: string) => `Prerequisites (${missing}) could not be installed after ${MAX_INSTALL_TRIES} attempts. Please install them manually before continuing.`,
    dockerGaveUp: `Docker Engine could not be installed after ${MAX_INSTALL_TRIES} attempts. Please install Docker manually before continuing: ${DOCKER_DOCS}.`,
  },
} as const;

/** SUPPORTED_OS */
export const SUPPORTED_OS = ["ubuntu debian raspbian pop", "centos fedora rhel ol rocky amzn almalinux", "sles opensuse-leap opensuse-tumbleweed", "arch", "alpine"] as const;

/** config('constants.docker.minimum_required_version') */
const MINIMUM_DOCKER_VERSION = "24.0";

/** Server::PLACEHOLDER_IPS, and blank(): isPlaceholderIp(). */
const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];
const hasPlaceholderIp = (row: DeployServerSshStateRow): boolean => String(row.ip ?? "").trim() === "" || PLACEHOLDER_IPS.includes(String(row.ip));

function metadataOf(row: { server_metadata: unknown }): Record<string, unknown> | null {
  let m = row.server_metadata;
  if (typeof m === "string") {
    try {
      m = JSON.parse(m) as unknown;
    } catch {
      return null;
    }
  }
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Record<string, unknown>) : null;
}

/** Server::isTransferredAway(). */
export function serverTransferredAway(row: { server_metadata: unknown }): boolean {
  const transfer = metadataOf(row)?.transfer;
  return Boolean(transfer && typeof transfer === "object" && (transfer as Record<string, unknown>).status === "transferred");
}

/** ServerSetting::effectiveServerRole() === BUILD */
const isBuildServer = (row: DeployServerSshStateRow): boolean =>
  row.server_role === "build" || (row.server_role !== "deployment" && row.server_role !== "both" && Boolean(row.is_build_server));
const isSwarm = (row: DeployServerSshStateRow): boolean => Boolean(row.is_swarm_manager) || Boolean(row.is_swarm_worker);

/** Server::isFunctional(). */
const isFunctional = (row: DeployServerSshStateRow): boolean =>
  Boolean(row.is_reachable) && Boolean(row.is_usable) && row.force_disabled === false && !hasPlaceholderIp(row);

/** SshMultiplexingHelper::hostKeyCheckingMode() with the instance's default, "warn". */
export function hostKeyCheckingMode(row: Pick<DeployServerSshStateRow, "is_ssh_host_key_check_disabled" | "is_ssh_host_key_check_enforced">): "warn" | "enforce" | "off" {
  if (row.is_ssh_host_key_check_disabled === true) return "off";
  return row.is_ssh_host_key_check_enforced === true ? "enforce" : "warn";
}

/** The "type base64" of each line of a host key text. */
const keyLines = (keys: string | null): string[] =>
  String(keys ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/).slice(0, 2).join(" "))
    .filter(Boolean);

export async function loadServerSsh(ssh: ServerSsh): Promise<ServerSshState> {
  const state = await ssh.store.load();
  if (!state) throw new Error("The server is gone.");
  return state;
}

/** The connection as Coolify's ssh would make it: without the pinned key when checking is off. */
export function connectionOf(state: ServerSshState): ExecutorConn | null {
  if (!state.conn) return null;
  return hostKeyCheckingMode(state.row) === "off" ? { ...state.conn, hostKey: "" } : state.conn;
}

/** instant_remote_process($commands, $server, $throwError, $no_sudo): DP-162: with sudo for a non-root SSH user. */
async function remote(ssh: ServerSsh, state: ServerSshState, commands: string[], throwError = true, noSudo = false): Promise<string | null> {
  const conn = connectionOf(state);
  if (!conn) {
    if (!throwError) return null;
    throw new Error(SERVER_CONNECTION_MESSAGES.noPrivateKey);
  }
  // DP-291: once the connection was validated, a connection that fails is never read as "no output" (a missing
  // command, Docker not installed): it throws RemoteConnectionError, which the validation reports as unreachable.
  return (await instantRemoteProcess(ssh.fetcher, conn, commands, { throwError, noSudo, connectionErrors: "throw" })).output;
}

/**
 * Server::recordHostKeyMismatch(): true when the server sends a key that is not pinned (it is saved as pending),
 * false when it still sends the pinned key or no key was seen — then it is a normal connection error.
 */
async function recordHostKeyMismatch(ssh: ServerSsh, row: DeployServerSshStateRow, seen: string | null): Promise<boolean> {
  const seenLines = keyLines(seen);
  if (!seenLines.length) return false;
  const pinned = keyLines(row.ssh_host_key);
  if (seenLines.every((line) => pinned.includes(line))) return false;
  const key = seenLines.join("\n");
  if (key === keyLines(row.ssh_host_key_pending).join("\n")) return true;
  await ssh.store.setPendingHostKey(key);
  return true;
}

export interface ConnectionResult {
  uptime: boolean;
  error: string | null;
}

/** Server::validateConnection(). */
export async function validateConnection(ssh: ServerSsh, justCheckingNewKey = false): Promise<ConnectionResult> {
  let state = await loadServerSsh(ssh);
  const row = state.row;
  // A validation enables a disabled self-hosted server again, but only when the connection works.
  const isReEnabling = row.force_disabled === true && !serverTransferredAway(row) && !hasPlaceholderIp(row);
  if (isReEnabling) {
    await ssh.store.saveSettings({ force_disabled: false });
    state = { ...state, row: { ...row, force_disabled: false } };
  }
  // skipServer()
  if (hasPlaceholderIp(state.row) || state.row.force_disabled === true) return { uptime: false, error: SERVER_CONNECTION_MESSAGES.skipped };
  const conn = connectionOf(state);
  let error: string | null = null;
  let seen: string | null = null;
  if (!conn) error = SERVER_CONNECTION_MESSAGES.noPrivateKey;
  else {
    // One attempt only: retries would repeat failed logins on a host that may not belong to the user.
    try {
      // instant_remote_process(['ls /']): DP-162: `sudo ls /` for a non-root SSH user, so sudo is checked too.
      const r = await execBatch(ssh.fetcher, conn, sudoCommands(conn, ["ls /"]));
      seen = r.hostKey;
      if (r.error !== null) error = r.error;
      else if (r.exitCode !== 0) error = remoteErrorMessage(r.stderr.join("\n"), r.exitCode);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  if (error === null) {
    // learnHostKey(): trust on first use; a usable server learns its key "after the upgrade".
    if (hostKeyCheckingMode(state.row) !== "off" && !String(state.row.ssh_host_key ?? "").trim() && seen) {
      await ssh.store.pinHostKey(keyLines(seen).join("\n"), state.row.is_usable ? "upgrade" : "tofu");
    }
    await ssh.limiter?.refund(state.row.ip);
    if (state.row.is_reachable === false) await ssh.store.saveSettings({ is_reachable: true });
    return { uptime: true, error: null };
  }
  if (isReEnabling) await ssh.store.saveSettings({ force_disabled: true });
  if (error === HOST_KEY_CHANGED_MESSAGE && !(await recordHostKeyMismatch(ssh, state.row, seen))) error = SERVER_CONNECTION_MESSAGES.trustedKeyStillSent;
  if (!justCheckingNewKey && state.row.is_reachable === true) await ssh.store.saveSettings({ is_reachable: false });
  return { uptime: false, error };
}

/**
 * DP-237: Server::serverStatus() — status() (validateConnection()'s uptime), then isFunctional() of the fresh row.
 * status()'s markResourcesAsExited() of an unreachable server is not ported.
 */
export async function serverStatus(ssh: ServerSsh): Promise<boolean> {
  if (!(await validateConnection(ssh)).uptime) return false;
  const state = await ssh.store.load();
  return state !== null && isFunctional(state.row);
}

/** Server::supportedOsFromOsRelease(): ID first, then each ID_LIKE token. */
export function supportedOsFromOsRelease(osRelease: string | null): string | false {
  const data = new Map<string, string>();
  for (const line of String(osRelease ?? "").split("\n")) {
    const item = line.trim();
    const eq = item.indexOf("=");
    const key = eq === -1 ? item : item.slice(0, eq);
    const value = (eq === -1 ? item : item.slice(eq + 1)).toLowerCase().replace(/["']/g, "");
    data.set(key, value);
  }
  const candidates = [data.get("ID") ?? "", ...String(data.get("ID_LIKE") ?? "").split(" ")].filter((c) => c !== "" && c !== "0");
  for (const candidate of candidates) {
    const supported = SUPPORTED_OS.filter((os) => os.includes(candidate));
    if (supported.length === 1) return supported[0]!;
  }
  return false;
}

/** Server::validateOS() */
export async function validateOS(ssh: ServerSsh, state: ServerSshState): Promise<string | false> {
  return supportedOsFromOsRelease(await remote(ssh, state, ["cat /etc/os-release"]));
}

/** ValidatePrerequisites: git, curl and jq. */
export async function validatePrerequisites(ssh: ServerSsh, state: ServerSshState): Promise<{ success: boolean; missing: string[] }> {
  const missing: string[] = [];
  for (const cmd of ["git", "curl", "jq"]) {
    const result = await remote(ssh, state, [`command -v ${cmd}`], false);
    if (!result || result === "0") missing.push(cmd);
  }
  return { success: missing.length === 0, missing };
}

/** Server::validateCoolifyNetwork() */
async function validateCoolifyNetwork(ssh: ServerSsh, state: ServerSshState, swarm: boolean, buildServer: boolean): Promise<void> {
  if (buildServer) return;
  await remote(ssh, state, [swarm ? "docker network create --attachable --driver overlay coolify-overlay >/dev/null 2>&1 || true" : dockerProxyNetworkEnsureCommand("coolify")], false);
}

/** Server::validateDockerEngine() */
export async function validateDockerEngine(ssh: ServerSsh, state: ServerSshState, throwError = false): Promise<boolean> {
  // no_sudo: the SSH user's own PATH finds the binary.
  if ((await remote(ssh, state, ["command -v docker"], false, true)) === null) {
    await ssh.store.saveSettings({ is_usable: false });
    if (throwError) throw new Error(SERVER_CONNECTION_MESSAGES.dockerNotInstalled);
    return false;
  }
  try {
    await remote(ssh, state, ["docker version"]);
  } catch (err) {
    // DP-291: a connection that broke is not Docker that is not running.
    if (err instanceof RemoteConnectionError) throw err;
    await ssh.store.saveSettings({ is_usable: false });
    if (throwError) throw new Error(SERVER_CONNECTION_MESSAGES.dockerNotRunning);
    return false;
  }
  await ssh.store.saveSettings({ is_usable: true });
  await validateCoolifyNetwork(ssh, state, false, isBuildServer(state.row));
  return true;
}

/** Server::validateDockerCompose() */
export async function validateDockerCompose(ssh: ServerSsh, state: ServerSshState): Promise<boolean> {
  if ((await remote(ssh, state, ["docker compose version"], false)) === null) {
    await ssh.store.saveSettings({ is_usable: false });
    return false;
  }
  await ssh.store.saveSettings({ is_usable: true });
  return true;
}

/** Server::validateDockerSwarm(): throws when the swarm is not initiated. */
async function validateDockerSwarm(ssh: ServerSsh, state: ServerSshState): Promise<boolean> {
  const raw = phpTrim(String((await remote(ssh, state, ["docker info|grep -i swarm"], false)) ?? ""));
  const colon = raw.indexOf(":");
  if (phpTrim(colon === -1 ? raw : raw.slice(colon + 1)) === "inactive") throw new Error(SERVER_CONNECTION_MESSAGES.swarmNotInitiated);
  await ssh.store.saveSettings({ is_usable: true });
  await validateCoolifyNetwork(ssh, state, true, false);
  return true;
}

/** checkMinimumDockerEngineVersion(): the version, or null when its major is below the minimum. */
export function checkMinimumDockerEngineVersion(version: string | null): string | null {
  const major = (v: string | null) => phpInt(String(v ?? "").split(".")[0] ?? "");
  return major(version) < major(MINIMUM_DOCKER_VERSION) ? null : version;
}

/** Server::validateDockerEngineVersion(): also remembers the Docker and Compose versions it read. */
export async function validateDockerEngineVersion(ssh: ServerSsh, state: ServerSshState): Promise<{ ok: boolean; dockerVersion: string | null }> {
  const dockerVersion = dockerEngineVersionFromJson(await remote(ssh, state, ["docker version --format json"], false));
  await ssh.store.saveSettings({ docker_version: parseDockerEngineVersion(dockerVersion) });
  const compose = await remote(ssh, state, ["docker compose version --short"], false);
  await ssh.store.saveSettings({ compose_version: parseDockerEngineVersion(compose) });
  if (checkMinimumDockerEngineVersion(dockerVersion) === null) {
    await ssh.store.saveSettings({ is_usable: false });
    return { ok: false, dockerVersion };
  }
  await ssh.store.saveSettings({ is_reachable: true, is_usable: true });
  return { ok: true, dockerVersion };
}

/** Server::dockerEngineVersionError(): the version could not be read, or it is too old. */
export function dockerEngineVersionError(row: Pick<DeployServerSshStateRow, "user">, dockerVersion: string | null): string {
  const required = MINIMUM_DOCKER_VERSION.split(".")[0];
  if (dockerVersion === null) {
    const command = row.user !== "root" ? "sudo docker version --format json" : "docker version --format json";
    return `Freeploy could not read the Docker Engine version. Run "${command}" on the server as the ${e(row.user)} user. It must exit without an error and print only JSON. Text from shell startup files (for example ~/.bashrc) breaks the output.`;
  }
  return `Docker Engine ${dockerVersion} is installed, but Freeploy needs version ${required} or newer. Please upgrade Docker: ${DOCKER_DOCS}.`;
}

/** Server::isProxyShouldRun() */
function isProxyShouldRun(row: DeployServerSshStateRow): boolean {
  let proxy: unknown = row.proxy;
  if (typeof proxy === "string") {
    try {
      proxy = JSON.parse(proxy) as unknown;
    } catch {
      proxy = null;
    }
  }
  const type = proxy && typeof proxy === "object" ? (proxy as Record<string, unknown>).type : null;
  return String(type ?? "").toUpperCase() !== "NONE" && !isBuildServer(row);
}

export type ValidationOutcome =
  /** `install`: the validation started (or, in the Workflow, asks for) that installation; it goes on after it. */
  | { ok: true; message: string; info: string | null; install?: InstallStep; proxyError?: string }
  | { ok: false; error: string; status: 422 | 501 };

/** Where the validation is in the installation loop (DP-128). */
export interface ValidationTries {
  /** ValidateAndInstall's number_of_tries / the job's numberOfTries: the installations so far. */
  tries?: number;
  /** In the installation Workflow: ask for the next installation instead of starting one. */
  continueInstall?: boolean;
}

/**
 * The validation chain: connection, OS, prerequisites, Docker Engine and Compose, the Docker version (or the swarm),
 * with `flow`'s copy. Every failure is saved in validation_logs, as Coolify saves it; `install` is the modal's and
 * the job's: where they install the prerequisites or Docker, this starts the installation (ssh.installer) and answers
 * with `install`, gives up after MAX_INSTALL_TRIES installations, or — without an installer — stops with
 * installUnavailable (501). Never throws for what the server answers, so that what it saved is kept.
 */
export async function validateServer(ssh: ServerSsh, flow: ValidationFlow, install: boolean, at: ValidationTries = {}): Promise<ValidationOutcome> {
  const copy = FLOW_MESSAGES[flow];
  const tries = at.tries ?? 0;
  /** validatePrerequisites() / validateDockerEngine() with $install: the next installation, or the end of the loop. */
  const installing = async (step: InstallStep, gaveUp: string): Promise<ValidationOutcome> => {
    if (tries >= MAX_INSTALL_TRIES) return await fail(gaveUp);
    const started = { ok: true, message: SERVER_INSTALL_MESSAGES.installStarted(step), info: null, install: step } as const;
    if (at.continueInstall) return started;
    if (!ssh.installer || flow === "action") return await fail(SERVER_CONNECTION_MESSAGES.installUnavailable, 501);
    // The installation's output goes to validation_logs; is_validating holds until the loop ends.
    await ssh.store.saveServer({ validation_logs: null, is_validating: true });
    await ssh.installer({ flow, step, tries });
    return started;
  };
  const fail = async (error: string, status: 422 | 501 = 422, logs: string = error): Promise<ValidationOutcome> => {
    await ssh.store.saveServer({ validation_logs: logs, ...(flow === "page" ? {} : { is_validating: false }) });
    return { ok: false, error, status };
  };
  const first = await loadServerSsh(ssh);
  if (serverTransferredAway(first.row)) {
    await ssh.store.saveServer({ validation_logs: SERVER_CONNECTION_MESSAGES.cannotRevalidate, is_validating: false });
    return { ok: false, error: SERVER_CONNECTION_MESSAGES.cannotRevalidate, status: 422 };
  }
  await ssh.store.saveServer(flow === "job" ? { is_validating: true } : { validation_logs: null });
  try {
    const { uptime, error } = await validateConnection(ssh);
    if (!uptime) return await fail(copy.unreachable(error));
    // What validateConnection() learned (the pinned key, the reachability) is what the next steps use.
    const state = await loadServerSsh(ssh);
    if (!(await validateOS(ssh, state))) return await fail(copy.osUnsupported);
    const prerequisites = await validatePrerequisites(ssh, state);
    if (!prerequisites.success) {
      if (install) return await installing("prerequisites", copy.prerequisitesGaveUp(prerequisites.missing.join(", ")));
      return await fail(copy.prerequisitesMissing(prerequisites.missing.join(", ")));
    }
    const docker = await validateDockerEngine(ssh, state);
    const compose = await validateDockerCompose(ssh, state);
    if (!docker || !compose) {
      if (install) return await installing("docker", copy.dockerGaveUp);
      return await fail(copy.dockerMissing);
    }
    if (flow === "page" && isSwarm(state.row)) {
      await validateDockerSwarm(ssh, state);
      return { ok: true, message: SERVER_CONNECTION_MESSAGES.swarmInitiated, info: null };
    }
    const version = await validateDockerEngineVersion(ssh, state);
    if (!version.ok) return await fail(dockerEngineVersionError(state.row, version.dockerVersion));
    const proxyShouldRun = flow !== "action" && isProxyShouldRun(state.row);
    // The job checks and starts the proxy before it ends the validation; what CheckProxy throws is the job's error.
    if (flow === "job" && proxyShouldRun && ssh.startProxy) await ssh.startProxy();
    if (flow !== "action") {
      await ssh.store.saveServer({ is_validating: false });
      await gatherServerMetadata(ssh);
    }
    if (!proxyShouldRun) return { ok: true, message: SERVER_CONNECTION_MESSAGES.validated, info: null };
    if (!ssh.startProxy) return { ok: true, message: SERVER_CONNECTION_MESSAGES.validated, info: SERVER_CONNECTION_MESSAGES.proxyNotStarted };
    if (flow === "job") return { ok: true, message: SERVER_CONNECTION_MESSAGES.validated, info: null };
    // The modal: its toast, then CheckProxy's error as handleError shows it.
    try {
      await ssh.startProxy();
      return { ok: true, message: SERVER_CONNECTION_MESSAGES.validatedProxyStarting, info: null };
    } catch (err) {
      return { ok: true, message: SERVER_CONNECTION_MESSAGES.validatedProxyStarting, info: null, proxyError: err instanceof Error ? err.message : String(err) };
    }
  } catch (err) {
    // DP-291: the connection broke after it was validated (a timed-out handshake, the executor gone): the server is
    // unreachable, not without Docker — nothing is installed, and the reason is saved as an unreachable server's.
    if (err instanceof RemoteConnectionError) return await fail(copy.unreachable(err.message));
    const message = err instanceof Error ? err.message : String(err);
    // The job saves what went wrong; the modal and the action show it (handleError, or the job's failure).
    if (flow === "job") return await fail(message, 422, "An error occurred during validation: " + e(message));
    return { ok: false, error: message, status: 422 };
  }
}

/** PrivateKey/Show::checkConnection() */
export async function checkConnection(ssh: ServerSsh): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const { uptime, error } = await validateConnection(ssh);
  return uptime ? { ok: true, message: SERVER_CONNECTION_MESSAGES.reachable } : { ok: false, error: SERVER_CONNECTION_MESSAGES.unreachable(error) };
}

/**
 * PrivateKey/Show::setPrivateKey() after its checks: the new key is stored and the connection checked with it;
 * when that fails, the old key comes back (Coolify's transaction rolls back) and the connection is checked again.
 */
export async function switchPrivateKey(ssh: ServerSsh, previousKeyId: string | number, newKeyId: string | number): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  await ssh.store.setPrivateKey(newKeyId);
  const { uptime, error } = await validateConnection(ssh, true);
  if (uptime) return { ok: true, message: SERVER_CONNECTION_MESSAGES.keyUpdated };
  await ssh.store.setPrivateKey(previousKeyId);
  await validateConnection(ssh);
  return { ok: false, error: SERVER_CONNECTION_MESSAGES.unreachable(error) };
}

/** Server::parseNvidiaSmiGpus(): the name is the last column because it can contain commas. */
export function parseNvidiaSmiGpus(lines: string[]): Array<{ index: string; uuid: string; memory_mb: number; name: string }> {
  const gpus: Array<{ index: string; uuid: string; memory_mb: number; name: string }> = [];
  for (const line of lines) {
    const parts = line.split(",");
    const columns = (parts.length > 4 ? [...parts.slice(0, 3), parts.slice(3).join(",")] : parts).map((c) => phpTrim(c));
    if (columns.length !== 4 || !/^\d+$/.test(columns[0]!)) continue;
    const [index, uuid, memory, name] = columns as [string, string, string, string];
    gpus.push({ index, uuid, memory_mb: phpInt(memory), name });
  }
  return gpus;
}

const METADATA_COMMAND =
  `echo "---PRETTY_NAME---" && grep PRETTY_NAME /etc/os-release | cut -d= -f2 | tr -d '"' && echo "---ARCH---" && uname -m && echo "---KERNEL---" && uname -r && echo "---CPUS---" && nproc && echo "---MEMORY---" && free -b | awk '/Mem:/{print $2}' && echo "---UPTIME_SINCE---" && uptime -s && echo "---DOCKER---" && (docker version --format '{{.Server.Version}}' 2>/dev/null || true) && echo "---COMPOSE---" && (docker compose version --short 2>/dev/null || true) && echo "---GPUS---" && (nvidia-smi --query-gpu=index,uuid,memory.total,name --format=csv,noheader,nounits 2>/dev/null || true) && echo "---NVIDIA_TOOLKIT---" && (command -v nvidia-container-runtime-hook nvidia-ctk 2>/dev/null || true)`;

/** Carbon's toIso8601String() in UTC. */
const iso8601 = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "+00:00");

/** Server::gatherServerMetadata(): the details, merged into server_metadata; null when they could not be read. */
export async function gatherServerMetadata(ssh: ServerSsh): Promise<Record<string, unknown> | null> {
  const state = await ssh.store.load();
  if (!state || !isFunctional(state.row)) return null;
  try {
    const output = await remote(ssh, state, [METADATA_COMMAND], false);
    if (!output || output === "0") return null;
    const sections: Record<string, string> = {};
    const sectionLines: Record<string, string[]> = {};
    let current: string | null = null;
    for (const raw of phpTrim(output).split("\n")) {
      const line = phpTrim(raw);
      const m = /^---(\w+)---$/.exec(line);
      if (m) current = m[1]!;
      else if (current) {
        sections[current] = line;
        if (line !== "") (sectionLines[current] ??= []).push(line);
      }
    }
    const metadata: Record<string, unknown> = {
      os: sections.PRETTY_NAME ?? "Unknown",
      arch: sections.ARCH ?? "Unknown",
      kernel: sections.KERNEL ?? "Unknown",
      cpus: phpInt(sections.CPUS ?? "0"),
      memory_bytes: phpInt(sections.MEMORY ?? "0"),
      uptime_since: sections.UPTIME_SINCE ?? null,
      gpus: parseNvidiaSmiGpus(sectionLines.GPUS ?? []),
      nvidia_container_toolkit: (sectionLines.NVIDIA_TOOLKIT ?? []).length > 0,
      collected_at: iso8601((ssh.now ?? (() => new Date()))()),
    };
    await ssh.store.mergeMetadata(metadata);
    try {
      const docker = parseDockerEngineVersion(sections.DOCKER ?? null);
      if (docker !== null) await ssh.store.saveSettings({ docker_version: docker });
      const compose = parseDockerEngineVersion(sections.COMPOSE ?? null);
      if (compose !== null) await ssh.store.saveSettings({ compose_version: compose });
    } catch {
      // Coolify logs and goes on.
    }
    return metadata;
  } catch {
    return null;
  }
}

/** Show::refreshServerMetadata() without a cloud provider refresh. */
export async function refreshMetadata(ssh: ServerSsh): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const state = await loadServerSsh(ssh);
  if (!isFunctional(state.row)) return { ok: false, error: SERVER_CONNECTION_MESSAGES.validateFirst };
  if (!(await gatherServerMetadata(ssh))) return { ok: false, error: SERVER_CONNECTION_MESSAGES.detailsFailed };
  // The details were read over a working connection: its attempt of the rate limit comes back (DP-127).
  await ssh.limiter?.refund(state.row.ip);
  return { ok: true, message: SERVER_CONNECTION_MESSAGES.detailsRefreshed };
}

/** PHP's trim() character list. */
function phpTrim(s: string): string {
  return s.replace(/^[ \t\n\r\0\x0B]+|[ \t\n\r\0\x0B]+$/g, "");
}

/** PHP's (int) cast of a string: its leading integer, else 0. */
function phpInt(s: string): number {
  const m = /^[ \t\n\r\v\f]*([+-]?\d+)/.exec(s);
  return m ? Number(m[1]) : 0;
}
