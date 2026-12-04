// Derived from coollabsio/coolify@91b7e3e:app/Livewire/Server/Proxy.php (rules, syncData, the Traefik version
// properties: traefikVersionForWarning, latestTraefikVersion, isTraefikOutdated, newerTraefikBranchAvailable,
// latestNewerTraefikVersion, getConfiguredTraefikBranch, clearAppliedTraefikBranchWarning, outdatedCaddyImage),
// app/Models/Server.php (changeProxy, configuredCaddyProxyImage, outdatedCaddyProxyImage) and
// bootstrap/helpers/proxy.php (proxyPageSizeRule) (Apache-2.0), modified.
//
// DP-329: what the proxy page's Routing behavior section, Switch proxy and the Traefik version callouts decide. The
// versions are DP-209's TRAEFIK_VERSIONS (upstream.json's, get_traefik_versions() of an instance without versions.json).
import { phpVersionCompare } from "../databases/urls.js";
import { parseYaml } from "../compose/yaml.js";
import { isPhpArray, type PhpValue } from "../compose/php.js";
import { caddyDockerProxyImageVersion } from "../labels/labels.js";
import { TRAEFIK_VERSIONS } from "./proxy-files.js";

/** ProxyTypes, as changeProxy() accepts them (any case). */
export const PROXY_TYPES = ["NONE", "TRAEFIK", "NGINX", "CADDY"] as const;

/** ServerSetting::TRAEFIK_CERTIFICATE_RESOLVER_PATTERN */
const RESOLVER_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Server::PROXY_ERROR_PAGE_MAX_BYTES */
export const PROXY_ERROR_PAGE_MAX_BYTES = 1048576;

export const PROXY_PAGE_MESSAGES = {
  /** instantSave() */
  settingsSaved: "Settings saved.",
  /** instantSaveRedirect() and submit() */
  configurationSaved: "Proxy configuration saved.",
  /** resetCustomErrorPage() */
  errorPageReset: "Default error page restored.",
  /** changeProxy()'s exception */
  invalidType: "Invalid proxy type.",
  /** The overview's Switch proxy while the proxy runs (the button's error toast). */
  stopFirst: "The running proxy must be stopped before switching.",
  /** The rules' messages, with Livewire's attribute names. */
  generateExactLabelsBoolean: "The generate exact labels field must be true or false.",
  redirectEnabledBoolean: "The redirect enabled field must be true or false.",
  resolverString: "The certificate resolver field must be a string.",
  resolverMax: "The certificate resolver field must not be greater than 255 characters.",
  resolverFormat: "The certificate resolver field format is invalid.",
  errorPageString: "The custom error page field must be a string.",
  errorPageSize: `The custom error page must not be larger than ${PROXY_ERROR_PAGE_MAX_BYTES / 1024} KB.`,
  redirectUrlString: "The redirect url field must be a string.",
} as const;

const filled = (v: unknown): boolean => !(v === undefined || v === null || (typeof v === "string" && v.trim() === ""));

/** `nullable|string|max:255|regex:` of certificateResolver: the first failure, or null. */
export function resolverError(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string") return PROXY_PAGE_MESSAGES.resolverString;
  if ([...v].length > 255) return PROXY_PAGE_MESSAGES.resolverMax;
  return RESOLVER_PATTERN.test(v) ? null : PROXY_PAGE_MESSAGES.resolverFormat;
}

/** `nullable|string|proxyPageSizeRule('custom error page')`: strlen() of the value, in bytes. */
export function errorPageError(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v !== "string") return PROXY_PAGE_MESSAGES.errorPageString;
  return new TextEncoder().encode(v).length > PROXY_ERROR_PAGE_MAX_BYTES ? PROXY_PAGE_MESSAGES.errorPageSize : null;
}

/** changeProxy(): the type upper-cased when it is one of ProxyTypes (in any case), else null. */
export function proxyTypeOf(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const upper = v.toUpperCase();
  return (PROXY_TYPES as readonly string[]).includes(upper) ? upper : null;
}

