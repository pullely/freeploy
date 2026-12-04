// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{StartSentinel,StopSentinel}.php, app/Models/ServerSetting.php
// (generateSentinelToken, ensureValidSentinelToken, ensureSentinelUrl, generateSentinelUrl, instanceSentinelUrl),
// app/Models/Server.php (proxyPath, isTrafficAnalyticsEnabled, hasTrafficAnalyticsProxy, supportsTrafficAnalytics,
// sentinelHeartbeat, waitBeforeDoingSshCheck, isSentinelLive), app/Enums/TrafficIpMode.php (forServer),
// app/Jobs/CheckAndStartSentinelJob.php (isStalled, the container's state) and upstream.json (sentinel.version)
// (Apache-2.0), modified.
//
// DP-178: Sentinel — the coolify-sentinel container Coolify runs on each server, which pushes the server's containers
// to /api/v1/sentinel/push and keeps the metrics the charts read. Pure: the commands StartSentinel and StopSentinel
// run, the push endpoint a server is given, and the Sentinel token.
//
// The token. Coolify's is encrypt(json_encode(['server_uuid' => …])) with its APP_KEY, so the push endpoint learns the
// server from the token before it compares it with the stored one. Freeploy's is the same idea: the JSON sealed with
// AES-GCM under a key derived from DEPLOY_ENCRYPTION_KEY, in base64 (the token pattern's alphabet). A token Freeploy
// generated before DP-178 (32 random bytes) names no server; StartSentinel replaces it (Freeploy's: such a token could
// never be accepted), as ensureValidSentinelToken() replaces one that does not decrypt.
//
// The push endpoint. Coolify gives Sentinel its instance URL (ensureSentinelUrl()); Sentinel appends
// /api/v1/sentinel/push. Freeploy's public entry is api-edge, on the API hostname infra/terraform/cloudflare-domain
// attaches beside the console's (api-stage.<domain> for stage.<domain>, api.<domain> for app.<domain>, the rule the
// console's edgeBase() uses for the webhook URLs it shows): derived here from DEPLOY_CONSOLE_URL. A server's
// sentinel_custom_url, when set, wins, as in Coolify.
import { escapeshellarg } from "../deployments/php.js";

/** upstream.json's sentinel.version (get_latest_sentinel_version()). */
export const SENTINEL_VERSION = "1.1.5";
/** coolifyRegistryUrl(): Coolify's default registry (Freeploy has no docker_registry_url setting). */
export const SENTINEL_REGISTRY = "docker.io";
export const SENTINEL_CONTAINER = "coolify-sentinel";
/** base_configuration_dir() */
const BASE_CONFIGURATION_DIR = "/data/coolify";
/** StopSentinel's command (throwError false). */
export const STOP_SENTINEL_COMMAND = "docker rm -f coolify-sentinel";

/** ServerSetting::isValidSentinelToken() */
export const SENTINEL_TOKEN_PATTERN = /^[a-zA-Z0-9._\-+=/]+$/;

// ── the token ───────────────────────────────────────────────────────────────

const enc = new TextEncoder();

async function tokenKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", enc.encode(`freeploy:sentinel-token:v1\0${secret}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const toBase64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
function fromBase64(text: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** ServerSetting::generateSentinelToken(): the server's uuid, sealed. */
export async function generateSentinelToken(secret: string, serverUuid: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await tokenKey(secret), enc.encode(JSON.stringify({ server_uuid: serverUuid }))));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64(out);
}

/**
 * SentinelController::push()'s decrypt(): the token's payload, or null when it is not a token of this instance (Coolify's
 * "decrypt_failed"). The payload is only trusted for finding the server; the stored token is compared after.
 */
export async function openSentinelToken(secret: string, token: string): Promise<{ server_uuid?: unknown } | null> {
  if (!SENTINEL_TOKEN_PATTERN.test(token) || token.length > 500) return null;
  const bytes = fromBase64(token);
  if (!bytes || bytes.length < 12 + 16) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await tokenKey(secret), bytes.slice(12));
    const payload = JSON.parse(new TextDecoder().decode(plain)) as unknown;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { server_uuid?: unknown }) : null;
  } catch {
    return null;
  }
}