/** changeProxy()'s proxy: the type, exited, the saved and applied configuration forgotten. */
export function changedProxy(proxy: Record<string, unknown>, type: string): Record<string, unknown> {
  return { ...proxy, type, status: "exited", last_saved_proxy_configuration: null, last_saved_settings: null, last_applied_settings: null, certificates_restart_required: false };
}

/** auditChangedFields() of syncData(true): the settings columns the save changes, in syncData's order. */
export function changedSettingsFields(before: { generateExactLabels: boolean; certificateResolver: string | null }, after: { generateExactLabels: boolean; certificateResolver: string | null }): string[] {
  const fields: string[] = [];
  if (before.generateExactLabels !== after.generateExactLabels) fields.push("generate_exact_labels");
  if ((before.certificateResolver ?? null) !== (after.certificateResolver ?? null)) fields.push("traefik_certificate_resolver");
  return fields;
}

// ── the Traefik version callouts ────────────────────────────────────────────

export interface ProxyVersionInput {
  proxy: Record<string, unknown>;
  detectedTraefikVersion: string | null;
  traefikOutdatedInfo: Record<string, unknown> | null;
  /** hasPendingProxyConfiguration() */
  pending: boolean;
}

export interface TraefikNotices {
  /** traefikVersionForWarning: `latest` asks for a pinned version. */
  versionForWarning: string | null;
  /** Whether the version is the one Traefik runs (detected_traefik_version) or the configured image's. */
  detected: boolean;
  latestVersion: string | null;
  isOutdated: boolean;
  newerBranch: string | null;
  latestNewerVersion: string | null;
}