/** Freeploy's: a token StartSentinel may hand Sentinel — valid, and naming this server. */
export async function tokenNamesServer(secret: string, token: string | null, serverUuid: string): Promise<boolean> {
  if (token === null || !SENTINEL_TOKEN_PATTERN.test(token)) return false;
  return (await openSentinelToken(secret, token))?.server_uuid === serverUuid;
}

/** hash_equals(): constant time over the two strings' bytes. */
export function hashEquals(known: string, given: string): boolean {
  const a = enc.encode(known);
  const b = enc.encode(given);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a[i % a.length] ?? 0) ^ (b[i % b.length] ?? 0);
  return diff === 0 && a.length === b.length;
}

// ── the push endpoint ───────────────────────────────────────────────────────

/** The api-edge origin of a console URL (apps/deploy-web/src/lib/api.ts edgeBase()); null without one. */
export function edgeOriginOf(consoleUrl: string | undefined | null): string | null {
  if (!consoleUrl) return null;
  let url: URL;
  try {
    url = new URL(consoleUrl);
  } catch {
    return null;
  }
  const host = url.host;
  if (host.includes("deploy-web")) return `https://${host.replace("deploy-web", "api-edge")}`;
  if (host.startsWith("app.")) return `https://api.${host.slice(4)}`;
  if (host.startsWith("stage.")) return `https://api-stage.${host.slice(6)}`;
  if (host.startsWith("localhost") || host.startsWith("127.0.0.1")) return null;
  return `https://api.${host}`;
}

/** ServerSetting::ensureSentinelUrl(): the server's custom URL, else the generated one (generateSentinelUrl()). */
export function sentinelPushUrl(customUrl: string | null | undefined, consoleUrl: string | undefined | null): string | null {
  if (customUrl !== null && customUrl !== undefined && customUrl.trim() !== "") return customUrl;
  return edgeOriginOf(consoleUrl);
}

/** ensureSentinelUrl()'s exception. */
export const SENTINEL_URL_MISSING = "Set an instance FQDN, public IP, or reachable Freeploy URL before enabling Sentinel.";

// ── StartSentinel ───────────────────────────────────────────────────────────

/** What StartSentinel reads of the server and its settings. */
export interface SentinelStartInput {
  token: string;
  pushUrl: string;
  /** data_get($server, 'proxy.type') */
  proxyType: string | null;
  isBuildServer: boolean;
  isSwarm: boolean;
  isLocalhost: boolean;
  settings: {
    is_metrics_enabled: boolean;
    is_sentinel_debug_enabled: boolean;
    sentinel_metrics_refresh_rate_seconds: number | string;
    sentinel_metrics_history_days: number | string;
    sentinel_push_interval_seconds: number | string;
    is_traffic_analytics_enabled: boolean;
    traffic_topn: number | string | null;
    traffic_sample_threshold: number | string | null;
    traffic_retention_1h_days: number | string | null;
    traffic_retention_1d_days: number | string | null;
    is_geoip_enabled: boolean;
    geoip_refresh_days: number | string | null;
    /** Decrypted. */
    geoip_maxmind_license_key: string | null;
    traffic_ip_mode: string | null;
  };
  version?: string;
}

/** Server::proxyPath() */
export function proxyPath(proxyType: string | null): string {
  const base = `${BASE_CONFIGURATION_DIR}/proxy`;
  if (proxyType === "TRAEFIK") return `${base}/`;
  if (proxyType === "CADDY") return `${base}/caddy`;
  if (proxyType === "NGINX") return `${base}/nginx`;
  return base;
}

/** StartSentinel::trafficLogDirectory() (devHostDockerPath() is the path itself on a server). */
export const trafficLogDirectory = (proxyType: string | null): string => proxyPath(proxyType).replace(/\/+$/, "");
/** Server::hasTrafficAnalyticsProxy() */
const hasTrafficAnalyticsProxy = (proxyType: string | null): boolean => proxyType === "TRAEFIK" || proxyType === "CADDY";
/** StartSentinel::collectsTraffic() */
export const collectsTraffic = (i: Pick<SentinelStartInput, "proxyType" | "settings">): boolean => Boolean(i.settings.is_traffic_analytics_enabled) && hasTrafficAnalyticsProxy(i.proxyType);
/** Server::supportsTrafficAnalytics() */
const supportsTrafficAnalytics = (i: Pick<SentinelStartInput, "proxyType" | "isBuildServer" | "isSwarm">): boolean => !i.isSwarm && !i.isBuildServer && hasTrafficAnalyticsProxy(i.proxyType);

/** PHP's `$value ?: $default` over a column (0, "0", "" and null fall back). */
const orElse = (v: number | string | null | undefined, fallback: number): string => (v === null || v === undefined || v === "" || v === 0 || v === "0" ? String(fallback) : String(v));
const filled = (v: string | null | undefined): v is string => v !== null && v !== undefined && v.trim() !== "";

/** StartSentinel::sentinelTrafficEnvironment() */
export function sentinelTrafficEnvironment(i: SentinelStartInput): Array<[string, string]> {
  if (!collectsTraffic(i)) return [];
  const s = i.settings;
  const env: Array<[string, string]> = [
    ["TRAFFIC_ENABLED", "true"],
    ["TRAFFIC_PROXY_TYPE", "auto"],
    ["TRAFFIC_ACCESS_LOG_PATH", `${trafficLogDirectory(i.proxyType)}/access.log`],
    ["TRAFFIC_TOPN", orElse(s.traffic_topn, 50)],
    ["TRAFFIC_SAMPLE_THRESHOLD", String(s.traffic_sample_threshold ?? 0)],
    ["TRAFFIC_RETENTION_1H_DAYS", orElse(s.traffic_retention_1h_days, 30)],
    ["TRAFFIC_RETENTION_1D_DAYS", orElse(s.traffic_retention_1d_days, 395)],
    ["GEOIP_ENABLED", s.is_geoip_enabled ? "true" : "false"],
    ["GEOIP_REFRESH_DAYS", orElse(s.geoip_refresh_days, 30)],
    // TrafficIpMode::forServer()
    ["TRAFFIC_IP_MODE", s.traffic_ip_mode || "full"],
  ];
  if (s.is_geoip_enabled && filled(s.geoip_maxmind_license_key)) env.push(["GEOIP_MAXMIND_LICENSE_KEY", s.geoip_maxmind_license_key]);
  return env;
}

/** StartSentinel::trafficLogPreparationCommands() */
export function trafficLogPreparationCommands(i: SentinelStartInput): string[] {
  if (!i.settings.is_traffic_analytics_enabled || !supportsTrafficAnalytics(i)) return [];
  const directory = trafficLogDirectory(i.proxyType);
  return [`mkdir -p ${escapeshellarg(directory)}`, `touch ${escapeshellarg(`${directory}/access.log`)}`];
}