const ltrimV = (v: string): string => v.replace(/^v+/, "");
const IMAGE_VERSION = /^\s*image:\s*['"]?traefik:(v?\d+\.\d+(?:\.\d+)?|latest)['"]?\s*$/im;
const IMAGE_BRANCH = /^\s*image:\s*['"]?traefik:v?(\d+\.\d+)(?:\.\d+)?['"]?\s*$/im;

const runningAndApplied = (i: ProxyVersionInput): boolean => i.proxy.status === "running" && !i.pending;
const savedConfiguration = (i: ProxyVersionInput): string | null => (typeof i.proxy.last_saved_proxy_configuration === "string" ? i.proxy.last_saved_proxy_configuration : null);

/** getTraefikVersionForWarningProperty() */
export function traefikVersionForWarning(i: ProxyVersionInput): string | null {
  if (filled(i.detectedTraefikVersion)) return i.detectedTraefikVersion;
  if (!runningAndApplied(i)) return null;
  const m = IMAGE_VERSION.exec(savedConfiguration(i) ?? "");
  return m ? m[1]! : null;
}

/** getConfiguredTraefikBranch(): the branch of the configured image (the saved configuration the page loads). */
export function configuredTraefikBranch(i: ProxyVersionInput): string | null {
  if (!runningAndApplied(i)) return null;
  const m = IMAGE_BRANCH.exec(savedConfiguration(i) ?? "");
  return m ? m[1]! : null;
}

/** getLatestTraefikVersionProperty() */
export function latestTraefikVersion(current: string | null, versions: Readonly<Record<string, string>> = TRAEFIK_VERSIONS): string | null {
  if (current && current !== "latest") {
    const m = /^(\d+\.\d+)/.exec(ltrimV(current));
    const version = m ? versions[`v${m[1]}`] : undefined;
    if (version !== undefined) return version.startsWith("v") ? version : `v${version}`;
  }
  // collect(...)->map(ltrim 'v')->sortBy(SORT_NATURAL)->last()
  const sorted = Object.values(versions)
    .map(ltrimV)
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  const newest = sorted.at(-1);
  return newest ? `v${newest}` : null;
}

/** getNewerTraefikBranchAvailableProperty() for a Traefik proxy. */
export function newerTraefikBranch(i: ProxyVersionInput, versions: Readonly<Record<string, string>> = TRAEFIK_VERSIONS): string | null {
  const current = traefikVersionForWarning(i);
  if (!current || current === "latest") return null;
  const configured = configuredTraefikBranch(i);
  const info = i.traefikOutdatedInfo;
  const stored = ltrimV(String(info?.current ?? ""));
  if (info && stored === ltrimV(current) && info.type === "minor_upgrade" && typeof info.upgrade_target === "string") {
    const target = info.upgrade_target.startsWith("v") ? info.upgrade_target : `v${info.upgrade_target}`;
    if (configured && phpVersionCompare(configured, ltrimV(target)) >= 0) return null;
    return target;
  }
  const m = /^(\d+\.\d+)/.exec(ltrimV(current));
  if (!m) return null;
  let newest: string | null = null;
  for (const branch of Object.keys(versions)) {
    const n = ltrimV(branch);
    if (phpVersionCompare(n, m[1]!) > 0 && (!newest || phpVersionCompare(n, newest) > 0)) newest = n;
  }
  if (!newest || (configured && phpVersionCompare(configured, newest) >= 0)) return null;
  return `v${newest}`;
}

/** The callouts of a Traefik proxy (all empty for another proxy). */
export function traefikNotices(i: ProxyVersionInput, versions: Readonly<Record<string, string>> = TRAEFIK_VERSIONS): TraefikNotices {
  const none: TraefikNotices = { versionForWarning: null, detected: false, latestVersion: null, isOutdated: false, newerBranch: null, latestNewerVersion: null };
  if (i.proxy.type !== "TRAEFIK") return none;
  const current = traefikVersionForWarning(i);
  const latest = latestTraefikVersion(current, versions);
  const isOutdated = !!current && current !== "latest" && !!latest && phpVersionCompare(ltrimV(current), ltrimV(latest)) < 0;
  const branch = newerTraefikBranch(i, versions);
  const newerVersion = branch ? versions[branch] : undefined;
  return {
    versionForWarning: current,
    detected: filled(i.detectedTraefikVersion),
    latestVersion: latest,
    isOutdated,
    newerBranch: branch,
    latestNewerVersion: newerVersion ? `v${ltrimV(newerVersion)}` : null,
  };
}

/** clearAppliedTraefikBranchWarning(): the stored minor upgrade is cleared once the configured image is on its branch. */
export function appliedTraefikBranch(i: ProxyVersionInput): boolean {
  const info = i.traefikOutdatedInfo;
  if (!info || info.type !== "minor_upgrade") return false;
  const configured = configuredTraefikBranch(i);
  const target = ltrimV(String(info.upgrade_target ?? ""));
  return !!configured && target !== "" && phpVersionCompare(configured, target) >= 0;
}

// ── the Caddy image callout ─────────────────────────────────────────────────

/** Server::RECOMMENDED_CADDY_PROXY_IMAGE */
export const RECOMMENDED_CADDY_PROXY_IMAGE = "lucaslorentz/caddy-docker-proxy:2.13-alpine";

/** configuredCaddyProxyImage(): services.caddy.image of the saved configuration of a Caddy proxy. */
export function configuredCaddyProxyImage(proxy: Record<string, unknown>): string | null {
  if (proxy.type !== "CADDY") return null;
  let parsed: PhpValue;
  try {
    parsed = parseYaml(typeof proxy.last_saved_proxy_configuration === "string" ? proxy.last_saved_proxy_configuration : "");
  } catch {
    return null;
  }
  const get = (v: PhpValue | undefined, k: string): PhpValue | undefined => (isPhpArray(v) ? v.get(k) : undefined);
  const image = get(get(get(parsed, "services"), "caddy"), "image");
  return typeof image === "string" && image !== "" ? image : null;
}

/** outdatedCaddyProxyImage(): the image when it is older than 2.9 (Caddy 2.7), else null. */
export function outdatedCaddyProxyImage(proxy: Record<string, unknown>): string | null {
  const image = configuredCaddyProxyImage(proxy);
  const version = caddyDockerProxyImageVersion(image);
  return version !== null && (version[0] < 2 || (version[0] === 2 && version[1] < 9)) ? image : null;
}