/** StartSentinel::envFileContent() */
export function envFileContent(environments: Array<[string, string]>): string {
  const lines: string[] = [];
  for (const [key, value] of environments) {
    if (/[\r\n]/.test(value)) throw new Error(`The Sentinel setting ${key} must not contain a line break.`);
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

const utf8Base64 = (text: string): string => toBase64(enc.encode(text));

/** The environment StartSentinel writes to the env file. */
export function sentinelEnvironment(i: SentinelStartInput): Array<[string, string]> {
  const s = i.settings;
  return [
    ["TOKEN", i.token],
    ["DEBUG", s.is_sentinel_debug_enabled ? "true" : "false"],
    ["PUSH_ENDPOINT", i.pushUrl],
    ["PUSH_INTERVAL_SECONDS", String(s.sentinel_push_interval_seconds)],
    ["COLLECTOR_ENABLED", s.is_metrics_enabled ? "true" : "false"],
    ["COLLECTOR_REFRESH_RATE_SECONDS", String(s.sentinel_metrics_refresh_rate_seconds)],
    ["COLLECTOR_RETENTION_PERIOD_DAYS", String(s.sentinel_metrics_history_days)],
    ...sentinelTrafficEnvironment(i),
  ];
}

/**
 * StartSentinel::start()'s instant_remote_process() batch (as root: the SSH session adds sudo for a non-root user).
 * The token travels inside the batch, base64 in the env file's content, never as an argument of a process.
 */
export function startSentinelCommands(i: SentinelStartInput): string[] {
  const mountDir = `${BASE_CONFIGURATION_DIR}/sentinel`;
  const image = `${SENTINEL_REGISTRY}/coollabsio/sentinel:${i.version ?? SENTINEL_VERSION}`;
  const envFile = `${BASE_CONFIGURATION_DIR}/sentinel.env`;
  const content = envFileContent(sentinelEnvironment(i));
  const logs = trafficLogDirectory(i.proxyType);
  const trafficMount = collectsTraffic(i) ? `-v ${escapeshellarg(`${logs}:${logs}:ro`)} ` : "";
  const network = i.isLocalhost ? " --network coolify" : "";
  const dockerCommand = `docker run -d${network} --env-file ${envFile} --name coolify-sentinel --restart unless-stopped -v /var/run/docker.sock:/var/run/docker.sock -v ${mountDir}:/app/db ${trafficMount}--userns host --pid host --health-cmd "curl --fail http://127.0.0.1:8888/api/health || exit 1" --health-start-period 120s --health-interval 10s --health-retries 3 --add-host=host.docker.internal:host-gateway --label coolify.managed=true ${image}`;
  return [
    "docker rm -f coolify-sentinel || true",
    `mkdir -p ${mountDir}`,
    ...trafficLogPreparationCommands(i),
    `sh -ec ${escapeshellarg(
      [
        `trap ${escapeshellarg(`rm -f ${envFile}`)} EXIT`,
        `rm -f ${envFile}`,
        `touch ${envFile}`,
        `chmod 600 ${envFile}`,
        `echo '${utf8Base64(content)}' | base64 -d | tee ${envFile} > /dev/null`,
        dockerCommand,
        `rm -f ${envFile}`,
        "trap - EXIT",
      ].join("\n"),
    )}`,
    `chown -R 9999:root ${mountDir}`,
    `chmod -R 700 ${mountDir}`,
  ];
}

// ── liveness ────────────────────────────────────────────────────────────────

/** A TIMESTAMP WITHOUT TIME ZONE (UTC wall clock) in epoch milliseconds. */
export function epochOf(v: string | Date | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(" ", "T")}Z`);
  return Number.isNaN(t) ? null : t;
}

/** Server::waitBeforeDoingSshCheck() */
export const waitBeforeDoingSshCheck = (pushIntervalSeconds: number | string): number => Math.max(120, Number(pushIntervalSeconds) * 3);

/** Server::isSentinelLive() */
export function isSentinelLive(updatedAt: string | Date | null | undefined, pushIntervalSeconds: number | string, now = Date.now()): boolean {
  const t = epochOf(updatedAt);
  return t !== null && t > now - waitBeforeDoingSshCheck(pushIntervalSeconds) * 1000;
}

/** CheckAndStartSentinelJob::STALL_RESTART_AFTER_SECONDS */
export const STALL_RESTART_AFTER_SECONDS = 600;

/** CheckAndStartSentinelJob::isStalled() */
export function sentinelStalled(s: { sentinel_waiting_since: string | Date | null; sentinel_updated_at: string | Date | null; sentinel_push_interval_seconds: number | string }, now = Date.now()): boolean {
  const last = epochOf(s.sentinel_waiting_since) ?? epochOf(s.sentinel_updated_at);
  if (last === null) return true;
  return last < now - Math.max(STALL_RESTART_AFTER_SECONDS, waitBeforeDoingSshCheck(s.sentinel_push_interval_seconds)) * 1000;
}

/**
 * CheckAndStartSentinelJob::handle() over the container as the status check read it (its docker inspect State): start
 * it when it is not running or unhealthy, or when it stalled. Its version is not read (no `docker exec … /api/version`):
 * a start always runs SENTINEL_VERSION.
 */
export function sentinelNeedsStart(state: { Status?: unknown; Health?: { Status?: unknown } | null } | null, s: Parameters<typeof sentinelStalled>[0], now = Date.now()): "missing" | "unhealthy" | "stalled" | null {
  if (!state || String(state.Status ?? "") !== "running") return "missing";
  if (String(state.Health?.Status ?? "") === "unhealthy") return "unhealthy";
  if (!sentinelStalled(s, now)) return null;
  // Cache::add("sentinel:stall-restart:…", STALL_RESTART_INTERVAL_SECONDS): Freeploy has no cache; a start sets
  // sentinel_waiting_since, so a stalled Sentinel is restarted again only when its last start is that old.
  const started = epochOf(s.sentinel_waiting_since);
  return started !== null && started > now - STALL_RESTART_INTERVAL_SECONDS * 1000 ? null : "stalled";
}

/** CheckAndStartSentinelJob::STALL_RESTART_INTERVAL_SECONDS */
export const STALL_RESTART_INTERVAL_SECONDS = 3600;
