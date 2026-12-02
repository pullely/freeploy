// Derived from coollabsio/coolify@91b7e3e:bootstrap/helpers/parsers.php (applicationParser,
// ensureComposeNetworkNameVariables, keepSavedComposeBindSource, composeEnvironmentVariablesQuery,
// composeVolumeSourceVariables, resolveComposeLongBindSource, forgetComposeBindStorage, useComposeExternalVolumeAsWritten,
// composeRenamedVolumeDeclarationFor), bootstrap/helpers/domains.php (getComposeServiceDomainString,
// hasComposeServiceDomainEntry, composeDomainEntryString, preferComposeDomainValue, rekeyComposeDomainsToServiceNames,
// putComposeServiceDomain, syncComposeServiceUrlVariables), bootstrap/helpers/shared.php (generateFqdn, generateUrl,
// coolifyDefaultEnvironmentVariables, preserveLegacyDockerComposeNullAssignments,
// syncDockerComposeEnvironmentVariableRequiredState, generateDockerComposeServiceName, addPreviewDeploymentSuffix,
// resolveSharedEnvironmentVariables), bootstrap/helpers/docker.php (generateApplicationContainerName),
// app/Models/Application.php (parse, loadComposeFile after the file was read, reconcileDockerComposeDomains,
// coolifyBranch, composeImageOverride, the saving hook of fqdn), app/Models/EnvironmentVariable.php (the creating,
// created and saving hooks, the value and key mutators, isGeneratedMagicVariable), app/Traits/HasNoindexDomains.php,
// app/Traits/HasComposeVolumeWarnings.php and vendor spatie/url's Url as the parser uses it (Apache-2.0), modified.
//
// Coolify's Compose parser for a Docker Compose application (build_pack "dockercompose", parser version 3 and
// later): `parseApplicationCompose` is `Application::parse()`. It reads the application's Compose file, creates
// its environment variables (the magic SERVICE_URL_*, SERVICE_FQDN_*, SERVICE_PASSWORD_* … ones with generated
// values, and every variable the file refers to), its volumes and file storages, the domains of its services
// (`docker_compose_domains`), and writes `docker_compose`: the file that is deployed, with container names,
// Coolify's labels and each proxy's, the application's network, renamed volumes and `.env`.
//
// The parser is synchronous over an `ApplicationComposeStore`; a caller with a database loads the application's
// rows into `MemoryApplicationComposeStore`, runs it and writes the rows back. The order of every read and write
// follows the PHP, because the ids of the rows, the order of the variables and the bytes of the file depend on it.
// The helpers Coolify shares with its service parser are the service parser's (services/compose-helpers.ts).
//
// DP-149: a pull request (preview) parse, `pullRequestId` > 0 — the preview's network "<uuid>-<id>", its volumes and
// file storages with the "-pr-<id>" suffix, its container names, labels and image tags, the domains of the preview
// (generated from the application's through the preview URL template when it has none), and its magic secrets as
// preview variables. Verified against Coolify's own PHP: tests/deploy-core-worker/fixtures/compose-applications.
import { PhpArray, deepClone, phpString, phpTruthy, isNumeric, type PhpValue } from "../compose/php.js";
import { after, before, beforeLast, blank, collect, dataGet, looseEquals, merge, trim } from "../compose/support.js";
import { dumpYaml, parseDockerComposeYaml } from "../compose/yaml.js";
import { ENVIRONMENT_VARIABLE_VERSION } from "../environment-variables/service.js";
import { validatedEnvironmentVariableKey } from "../environment-variables/validation.js";
import { defaultLabels, escapeDollarSign, fqdnLabelsForCaddy, fqdnLabelsForTraefik, slug, traefikCertificateResolver, DEFAULT_LABEL_DEPENDENCIES, type LabelDependencies } from "../labels/labels.js";
import { parseUrl } from "../s3-storages/safe-url.js";
import {
  ComposeError,
  RESTART_MODE,
  addTraefikDockerNetworkLabel,
  composeBindKeepsMissingHostPath,
  composeEnvFilesWithCoolifyEnv,
  composeExternalVolumeDeclaration,
  composeLegacyExternalVolumeWarning,
  composeLongBindVolume,
  composeNetworkNameVariable,
  composeRenamedVolumeDeclaration,
  composeValueReferencesCoolifyProvidedVariable,
  convertToKeyValueCollection,
  dockerComposeEnvironmentVariableIsRequired,
  extractBalancedBraceContent,
  extractDockerComposeEnvironmentVariableReferences,
  extractDockerComposePassthroughKeys,
  findComposeServiceName,
  firstDockerComposeServicePort,
  generateServiceFqdn,
  generateServiceUrl,
  getFqdnWithoutPort,
  getHostWithoutPort,
  isAssociativeArray,
  isComposeExternalVolume,
  isCoolifyProvidedComposeVariable,
  isDatabaseImage,
  isValidDockerNetwork,
  normalizeComposeServiceName,
  parseCommandFromMagicEnvVariable,
  parseDockerVolumeString,
  parseServiceEnvironmentVariable,
  phpIdentical,
  removeComposeVolumeFieldsPreservingComments,
  replaceVariables,
  resolveComposeBindSource,
  resolveComposeVolumeSourceVariables,
  sourceIsLocal,
  splitOnOperatorOutsideNested,
  validateComposeArrayVolumeSource,
  validateComposeContentVolumeSource,
  validateComposeServiceName,
  validateComposeServiceScale,
  validateShellSafePath,
} from "../services/compose-helpers.js";
import { validateDockerComposeForInjection } from "../services/compose-validation.js";
import { DEFAULT_MAGIC_VALUE_SOURCE, generateEnvValue } from "../services/magic-values.js";
import type { ServiceParserServer } from "../services/parser.js";
import { generatedPreviewDomain } from "../sources/preview-domain.js";
import { generateUrl, normalizeDomainPortOverrides, syncNoindexDomains, domainWithoutPort, normalizeApplicationDomainUrl } from "./domains.js";

/** Coolify's base_configuration_dir(). */
const BASE_CONFIGURATION_DIR = "/data/coolify";

/** The parser version a new application gets (Application::$parserVersion). */
export const APPLICATION_COMPOSE_PARSER_VERSION = "5";

// ── The rows ────────────────────────────────────────────────────────────────────────────────────────────

/** The application's columns the parser reads or writes, under Coolify's names. */
export interface ApplicationComposeRow {
  id: number | string;
  uuid: string;
  name: string;
  build_pack: string;
  fqdn: string | null;
  git_branch: string | null;
  base_directory: string | null;
  docker_compose_location: string | null;
  docker_compose_raw: string | null;
  docker_compose: string | null;
  /** JSON: { "<service>": { "domain": "…", "redirect"?: "www" | "non-www" | "both" } }. */
  docker_compose_domains: string | null;
  compose_parsing_version: string;
  /** { "<service>": { "from": "<image>", "to": "<image>" } }: images a security update replaced. */
  docker_compose_image_overrides: Record<string, unknown> | null;
  domain_port_overrides: Record<string, number> | null;
  noindex_domains: string[] | null;
}

/** application_settings, as the parser reads them. Null is the column's default. */
export interface ApplicationComposeSettings {
  connect_to_docker_network: boolean;
  is_container_label_escape_enabled: boolean;
  include_coolify_default_variables: boolean;
  is_force_https_enabled: boolean;
  is_permanent_redirect_enabled: boolean;
  is_gzip_enabled: boolean;
  is_stripprefix_enabled: boolean;
  is_log_drain_enabled: boolean;
  is_consistent_container_name_enabled: boolean;
  custom_internal_name: string | null;
  custom_container_name_prefix: string | null;
  traefik_certificate_resolver: string | null;
}

export const DEFAULT_APPLICATION_COMPOSE_SETTINGS: ApplicationComposeSettings = {
  connect_to_docker_network: false,
  is_container_label_escape_enabled: true,
  include_coolify_default_variables: true,
  is_force_https_enabled: true,
  is_permanent_redirect_enabled: false,
  is_gzip_enabled: true,
  is_stripprefix_enabled: true,
  is_log_drain_enabled: false,
  is_consistent_container_name_enabled: false,
  custom_internal_name: null,
  custom_container_name_prefix: null,
  traefik_certificate_resolver: null,
};

export interface ApplicationEnvironmentVariableRow {
  id: number;
  key: string;
  value: string | null;
  is_preview: boolean;
  is_required: boolean;
  is_shared: boolean;
  is_literal: boolean;
  is_multiline: boolean;
  is_runtime: boolean;
  is_buildtime: boolean;
  is_shown_once: boolean;
  comment: string | null;
  version: string;
  preserve_compose_null: boolean;
  order: number | null;
}

export interface ApplicationPersistentVolumeRow {
  id: number;
  name: string;
  mount_path: string | null;
  host_path: string | null;
  ignores_compose_driver_options: boolean;
}

export interface ApplicationFileVolumeRow {
  id: number;
  fs_path: string | null;
  mount_path: string | null;
  content: string | null;
  is_directory: boolean;
  is_host_file: boolean;
  is_preview_suffix_enabled: boolean;
  variable_fs_path: string | null;
  /** Coolify keeps a directory that has backup schedules; the caller says whether this one has. */
  has_scheduled_backups?: boolean;
  /** DP-203: a file of the repository (syncPreservedStorageTypesWithRepository()); the parser never sets it. */
  is_based_on_git?: boolean;
}

export interface ApplicationComposeSnapshot {
  application: ApplicationComposeRow;
  settings: ApplicationComposeSettings;
  /** The application's variables, production and preview, in the order of their ids. */
  environmentVariables: ApplicationEnvironmentVariableRow[];
  persistentVolumes: ApplicationPersistentVolumeRow[];
  fileVolumes: ApplicationFileVolumeRow[];
}

/** The rows the parser works on. Rows are handed out by reference: changing one changes the store. */
export interface ApplicationComposeStore {
  readonly application: ApplicationComposeRow;
  readonly settings: ApplicationComposeSettings;
  environmentVariables(): ApplicationEnvironmentVariableRow[];
  createEnvironmentVariable(values: Omit<ApplicationEnvironmentVariableRow, "id">): ApplicationEnvironmentVariableRow;
  persistentVolumes(): ApplicationPersistentVolumeRow[];
  createPersistentVolume(values: Omit<ApplicationPersistentVolumeRow, "id">): ApplicationPersistentVolumeRow;
  fileVolumes(): ApplicationFileVolumeRow[];
  createFileVolume(values: Omit<ApplicationFileVolumeRow, "id">): ApplicationFileVolumeRow;
  deleteFileVolume(row: ApplicationFileVolumeRow): void;
}

const nextId = (rows: readonly { id: number }[]): number => rows.reduce((highest, row) => Math.max(highest, row.id), 0) + 1;

/** The rows of one application, in memory, with ids counted on from the highest one given. */
export class MemoryApplicationComposeStore implements ApplicationComposeStore {
  readonly application: ApplicationComposeRow;
  readonly settings: ApplicationComposeSettings;

  constructor(private readonly snapshot: ApplicationComposeSnapshot) {
    this.application = snapshot.application;
    this.settings = snapshot.settings;
  }

  rows(): ApplicationComposeSnapshot {
    return this.snapshot;
  }

  environmentVariables(): ApplicationEnvironmentVariableRow[] {
    return this.snapshot.environmentVariables;
  }

  createEnvironmentVariable(values: Omit<ApplicationEnvironmentVariableRow, "id">): ApplicationEnvironmentVariableRow {
    const row = { id: nextId(this.snapshot.environmentVariables), ...values };
    this.snapshot.environmentVariables.push(row);
    return row;
  }

  persistentVolumes(): ApplicationPersistentVolumeRow[] {
    return this.snapshot.persistentVolumes;
  }

  createPersistentVolume(values: Omit<ApplicationPersistentVolumeRow, "id">): ApplicationPersistentVolumeRow {
    const row = { id: nextId(this.snapshot.persistentVolumes), ...values };
    this.snapshot.persistentVolumes.push(row);
    return row;
  }

  fileVolumes(): ApplicationFileVolumeRow[] {
    return this.snapshot.fileVolumes;
  }

  createFileVolume(values: Omit<ApplicationFileVolumeRow, "id">): ApplicationFileVolumeRow {
    const row = { id: nextId(this.snapshot.fileVolumes), ...values };
    this.snapshot.fileVolumes.push(row);
    return row;
  }

  deleteFileVolume(row: ApplicationFileVolumeRow): void {
    const index = this.snapshot.fileVolumes.indexOf(row);
    if (index !== -1) this.snapshot.fileVolumes.splice(index, 1);
  }
}

// ── What the parser is given ────────────────────────────────────────────────────────────────────────────

export interface ApplicationComposeContext {
  /** The application's server, as the service parser reads one. */
  server: ServiceParserServer;
  /** The Docker network of the application's destination. */
  destinationNetwork: string;
  projectName: string;
  environmentName: string;
  /** now(): the time in the container name of an application without consistent container names. */
  now: Date;
  /** generateEnvValue() of a magic variable's command; `signingKey` is SERVICE_PASSWORD_JWT; `isPreview` in a pull request parse. */
  magicValue?: (command: string, key: string, signingKey: string | null, isPreview?: boolean) => string | null;
  /** resolveSharedEnvironmentVariables(): `{{team.KEY}}` … in a value replaced by the shared variables found. */
  resolveSharedVariables?: (value: string) => string;
  labels?: LabelDependencies;
}

/** The columns of an application_previews row the parser reads, and the ones it writes (fqdn, domain_port_overrides). */
export interface ApplicationComposePreview {
  pull_request_id: number;
  fqdn: string | null;
  /** JSON, as docker_compose_domains of the application. */
  docker_compose_domains: string | null;
  domain_port_overrides: Record<string, number> | null;
  keeps_production_values: boolean;
}

export interface ApplicationComposeOptions {
  /** The deployment's commit: a service that is built without an image gets the image "<uuid>_<service>:<commit>". */
  commit?: string | null;
  /** DP-149: a pull request (preview) parse: the services, networks, volumes and labels of that preview. */
  pullRequestId?: number;
  /**
   * `$resource->previews()->find($preview_id)`: the preview a deployment parses for, its domains read (and generated,
   * when it has none: its fqdn and domain_port_overrides are then set on this object). Null for a parse that names
   * no preview, such as the one generate_preview_fqdn_compose() and the preview cleanup run.
   */
  preview?: ApplicationComposePreview | null;
  /** `ApplicationPreview::where('pull_request_id', …)->first()`: the preview of a parse that names none. */
  pullRequestPreview?: ApplicationComposePreview | null;
  /** settings.is_pr_deployments_public_enabled */
  publicPullRequests?: boolean;
  /** $resource->usesPullRequestComposeFile: the file of the pull request is parsed, and the application's rows are only read. */
  usesPullRequestComposeFile?: boolean;
  /** preview_url_template of the application's settings (generatedPreviewDomain()). */
  previewUrlTemplate?: string | null;
  /** new_public_id() for `{{random}}` in the preview URL template. */
  newPublicId?: () => string;
}

export interface ApplicationComposeResult {
  /** The parsed file as a PHP array (services, volumes, networks, configs, secrets); empty when nothing was parsed. */
  compose: PhpArray;
  /** Application::composeVolumeWarnings() */
  warnings: string[];
}

/** An exception of Coolify's, with its PHP class: "Exception", "InvalidArgumentException", "RuntimeException" or DeploymentException. */
export class ApplicationComposeError extends Error {
  constructor(
    message: string,
    readonly phpClass: string = "Exception",
  ) {
    super(message);
  }
}

// ── PHP helpers the parser needs ────────────────────────────────────────────────────────────────────────

/** EnvironmentVariable's value mutator: a single-line value loses the line breaks at its edges. */
function withoutEdgeLineBreaks(value: string): string {
  const trimmed = value.replace(/^[\r\n]+|[\r\n]+$/g, "");
  return trimmed.includes("\n") ? value : trimmed;
}

/** EnvironmentVariable::isSharedReference(). */
function isSharedReference(value: string | null): boolean {
  if (blank(value)) return false;
  return /^\{\{\s*(?:team|project|environment|server)\.[\s\S]*\}\}$/.test(trim(value ?? ""));
}

const GENERATED_MAGIC_VARIABLE_COMMANDS = [
  "PASSWORD", "PASSWORD_64", "PASSWORDWITHSYMBOLS", "PASSWORDWITHSYMBOLS_64",
  "BASE64", "BASE64_32", "BASE64_64", "BASE64_128",
  "REALBASE64", "REALBASE64_32", "REALBASE64_64", "REALBASE64_128",
  "HEX_32", "HEX_64", "HEX_128",
  "USER", "LOWERCASEUSER", "SUPABASEANON", "SUPABASESERVICE",
];

/** EnvironmentVariable::isGeneratedMagicVariable() */
function isGeneratedMagicVariable(key: string): boolean {
  return key.startsWith("SERVICE_") && GENERATED_MAGIC_VARIABLE_COMMANDS.includes(parseCommandFromMagicEnvVariable(key));
}

const BUILDPACK_CONTROL_VARIABLE_PREFIXES = ["NIXPACKS_", "RAILPACK_"];
const RUNTIME_BUILDPACK_CONTROL_VARIABLES = ["NIXPACKS_PHP_ROOT_DIR", "NIXPACKS_PHP_FALLBACK_PATH", "NIXPACKS_SPA_OUTPUT_DIR", "RAILPACK_SKIP_MIGRATIONS"];

/** data_get_str(): the value as a string, the default when it is missing or null. */
function dataGetString(target: PhpValue, key: string, fallback: string | null = null): string {
  return phpString(dataGet(target, key, fallback) ?? fallback);
}

/** json_decode($json, true): a JSON object as a PHP array (an integer-like key is ordered first, as JavaScript reads it). */
export function phpJsonDecodeArray(json: string | null | undefined): PhpArray {
  if (!phpTruthy(json ?? null)) return new PhpArray();
  let decoded: unknown;
  try {
    decoded = JSON.parse(json ?? "");
  } catch {
    return new PhpArray();
  }
  const value = toPhp(decoded);
  return value instanceof PhpArray ? value : new PhpArray();
}

function toPhp(value: unknown): PhpValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return PhpArray.list(value.map(toPhp));
  if (typeof value === "object") return PhpArray.from(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toPhp(item)] as const));
  return null;
}

/** json_encode() with PHP's default flags: "/" escaped, non-ASCII as \uXXXX, a list as [] and a map as {}. */
export function phpJsonEncodeArray(value: PhpValue): string {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "string") {
    let out = '"';
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c === 0x22) out += '\\"';
      else if (c === 0x5c) out += "\\\\";
      else if (c === 0x2f) out += "\\/";
      else if (c === 0x08) out += "\\b";
      else if (c === 0x0c) out += "\\f";
      else if (c === 0x0a) out += "\\n";
      else if (c === 0x0d) out += "\\r";
      else if (c === 0x09) out += "\\t";
      else if (c < 0x20 || c > 0x7f) out += `\\u${c.toString(16).padStart(4, "0")}`;
      else out += value[i];
    }
    return `${out}"`;
  }
  if (value instanceof PhpArray) {
    if (value.isList()) return `[${value.values().map(phpJsonEncodeArray).join(",")}]`;
    return `{${value
      .entries()
      .map(([key, item]) => `${phpJsonEncodeArray(String(key))}:${phpJsonEncodeArray(item)}`)
      .join(",")}}`;
  }
  return String(value.value);
}

/** Spatie\Url\Url::fromString(…)->withScheme(…)->withHost(…)->withPort(null) and its __toString(). */
function urlWithoutPort(domain: string): { url: string; host: string } {
  const parts = parseUrl(domain);
  if (!parts) throw new ApplicationComposeError(`The string \`${domain}\` is no valid url.`, "Spatie\\Url\\Exceptions\\InvalidArgument");
  const scheme = (parts.scheme ?? "").toLowerCase();
  if (!["http", "https", "mailto", "tel", ""].includes(scheme)) {
    throw new ApplicationComposeError(`The scheme \`${scheme}\` isn't valid. It should be either \`http\`, \`https\`, \`mailto\`, \`tel\`.`, "Spatie\\Url\\Exceptions\\InvalidArgument");
  }
  const host = parts.host ?? "";
  const userInfo = parts.user ? `${parts.user}${parts.pass !== undefined ? `:${parts.pass}` : ""}` : "";
  const authority = host === "" ? "" : `${userInfo !== "" ? `${userInfo}@` : ""}${host}`;
  const path = parts.path ?? "/";
  let url = "";
  if (scheme !== "" && scheme !== "mailto" && scheme !== "tel") url += `${scheme}://`;
  if ((scheme === "mailto" || scheme === "tel") && path !== "") url += `${scheme}:`;
  if (scheme === "" && authority !== "") url += "//";
  url += authority;
  if (path !== "/") url += scheme === "mailto" || scheme === "tel" ? path.replace(/^\/+/, "") : path;
  if (parts.query) url += `?${parts.query}`;
  if (parts.fragment) url += `#${parts.fragment}`;
  return { url, host };
}

// ── docker_compose_domains ──────────────────────────────────────────────────────────────────────────────

/** composeDomainEntryString() */
function composeDomainEntryString(entry: PhpValue | undefined): string | null {
  if (!(entry instanceof PhpArray)) return typeof entry === "string" ? entry : null;
  const domain = entry.get("domain") ?? null;
  return typeof domain === "string" ? domain : null;
}

/** getComposeServiceDomainString(): a filled domain on the requested key wins, then a filled legacy twin. */
export function getComposeServiceDomainString(domains: PhpArray, serviceName: string): string | null {
  const normalized = normalizeComposeServiceName(serviceName);
  const matches: { domain: string | null; requested: boolean }[] = [];
  for (const [rawKey, entry] of domains) {
    const key = String(rawKey);
    if (key !== serviceName && key !== normalized && normalizeComposeServiceName(key) !== normalized) continue;
    matches.push({ domain: composeDomainEntryString(entry), requested: key === serviceName });
  }
  if (matches.length === 0) return null;
  const filled = matches.filter((match) => !blank(match.domain));
  if (filled.length > 0) return (filled.find((match) => match.requested) ?? filled[0])?.domain ?? null;
  return (matches.find((match) => match.requested) ?? matches[0])?.domain ?? null;
}

/** hasComposeServiceDomainEntry(): also an empty entry, which the user left by removing a generated domain. */
export function hasComposeServiceDomainEntry(domains: PhpArray, serviceName: string): boolean {
  const normalized = normalizeComposeServiceName(serviceName);
  return domains.keys().some((key) => String(key) === serviceName || normalizeComposeServiceName(String(key)) === normalized);
}

/** putComposeServiceDomain(): the entry under the Compose name, its legacy twin keys merged into it and removed. */
export function putComposeServiceDomain(domains: PhpArray, serviceName: string, domain: string | null, serviceNames: readonly string[]): PhpArray {
  const result = domains.clone();
  const storageKey = findComposeServiceName(serviceName, serviceNames) ?? serviceName;
  let merged = PhpArray.from<PhpValue>([["domain", domain]]);
  for (const rawKey of result.keys()) {
    const key = String(rawKey);
    if (key !== storageKey && findComposeServiceName(key, serviceNames) !== storageKey) continue;
    const existing = result.get(rawKey);
    if (existing instanceof PhpArray) merged = merge(existing, merged);
    if (key !== storageKey) result.delete(rawKey);
  }
  result.set(storageKey, merged);
  return result;
}

/** preferComposeDomainValue() */
function preferComposeDomainValue(existing: PhpValue | undefined, existingIsCanonical: boolean, incoming: PhpValue | undefined, incomingIsCanonical: boolean): PhpValue {
  const existingFilled = !blank(existing);
  const incomingFilled = !blank(incoming);
  if (existingFilled && !incomingFilled) return existing ?? null;
  if (incomingFilled && !existingFilled) return incoming ?? null;
  if (existingFilled && incomingFilled) return incomingIsCanonical && !existingIsCanonical ? (incoming ?? null) : (existing ?? null);
  return incomingIsCanonical ? (incoming ?? null) : (existing ?? null);
}

/** rekeyComposeDomainsToServiceNames(): the legacy underscore and dot keys merged onto the Compose names. */
export function rekeyComposeDomainsToServiceNames(domains: PhpArray, serviceNames: readonly string[]): PhpArray {
  const rekeyed = new PhpArray();
  const canonical = new Map<string, boolean>();
  for (const [rawKey, rawValue] of domains) {
    const key = String(rawKey);
    const original = findComposeServiceName(key, serviceNames) ?? key;
    const isCanonical = key === original;
    const value = rawValue instanceof PhpArray ? rawValue : PhpArray.from<PhpValue>([["domain", rawValue]]);
    const current = rekeyed.get(original);
    if (!(current instanceof PhpArray)) {
      rekeyed.set(original, value);
      canonical.set(original, isCanonical);
      continue;
    }
    const existingDomain = current.get("domain") ?? null;
    const incomingDomain = value.get("domain") ?? null;
    const next = merge(current, value);
    next.set("domain", preferComposeDomainValue(existingDomain, canonical.get(original) ?? false, incomingDomain, isCanonical));
    rekeyed.set(original, next);
    canonical.set(original, (canonical.get(original) ?? false) || isCanonical);
  }
  return rekeyed;
}

// ── The parser ──────────────────────────────────────────────────────────────────────────────────────────

interface VariableValues {
  value?: string | null;
  is_required?: boolean;
}

class Parser {
  readonly warnings: string[] = [];
  /** `$resource->environment_variables`: the relation, loaded on first use and then kept (stale) until the end. */
  private loadedKeys: string[] | null = null;

  constructor(
    readonly store: ApplicationComposeStore,
    readonly context: ApplicationComposeContext,
    /** The Compose file of a pull request: the application's rows are read, never added or changed. */
    readonly keepsApplicationRows = false,
  ) {}

  previewVariables(): ApplicationEnvironmentVariableRow[] {
    return this.store.environmentVariables().filter((row) => row.is_preview);
  }

  findPreview(key: string): ApplicationEnvironmentVariableRow | undefined {
    return this.previewVariables().find((row) => row.key === key);
  }

  /** `environment_variables_preview()->firstOrCreate(['key' => …], ['value' => …, 'is_preview' => true])`: a preview variable gets no copy. */
  previewFirstOrCreate(key: string, value: string | null): { row: ApplicationEnvironmentVariableRow; created: boolean } {
    const found = this.findPreview(key);
    if (found) return { row: found, created: false };
    let validated: string;
    try {
      validated = validatedEnvironmentVariableKey(key);
    } catch (error) {
      throw new ApplicationComposeError((error as Error).message, "InvalidArgumentException");
    }
    const fields: Omit<ApplicationEnvironmentVariableRow, "id"> = {
      key: validated,
      value: null,
      is_preview: true,
      is_required: false,
      is_shared: false,
      is_literal: false,
      is_multiline: false,
      is_runtime: true,
      is_buildtime: true,
      is_shown_once: false,
      comment: null,
      version: ENVIRONMENT_VARIABLE_VERSION,
      preserve_compose_null: false,
      order: null,
    };
    this.setValue(fields, value);
    return { row: this.store.createEnvironmentVariable(fields), created: true };
  }

  /** $applicationVariable(): with the Compose file of a pull request it only finds a variable. */
  applicationVariable(key: string, values: VariableValues = {}): ApplicationEnvironmentVariableRow | undefined {
    if (this.keepsApplicationRows) return this.findProduction(key);
    return this.firstOrCreate(key, values);
  }

  get application(): ApplicationComposeRow {
    return this.store.application;
  }

  get parserVersion(): number {
    return Math.trunc(Number(this.application.compose_parsing_version)) || 0;
  }

  addWarning(warning: string): void {
    if (!this.warnings.includes(warning)) this.warnings.push(warning);
  }

  // ---- environment variables ----

  production(): ApplicationEnvironmentVariableRow[] {
    return this.store.environmentVariables().filter((row) => !row.is_preview);
  }

  findProduction(key: string): ApplicationEnvironmentVariableRow | undefined {
    return this.production().find((row) => row.key === key);
  }

  /** The saving hook: the value mutator, the NUL check, preserve_compose_null and is_shared. */
  private setValue(row: Pick<ApplicationEnvironmentVariableRow, "value" | "is_shared" | "preserve_compose_null">, value: string | null): void {
    if (value !== null && value.includes("\0")) throw new ApplicationComposeError("An environment variable value cannot contain a NUL byte.", "InvalidArgumentException");
    const next = value === null ? null : withoutEdgeLineBreaks(value);
    if (row.preserve_compose_null && next !== row.value && next !== null) row.preserve_compose_null = false;
    row.value = next;
    row.is_shared = isSharedReference(next);
  }

  /** EnvironmentVariable::create(): the creating and saving hooks, then the created hook's preview copy. */
  private create(key: string, values: VariableValues): ApplicationEnvironmentVariableRow {
    let validated: string;
    try {
      validated = validatedEnvironmentVariableKey(key);
    } catch (error) {
      throw new ApplicationComposeError((error as Error).message, "InvalidArgumentException");
    }
    const fields: Omit<ApplicationEnvironmentVariableRow, "id"> = {
      key: validated,
      value: null,
      is_preview: false,
      is_required: values.is_required ?? false,
      is_shared: false,
      is_literal: false,
      is_multiline: false,
      is_runtime: true,
      is_buildtime: true,
      is_shown_once: false,
      comment: null,
      version: ENVIRONMENT_VARIABLE_VERSION,
      preserve_compose_null: false,
      order: null,
    };
    this.setValue(fields, values.value ?? null);
    const row = this.store.createEnvironmentVariable(fields);
    // The created hook: a production variable gets its preview copy, but a Compose application's generated secrets do not.
    const hasPreview = this.store.environmentVariables().some((other) => other.is_preview && other.key === row.key);
    if (!hasPreview && !(this.application.build_pack === "dockercompose" && isGeneratedMagicVariable(row.key))) {
      const preview: Omit<ApplicationEnvironmentVariableRow, "id"> = { ...fields, is_preview: true, is_shared: false, preserve_compose_null: false };
      this.setValue(preview, row.value);
      this.store.createEnvironmentVariable(preview);
    }
    return row;
  }

  /** `environment_variables()->firstOrCreate(['key' => …], $values)` */
  firstOrCreate(key: string, values: VariableValues = {}): ApplicationEnvironmentVariableRow {
    return this.findProduction(key) ?? this.create(key, values);
  }

  /** `environment_variables()->updateOrCreate(['key' => …], ['value' => …, 'is_preview' => false])` */
  updateOrCreate(key: string, value: string | null): ApplicationEnvironmentVariableRow {
    const found = this.findProduction(key);
    if (!found) return this.create(key, { value });
    this.setValue(found, value);
    found.is_preview = false;
    return found;
  }

  updateValue(row: ApplicationEnvironmentVariableRow, value: string | null): void {
    this.setValue(row, value);
  }

  /** The keys of `$resource->environment_variables`, as they were when first asked for. */
  keys(): string[] {
    this.loadedKeys ??= this.production().map((row) => row.key);
    return this.loadedKeys;
  }

  /** EnvironmentVariable::real_value of a production variable: its shared variable references resolved. */
  realValue(row: ApplicationEnvironmentVariableRow): string {
    if (row.value === null || row.value === "") return row.value ?? "";
    const value = withoutEdgeLineBreaks(row.value);
    return this.context.resolveSharedVariables ? this.context.resolveSharedVariables(value) : value;
  }

  /** runtime_environment_variables()->where('is_runtime', true), or the preview's: what Docker Compose reads from `.env`. */
  runtimeVariables(preview = false): ApplicationEnvironmentVariableRow[] {
    return (preview ? this.previewVariables() : this.production()).filter(
      (row) => row.is_runtime && (RUNTIME_BUILDPACK_CONTROL_VARIABLES.includes(row.key) || !BUILDPACK_CONTROL_VARIABLE_PREFIXES.some((prefix) => row.key.startsWith(prefix))),
    );
  }

  /** composeVolumeSourceVariables() */
  volumeSourceVariables(preview = false): Map<string, string> {
    const variables = new Map<string, string>();
    for (const row of this.runtimeVariables(preview)) {
      const value = this.realValue(row);
      if (value === "" || value.includes("$") || /\{\{\s*secret\./.test(value)) variables.delete(row.key);
      else variables.set(row.key, value);
    }
    return variables;
  }

  /** resolveComposeLongBindSource() */
  resolveLongBindSource(source: string, preview = false): string {
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*):-[^}]*\}$/.exec(source);
    if (!match) return resolveComposeVolumeSourceVariables(source);
    const row = this.runtimeVariables(preview).find((variable) => variable.key === match[1]);
    const value = row ? this.realValue(row) : null;
    if (blank(value)) return resolveComposeVolumeSourceVariables(source);
    if ((value ?? "").includes("$") || /\{\{\s*secret\./.test(value ?? "")) return source;
    try {
      validateShellSafePath(value ?? "", "volume source");
    } catch (error) {
      throw new ComposeError(`Invalid Docker volume definition (array syntax): the value of ${match[1] ?? ""} is not a safe path. ${(error as Error).message}`);
    }
    return value ?? "";
  }

  fileVolume(mountPath: string): ApplicationFileVolumeRow | undefined {
    return this.store.fileVolumes().find((row) => row.mount_path === mountPath);
  }

  // ---- the application row ----

  /** `$resource->fqdn = …; $resource->save()`: the saving hook of a changed fqdn. */
  setFqdn(fqdn: string | null): void {
    const application = this.application;
    if (application.fqdn === fqdn) return;
    let next = fqdn === "" ? null : fqdn;
    if (application.build_pack !== "dockercompose" || !blank(next)) {
      const normalized = normalizeDomainPortOverrides(next, application.domain_port_overrides);
      next = normalized.fqdn;
      application.domain_port_overrides = normalized.overrides;
    }
    application.fqdn = next;
    const noindex = syncNoindexDomains(application.noindex_domains, application.fqdn);
    if (noindex !== undefined) application.noindex_domains = noindex;
  }

  domains(): PhpArray {
    return phpJsonDecodeArray(this.application.docker_compose_domains);
  }

  setDomains(domains: PhpArray): void {
    this.application.docker_compose_domains = phpJsonEncodeArray(domains);
  }

  /** syncComposeServiceUrlVariables(): SERVICE_URL_<NAME> and SERVICE_FQDN_<NAME> (and their port forms) from the domain. */
  syncServiceUrlVariables(serviceEnvKey: string, url: string | null, host: string | null): void {
    if (url !== null) {
      this.updateOrCreate(`SERVICE_URL_${serviceEnvKey}`, url);
      this.updateOrCreate(`SERVICE_FQDN_${serviceEnvKey}`, host);
    }
    const pattern = new RegExp(`^SERVICE_(URL|FQDN)_${serviceEnvKey.replace(/[.\\+*?[^\]$(){}=!<>|:\-#/]/g, "\\$&")}(?:_(\\d+))?$`);
    for (const row of this.production()) {
      const match = pattern.exec(row.key);
      if (!match) continue;
      let value = match[1] === "URL" ? url : host;
      if (value !== null && match[2] !== undefined) value = `${value}:${match[2]}`;
      this.setValue(row, value);
    }
  }
}

/** generateApplicationContainerName() */
export function applicationContainerName(
  application: Pick<ApplicationComposeRow, "uuid">,
  settings: Pick<ApplicationComposeSettings, "is_consistent_container_name_enabled" | "custom_internal_name" | "custom_container_name_prefix">,
  now: Date,
  pullRequestId = 0,
): string {
  const consistent = settings.is_consistent_container_name_enabled;
  const name = consistent ? (phpTruthy(settings.custom_internal_name) ? (settings.custom_internal_name ?? "") : application.uuid) : application.uuid;
  if (pullRequestId !== 0) return `${name}-pr-${pullRequestId}`;
  if (consistent) return name;
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, "");
  return `${phpTruthy(settings.custom_container_name_prefix) ? (settings.custom_container_name_prefix ?? "") : application.uuid}-${stamp}`;
}

/** Application::composeImageOverride() */
function composeImageOverride(application: ApplicationComposeRow, serviceName: string, composeImage: string | null): string | null {
  const override = application.docker_compose_image_overrides?.[serviceName];
  if (override === null || typeof override !== "object") return null;
  const { from, to } = override as { from?: unknown; to?: unknown };
  if (typeof from !== "string" || typeof to !== "string") return null;
  return composeImage !== null && trim(composeImage) === trim(from) ? to : null;
}

/** HasNoindexDomains::noindexDomains() */
function noindexDomainsOf(stored: string[] | null): string[] {
  const domains: string[] = [];
  for (const domain of stored ?? []) {
    if (typeof domain !== "string" || blank(domain)) continue;
    const key = domainWithoutPort(normalizeApplicationDomainUrl(domain));
    if (!domains.includes(key)) domains.push(key);
  }
  return domains;
}

/** `data_forget($volume, 'content')` and its siblings. */
function forgetVolumeFields(volume: PhpValue): PhpValue {
  if (!(volume instanceof PhpArray)) return volume;
  const copy = volume.clone();
  for (const field of ["content", "is_directory", "isDirectory"]) copy.delete(field);
  return copy;
}

/** addPreviewDeploymentSuffix() */
export const addPreviewDeploymentSuffix = (name: string, pullRequestId = 0): string => (pullRequestId === 0 ? name : `${name}-pr-${pullRequestId}`);

/** generateDockerComposeServiceName(): SERVICE_NAME_<NAME> for every service of the file, with the preview suffix when given. */
export function serviceNameEnvironments(services: PhpArray, pullRequestId = 0): PhpArray {
  const names = new PhpArray();
  for (const key of services.keys()) {
    const name = String(key);
    names.set(`SERVICE_NAME_${name.replaceAll("-", "_").replaceAll(".", "_").toUpperCase()}`, addPreviewDeploymentSuffix(name, pullRequestId));
  }
  return names;
}

/**
 * Application::renamesPreviewComposeServices(): a preview renames its services to "<name>-pr-<id>" when its services
 * share a network with production — the predefined network, or a Compose network with a fixed name or external.
 */
export function renamesPreviewComposeServices(application: Pick<ApplicationComposeRow, "compose_parsing_version" | "docker_compose_raw">, settings: Pick<ApplicationComposeSettings, "connect_to_docker_network">): boolean {
  if ((Math.trunc(Number(application.compose_parsing_version)) || 0) < 3 || settings.connect_to_docker_network) return true;
  let networks: PhpValue;
  try {
    networks = dataGet(parseDockerComposeYaml(application.docker_compose_raw ?? ""), "networks", new PhpArray());
  } catch {
    return false;
  }
  return (networks instanceof PhpArray ? networks.values() : []).some((network) => !blank(dataGet(network, "name")) || phpTruthy(dataGet(network, "external")));
}

/** ApplicationDeploymentJob::previewComposeServiceNameVariables(): SERVICE_NAME_* of a preview, from its Compose file. */
export function previewComposeServiceNameVariables(
  application: Pick<ApplicationComposeRow, "compose_parsing_version" | "docker_compose_raw">,
  settings: Pick<ApplicationComposeSettings, "connect_to_docker_network">,
  pullRequestId: number,
): Array<[string, string]> {
  const services = dataGet(parseDockerComposeYaml(application.docker_compose_raw ?? ""), "services", new PhpArray());
  const names = serviceNameEnvironments(services instanceof PhpArray ? services : new PhpArray(), renamesPreviewComposeServices(application, settings) ? pullRequestId : 0);
  return names.entries().map(([key, value]) => [String(key), phpString(value)]);
}

/**
 * Application::previewSharedNetworkHostnameWarnings(): a preview on a network it shares with production, whose variables
 * name a Compose service as a host — that host can be production's container.
 */
export function previewSharedNetworkHostnameWarnings(
  application: Pick<ApplicationComposeRow, "compose_parsing_version" | "docker_compose_raw">,
  settings: Pick<ApplicationComposeSettings, "connect_to_docker_network">,
  previewVariables: ReadonlyArray<{ key: string; value: string | null }>,
): string[] {
  if ((Math.trunc(Number(application.compose_parsing_version)) || 0) < 3 || !renamesPreviewComposeServices(application, settings)) return [];
  let services: PhpValue;
  try {
    services = dataGet(parseDockerComposeYaml(application.docker_compose_raw ?? ""), "services", new PhpArray());
  } catch {
    return [];
  }
  if (!(services instanceof PhpArray) || services.size === 0) return [];
  const values = new PhpArray();
  for (const variable of previewVariables) values.set(variable.key, variable.value ?? "");
  for (const service of services.values()) {
    const environment = dataGet(service, "environment", new PhpArray());
    for (const [rawKey, rawValue] of environment instanceof PhpArray ? environment.entries() : []) {
      let key: PhpValue | string | number = rawKey;
      let value: PhpValue = rawValue;
      if (typeof rawKey === "number" && typeof rawValue === "string" && rawValue.includes("=")) {
        const at = rawValue.indexOf("=");
        key = rawValue.slice(0, at);
        value = rawValue.slice(at + 1);
      }
      if (typeof key === "string" && (typeof value === "string" || typeof value === "number" || typeof value === "boolean")) values.set(key, phpString(value));
    }
  }
  const warnings: string[] = [];
  for (const [key, value] of values.entries()) {
    for (const serviceKey of services.keys()) {
      const serviceName = String(serviceKey);
      const name = serviceName.replace(/[.\\+*?[^\]$(){}=!<>|:\-#/]/g, "\\$&");
      if (!new RegExp(`^${name}(:\\d+)?$|(\\/\\/|@)${name}(?=[:/?]|$)`).test(phpString(value))) continue;
      const variable = `SERVICE_NAME_${serviceName.replaceAll("-", "_").replaceAll(".", "_").toUpperCase()}`;
      warnings.push(`This preview shares a network with production. The variable ${String(key)} uses the service name "${serviceName}" as a hostname, which can reach the production container. Use \${${variable}} as the hostname instead.`);
    }
  }
  return warnings;
}

/** Application::parse() for parser version 3 and later: applicationParser(). */
export function parseApplicationCompose(store: ApplicationComposeStore, context: ApplicationComposeContext, options: ApplicationComposeOptions = {}): ApplicationComposeResult {
  const resource = store.application;
  const settings = store.settings;
  if ((Math.trunc(Number(resource.compose_parsing_version)) || 0) < 3) throw new ApplicationComposeError("Docker Compose applications of parser version 2 and earlier are not supported.");

  const uuid = resource.uuid;
  const compose = resource.docker_compose_raw;
  const originalCompose = compose;
  const pullRequestId = options.pullRequestId ?? 0;
  const isPullRequest = pullRequestId !== 0;
  const parser = new Parser(store, context, isPullRequest && Boolean(options.usesPullRequestComposeFile));
  const empty = (): ApplicationComposeResult => ({ compose: new PhpArray(), warnings: parser.warnings });
  if (!phpTruthy(compose) || compose === null) return empty();
  const renamesServices = isPullRequest && renamesPreviewComposeServices(resource, settings);
  // previews()->find($preview_id) ?? the preview of the pull request.
  const pullRequestPreview = isPullRequest ? (options.preview ?? options.pullRequestPreview ?? null) : null;
  // A public preview can run the compose file of a fork pull request. A preview from before v4.5.1 keeps the production values.
  const isPublicPullRequest = isPullRequest && Boolean(options.publicPullRequests) && !pullRequestPreview?.keeps_production_values;
  const keepsApplicationRows = parser.keepsApplicationRows;
  const deploymentPreview = isPullRequest ? (options.preview ?? null) : null;
  const server = context.server;

  let yaml: PhpValue;
  try {
    yaml = parseDockerComposeYaml(compose);
  } catch {
    return empty();
  }
  const servicesValue = dataGet(yaml, "services", new PhpArray());
  if (!(servicesValue instanceof PhpArray)) return empty();
  const services = servicesValue;
  const serviceNames = services.keys().map(String);

  let topLevelVolumes = collect(dataGet(yaml, "volumes", new PhpArray()));
  const topLevelNetworks = collect(dataGet(yaml, "networks", new PhpArray()));
  const topLevelConfigs = collect(dataGet(yaml, "configs", new PhpArray()));
  const topLevelSecrets = collect(dataGet(yaml, "secrets", new PhpArray()));

  // ensureComposeNetworkNameVariables(): a network named by one variable gets that variable.
  for (const network of keepsApplicationRows ? [] : topLevelNetworks.values()) {
    const name = dataGet(network, "name");
    const variable = typeof name === "string" ? composeNetworkNameVariable(name) : null;
    if (variable === null || isCoolifyProvidedComposeVariable(variable.variable)) continue;
    if (variable.default !== null && !isValidDockerNetwork(variable.default)) continue;
    parser.firstOrCreate(variable.variable, { value: variable.default ?? "" });
  }
  if (topLevelVolumes.size > 0) {
    const declared = new PhpArray();
    for (const [volumeName, volume] of topLevelVolumes) if (volume !== null) declared.set(volumeName, volume);
    topLevelVolumes = declared;
  }
  const baseNetwork = isPullRequest ? `${uuid}-${pullRequestId}` : uuid;
  // The variables whose "KEY=" assignment is kept: a preview's own first, then the production ones it has not.
  const legacyNullRows: ApplicationEnvironmentVariableRow[] = [];
  for (const row of isPullRequest ? [...parser.previewVariables(), ...parser.production()] : parser.production()) {
    if (!legacyNullRows.some((other) => other.key === row.key)) legacyNullRows.push(row);
  }
  const legacyNullKeys = legacyNullRows.filter((row) => row.preserve_compose_null && row.value === null);
  const parsedServices = new PhpArray();
  let allMagicEnvironments = new PhpArray();

  const environmentOf = (service: PhpValue): PhpArray =>
    convertToKeyValueCollection(merge(collect(dataGet(service, "environment", new PhpArray())), collect(dataGet(service, "build.args", new PhpArray()))));

  // The magic variables and the domains of each service.
  for (const [nameKey, service] of services) {
    const serviceName = String(nameKey);
    try {
      validateShellSafePath(serviceName, "service name");
    } catch (error) {
      throw new ComposeError(`Invalid Docker Compose service name: ${(error as Error).message} Service names must not contain shell metacharacters.`);
    }
    validateComposeServiceName(serviceName);
    validateComposeServiceScale(serviceName, service);

    const magicEnvironments = new PhpArray();
    for (const [envKey, envValue] of environmentOf(service)) {
      const key = String(envKey);
      const value = phpString(envValue);
      for (const match of value.matchAll(/\$(\{?([a-zA-Z_\u0080-￿][a-zA-Z0-9_\u0080-￿]*)\}?)/g)) {
        const name = match[2] ?? "";
        if (name.startsWith("SERVICE_") && !magicEnvironments.has(name)) magicEnvironments.set(name, "");
      }
      // SERVICE_FQDN_APP or SERVICE_FQDN_APP_3000 declared: the application's domain, and the variable without the port.
      if (key.startsWith("SERVICE_FQDN_")) {
        const parsed = parseServiceEnvironmentVariable(key);
        let fqdn = resource.fqdn ?? "";
        if (blank(resource.fqdn)) fqdn = generateServiceFqdn(server, uuid, parser.parserVersion);
        if (value.startsWith("/") && value !== "/") fqdn = `${fqdn}${value}`;
        const fqdnWithPort = phpTruthy(parsed.port) ? `${fqdn}:${parsed.port ?? ""}` : fqdn;
        if (resource.fqdn === null && !keepsApplicationRows) parser.setFqdn(fqdnWithPort);
        // The stored variables belong to the main application; a preview deployment gets its own domains.
        if (!isPullRequest) parser.updateOrCreate(parsed.has_port ? beforeLast(key, "_") : key, fqdn);
      }
      // A declared SERVICE_FQDN_ / SERVICE_URL_ gives its service a domain, unless it has an entry already.
      if (resource.build_pack === "dockercompose" && (key.startsWith("SERVICE_FQDN_") || key.startsWith("SERVICE_URL_"))) {
        const parsed = parseServiceEnvironmentVariable(key);
        const originalServiceName = findComposeServiceName(normalizeComposeServiceName(parsed.service_name), serviceNames);
        if (originalServiceName !== null) {
          const domains = parser.domains();
          if (!keepsApplicationRows && !hasComposeServiceDomainEntry(domains, originalServiceName)) {
            let domainValue = generateServiceUrl(server, `${parsed.service_name.replaceAll("_", "-")}-${uuid}`);
            if (value.startsWith("/") && value !== "/") domainValue = `${domainValue}${value}`;
            if (phpTruthy(parsed.port) && isNumeric(parsed.port)) domainValue = `${domainValue}:${parsed.port ?? ""}`;
            parser.setDomains(putComposeServiceDomain(domains, originalServiceName, domainValue, serviceNames));
          }
        }
      }
    }

    allMagicEnvironments = merge(allMagicEnvironments, magicEnvironments);
    for (const magicKey of magicEnvironments.keys()) {
      const key = String(magicKey);
      const command = parseCommandFromMagicEnvVariable(key);
      if (command === "FQDN" || command === "URL") {
        // Both pairs, SERVICE_URL_ and SERVICE_FQDN_, whichever one the file names.
        const parsed = parseServiceEnvironmentVariable(key);
        const port = parsed.port;
        const prefix = key.startsWith("SERVICE_URL_") ? "SERVICE_URL_" : "SERVICE_FQDN_";
        const preserved = parsed.has_port ? beforeLast(after(key, prefix), "_") : after(key, prefix);
        const originalServiceName = parsed.service_name.replaceAll("_", "-");
        const normalizedName = normalizeComposeServiceName(parsed.service_name);
        const fqdn = generateServiceFqdn(server, `${originalServiceName}-${uuid}`, parser.parserVersion);
        const url = generateServiceUrl(server, `${originalServiceName}-${uuid}`);
        // SERVICE_FQDN_* holds the host without the scheme.
        const fqdnValueForEnv = after(fqdn, "://");
        let urlWithPort = url;
        let fqdnValueForEnvWithPort = fqdnValueForEnv;
        if (phpTruthy(port) && isNumeric(port)) {
          urlWithPort = `${url}:${port ?? ""}`;
          fqdnValueForEnvWithPort = `${fqdnValueForEnv}:${port ?? ""}`;
        }
        // The stored variables belong to the main application; a preview deployment gets its own domains.
        if (!isPullRequest) {
          parser.firstOrCreate(`SERVICE_FQDN_${preserved}`, { value: fqdnValueForEnv });
          parser.firstOrCreate(`SERVICE_URL_${preserved}`, { value: url });
          if (parsed.has_port && phpTruthy(port)) {
            parser.firstOrCreate(`SERVICE_FQDN_${preserved}_${port ?? ""}`, { value: fqdnValueForEnvWithPort });
            parser.firstOrCreate(`SERVICE_URL_${preserved}_${port ?? ""}`, { value: urlWithPort });
          }
        }
        if (resource.build_pack === "dockercompose") {
          const composeServiceName = findComposeServiceName(normalizedName, serviceNames);
          if (composeServiceName !== null) {
            const domains = parser.domains();
            if (!hasComposeServiceDomainEntry(domains, composeServiceName)) {
              parser.setDomains(putComposeServiceDomain(domains, composeServiceName, phpTruthy(port) ? urlWithPort : url, serviceNames));
            }
          }
        }
      } else {
        const signingKey = parser.findProduction("SERVICE_PASSWORD_JWT")?.value ?? null;
        const magic = context.magicValue ?? ((magicCommand: string, _key: string, jwtKey: string | null) => generateEnvValue(magicCommand, DEFAULT_MAGIC_VALUE_SOURCE, jwtKey));
        const magicValue = (magicCommand: string, magicKey: string, jwtKey: string | null): string | null => magic(magicCommand, magicKey, jwtKey, isPullRequest);
        // PHP generates the value before it looks for the variable; nothing but randomness is spent on it.
        const generated = magicValue(command, key, signingKey);
        if (isPullRequest) {
          // A preview deployment reads its preview variables, so a pull request parse generates the value there.
          const preview = parser.previewFirstOrCreate(key, generated);
          // A public preview does not get the production secret; it gets its own value.
          if (isPublicPullRequest && !preview.created && preview.row.value === (parser.findProduction(key)?.value ?? null)) parser.updateValue(preview.row, magicValue(command, key, signingKey));
        } else if (!parser.findProduction(key)) parser.firstOrCreate(key, { value: generated });
      }
    }
  }

  // A pull request parse keeps its magic variables in the preview variables (see above), not in the production variables.
  const isPullRequestMagicVariable = (key: string): boolean => isPullRequest && allMagicEnvironments.has(key);
  const serviceNameVariables = resource.build_pack === "dockercompose" ? serviceNameEnvironments(services, renamesServices ? pullRequestId : 0) : new PhpArray();
  const serverDrainsLogs = server.logDrainConfiguration !== null;
  /** The external and network volumes a preview mounts a volume of its own instead of. */
  const previewOwnVolumes: string[] = [];

  // The rest of each service.
  for (const [nameKey, originalService] of services) {
    const serviceName = String(nameKey);
    let service: PhpValue = originalService;
    const image = dataGetString(service, "image");
    const restart = dataGetString(service, "restart", RESTART_MODE);
    let logging = dataGet(service, "logging");
    if (serverDrainsLogs && settings.is_log_drain_enabled) logging = server.logDrainConfiguration;
    const volumes = collect(dataGet(service, "volumes", new PhpArray()));
    const networks = collect(dataGet(service, "networks", new PhpArray()));
    const useNetworkMode = dataGet(service, "network_mode") !== null;
    const dependsOn = collect(dataGet(service, "depends_on", new PhpArray()));
    let labels = collect(dataGet(service, "labels", new PhpArray()));
    if (labels.size > 0 && isAssociativeArray(labels)) labels = PhpArray.list(labels.entries().map(([key, value]) => `${String(key)}=${phpString(value)}`));
    const ports = collect(dataGet(service, "ports", new PhpArray()));
    let environment = environmentOf(service);
    const coolifyEnvironments = new PhpArray();
    const containerName = `${serviceName}-${applicationContainerName(resource, settings, context.now, pullRequestId)}`;

    const volumesParsed = new PhpArray();
    let volumeSourceVariables: Map<string, string> | null = null;
    for (const [index, originalVolume] of volumes) {
      let volume: PhpValue = originalVolume;
      let type = "";
      let source: string | null = null;
      let target: string | null = null;
      let mode: string | null = null;
      let content: PhpValue = null;
      let isDirectory: PhpValue = false;
      let foundConfig: ApplicationFileVolumeRow | undefined;
      if (typeof volume === "string") {
        if (volume.includes("${")) volumeSourceVariables ??= parser.volumeSourceVariables(isPullRequest);
        const parsed = parseDockerVolumeString(volume, volume.includes("${") ? volumeSourceVariables : null);
        source = parsed.source;
        target = parsed.target;
        mode = parsed.mode;
        foundConfig = parser.fileVolume(target ?? "");
        if (sourceIsLocal(source ?? "")) {
          type = "bind";
          if (foundConfig) {
            content = foundConfig.content;
            isDirectory = foundConfig.is_directory;
          } else {
            // Whether a bind is a directory cannot be seen from here; it is taken as one.
            isDirectory = true;
          }
        } else {
          type = "volume";
        }
      } else if (volume instanceof PhpArray) {
        type = dataGetString(volume, "type");
        source = dataGetString(volume, "source");
        target = dataGetString(volume, "target");
        content = dataGet(volume, "content");
        isDirectory = dataGet(volume, "is_directory") ?? dataGet(volume, "isDirectory");
        if (phpTruthy(source)) {
          validateComposeArrayVolumeSource(source);
          // A named volume keeps its source as written, so its volume name does not change.
          if (type === "bind") source = parser.resolveLongBindSource(source, isPullRequest);
        }
        validateComposeContentVolumeSource(volume);
        if (phpTruthy(target)) {
          try {
            validateShellSafePath(target, "volume target");
          } catch (error) {
            throw new ComposeError(`Invalid Docker volume definition (array syntax): ${(error as Error).message} Please use safe path names without shell metacharacters.`);
          }
        }
        foundConfig = parser.fileVolume(target);
        if (foundConfig) {
          content = foundConfig.content;
          isDirectory = foundConfig.is_directory;
        } else {
          // Without is_directory a bind without content is a directory; an explicit `is_directory: false` stays a file.
          isDirectory = isDirectory === null ? content === null : phpTruthy(isDirectory);
        }
      } else {
        // PHP calls ->value() on null here.
        throw new ComposeError(`Invalid Docker volume definition of service ${serviceName}.`);
      }

      if (type === "bind") {
        const sourceText = source ?? "";
        if (["/var/run/docker.sock", "/tmp", "/tmp/"].includes(sourceText)) {
          volume = typeof volume === "string" ? `${sourceText}:${target ?? ""}${phpTruthy(mode) ? `:${mode ?? ""}` : ""}` : composeLongBindVolume(volume, sourceText);
        } else {
          const mainDirectory = `${BASE_CONFIGURATION_DIR}/applications/${uuid}`;
          let fsPath = resolveComposeBindSource(sourceText, mainDirectory, foundConfig?.fs_path ?? null);
          let variableSource: string | null = null;
          // keepSavedComposeBindSource(): a storage saved with the default of `${VAR:-default}` keeps that path.
          if (typeof volume === "string" && foundConfig && volume.includes("${")) {
            let defaultSource: string | null = null;
            try {
              defaultSource = parseDockerVolumeString(volume).source;
            } catch {
              defaultSource = null;
            }
            if (defaultSource !== null && sourceIsLocal(defaultSource)) {
              const defaultPath = resolveComposeBindSource(defaultSource, mainDirectory, foundConfig.fs_path);
              if (defaultPath !== fsPath && foundConfig.fs_path === defaultPath) {
                parser.addWarning(`The storage ${foundConfig.mount_path ?? ""} keeps its saved host path ${defaultPath}. Its variable gives ${fsPath}. To use that path, open the storage and click Use the variable path.`);
                variableSource = fsPath;
                fsPath = defaultPath;
              }
            }
          }
          // The file storage keeps the path of the application; a preview deployment adds the suffix (LocalFileVolume::forPullRequest()).
          const storedSource = fsPath;
          if (isPullRequest && (foundConfig ? foundConfig.is_preview_suffix_enabled : true)) fsPath = addPreviewDeploymentSuffix(fsPath, pullRequestId);
          // With `bind.create_host_path: false` the host path must exist already: Coolify does not create or manage it.
          // A preview with the Compose file of its pull request writes the file storages of the application and does not change them.
          if (keepsApplicationRows) {
            // Neither stored nor forgotten.
          } else if (!composeBindKeepsMissingHostPath(volume)) {
            const values = { fs_path: storedSource, variable_fs_path: variableSource, mount_path: target, content: content === null ? null : phpString(content), is_directory: phpTruthy(isDirectory) };
            const existing = parser.fileVolume(target ?? "");
            if (existing) Object.assign(existing, values);
            else store.createFileVolume({ ...values, is_host_file: false, is_preview_suffix_enabled: true });
          } else {
            // forgetComposeBindStorage()
            for (const row of [...store.fileVolumes()]) {
              if (row.mount_path === target && !row.is_host_file && !row.has_scheduled_backups) store.deleteFileVolume(row);
            }
          }
          volume = typeof volume === "string" ? `${fsPath}:${target ?? ""}${phpTruthy(mode) ? `:${mode ?? ""}` : ""}` : composeLongBindVolume(volume, fsPath);
        }
      } else if (type === "volume") {
        const sourceText = source ?? "";
        const declaration = topLevelVolumes.get(sourceText) ?? null;
        const driverType = dataGet(declaration, "driver_opts.type");
        const isNetworkVolume = driverType === "cifs" || driverType === "nfs";
        // A preview never mounts an external or network (NFS, CIFS) volume: it gets its own volume, which the preview cleanup removes.
        const isPreviewOwnVolume = isPullRequest && (isNetworkVolume || composeExternalVolumeDeclaration(topLevelVolumes, sourceText) !== null);
        let name = `${uuid}_${slug(sourceText)}`;
        // useComposeExternalVolumeAsWritten(): an external volume gets no row, so Coolify never removes it.
        const externalDeclaration = isPullRequest ? null : composeExternalVolumeDeclaration(topLevelVolumes, sourceText);
        if (externalDeclaration !== null) {
          const hasLegacyStorage = name !== sourceText && store.persistentVolumes().some((row) => row.name === name);
          if (!hasLegacyStorage) {
            volumesParsed.set(index, volume);
            continue;
          }
          parser.addWarning(composeLegacyExternalVolumeWarning(sourceText, externalDeclaration, name));
        }
        if (!isPullRequest && isNetworkVolume) {
          // Network volumes are used as written.
          volumesParsed.set(index, volume);
          continue;
        }
        if (isPreviewOwnVolume && !previewOwnVolumes.includes(sourceText)) previewOwnVolumes.push(sourceText);
        if (isPullRequest) name = addPreviewDeploymentSuffix(name, pullRequestId);
        if (typeof volume === "string") {
          const parsed = parseDockerVolumeString(volume);
          target = parsed.target;
          volume = `${name}:${target ?? ""}${phpTruthy(parsed.mode) ? `:${parsed.mode ?? ""}` : ""}`;
        } else {
          volume = volume.clone().set("source", name);
        }
        let persistentVolume = store.persistentVolumes().find((row) => row.name === name);
        if (persistentVolume) persistentVolume.mount_path = target;
        else persistentVolume = store.createPersistentVolume({ name, mount_path: target, host_path: null, ignores_compose_driver_options: false });
        // composeRenamedVolumeDeclarationFor(): a preview's volume loses driver_opts that name a host device.
        let renamed: PhpArray;
        if (isPreviewOwnVolume || persistentVolume.ignores_compose_driver_options) {
          renamed = PhpArray.from<PhpValue>([["name", name]]);
        } else {
          renamed = composeRenamedVolumeDeclaration(declaration, name);
          if (isPullRequest && !blank(dataGet(renamed, "driver_opts.device")) && dataGet(renamed, "driver_opts.type") !== "tmpfs") renamed.delete("driver_opts");
        }
        topLevelVolumes.set(name, renamed);
      }
      volumesParsed.set(index, volume);
    }

    if (!useNetworkMode) {
      for (const [networkName, network] of topLevelNetworks) {
        if (networkName === "default") continue;
        // ignore aliases
        if (phpTruthy(network instanceof PhpArray ? (network.get("aliases") ?? null) : null)) continue;
        const exists = networks.entries().some(([key, value]) => looseEquals(value, networkName) || looseEquals(key, networkName));
        if (!exists) networks.set(networkName, null);
      }
      // PHP compares each value with the collection of base networks, which never matches: the application's
      // network is declared for every service that has no network_mode.
      topLevelNetworks.set(baseNetwork, PhpArray.from<PhpValue>([["name", baseNetwork], ["external", true]]));
    }

    const networksTemp = new PhpArray();
    if (!useNetworkMode) {
      for (const [key, network] of networks) {
        if (typeof network === "string") networksTemp.set(network, null);
        else if (network instanceof PhpArray) networksTemp.set(key, network);
      }
      // On the preview network, a preview service also answers to its other name: the Compose name
      // when the preview renames its services, otherwise the "<name>-pr-<id>" name of older versions.
      const previewAlias = renamesServices ? serviceName : addPreviewDeploymentSuffix(serviceName, pullRequestId);
      networksTemp.set(baseNetwork, isPullRequest ? PhpArray.from<PhpValue>([["aliases", PhpArray.list([previewAlias])]]) : null);
      if (settings.connect_to_docker_network) {
        const network = context.destinationNetwork;
        networksTemp.set(network, null);
        topLevelNetworks.set(network, PhpArray.from<PhpValue>([["name", network], ["external", true]]));
      }
    }

    const passthroughKeys = extractDockerComposePassthroughKeys(dataGet(service, "environment", new PhpArray()));
    for (const [envKey, envValue] of environment.entries()) {
      if (allMagicEnvironments.has(envKey)) continue;
      const value = phpString(envValue);
      if (value.startsWith("SERVICE_")) continue;
      const originalKey = String(envKey);
      const parsedValue = replaceVariables(value);
      if (value === "" && passthroughKeys.includes(originalKey) && !isCoolifyProvidedComposeVariable(originalKey)) {
        parser.applicationVariable(originalKey);
        continue;
      }
      for (const reference of extractDockerComposeEnvironmentVariableReferences(value)) {
        if (reference.startsWith("SERVICE_") || isCoolifyProvidedComposeVariable(reference)) continue;
        const variable = parser.applicationVariable(reference);
        const required = dockerComposeEnvironmentVariableIsRequired(resource.docker_compose_raw ?? resource.docker_compose, reference);
        if (!keepsApplicationRows && variable && variable.is_required !== required) variable.is_required = required;
      }
      if (value.startsWith("$SERVICE_")) {
        parser.applicationVariable(originalKey, { value });
        continue;
      }
      if (!value.startsWith("$") || composeValueReferencesCoolifyProvidedVariable(value)) continue;
      if (originalKey === parsedValue) {
        // KEY: ${KEY} — the variable exists for the .env file and the UI; the reference stays in the file.
        parser.applicationVariable(originalKey);
        continue;
      }
      const result = extractBalancedBraceContent(value, 0);
      if (result !== null) {
        const split = splitOnOperatorOutsideNested(result.content);
        if (split === null) {
          // A reference without a default.
          if (!isPullRequestMagicVariable(result.content)) parser.applicationVariable(result.content, { is_required: false });
          continue;
        }
        // VAR with a default (:-, -) or a required VAR (:?, ?): created once, never overwritten.
        const required = split.operator.includes("?");
        if (!isPullRequestMagicVariable(split.variable)) parser.applicationVariable(split.variable, { value: required ? null : split.default, is_required: required });
        if (!split.default.includes("${")) continue;
        // The variables nested in the default.
        let searchPosition = 0;
        let nested = extractBalancedBraceContent(split.default, searchPosition);
        while (nested !== null) {
          const nestedSplit = splitOnOperatorOutsideNested(nested.content);
          const nestedName = nestedSplit !== null ? nestedSplit.variable : nested.content;
          // SERVICE_URL_* and SERVICE_FQDN_* are the magic variables' business.
          if (!(nestedName.startsWith("SERVICE_URL_") || nestedName.startsWith("SERVICE_FQDN_")) && !isPullRequestMagicVariable(nestedName)) {
            if (nestedSplit !== null) parser.applicationVariable(nestedSplit.variable, { value: nestedSplit.default });
            else parser.applicationVariable(nested.content);
          }
          searchPosition = nested.end + 1;
          if (searchPosition >= split.default.length) break;
          nested = extractBalancedBraceContent(split.default, searchPosition);
        }
        continue;
      }
      // "$VAR" without braces (and malformed input): the behaviour of older parser versions.
      let fallbackKey = originalKey;
      let fallbackValue = value;
      let required = false;
      if (value.includes(":-")) {
        fallbackValue = replaceVariables(value);
        fallbackKey = before(fallbackValue, ":");
        fallbackValue = after(fallbackValue, ":-");
      } else if (value.includes("-")) {
        fallbackValue = replaceVariables(value);
        fallbackKey = before(fallbackValue, "-");
        fallbackValue = after(fallbackValue, "-");
      } else if (value.includes(":?")) {
        fallbackValue = replaceVariables(value);
        fallbackKey = before(fallbackValue, ":");
        fallbackValue = after(fallbackValue, ":?");
        required = true;
      } else if (value.includes("?")) {
        fallbackValue = replaceVariables(value);
        fallbackKey = before(fallbackValue, "?");
        fallbackValue = after(fallbackValue, "?");
        required = true;
      }
      if (value === fallbackValue) {
        // No default: the variable is created empty and the service gets its saved value.
        const parsedKeyValue = replaceVariables(fallbackValue);
        const variable = parser.applicationVariable(parsedKeyValue, { is_required: required });
        environment.set(parsedKeyValue, variable?.value ?? null);
        continue;
      }
      parser.applicationVariable(fallbackKey, { value: fallbackValue, is_required: required });
    }

    const loadedKeys = parser.keys();
    // coolifyBranch(): a preview's is the pull request's ref.
    if (!loadedKeys.includes("COOLIFY_BRANCH")) coolifyEnvironments.set("COOLIFY_BRANCH", `"${isPullRequest ? `pull/${pullRequestId}/head` : (resource.git_branch ?? "")}"`);
    if (!loadedKeys.includes("COOLIFY_RESOURCE_UUID")) coolifyEnvironments.set("COOLIFY_RESOURCE_UUID", resource.uuid);
    if (!loadedKeys.includes("COOLIFY_CONTAINER_NAME")) coolifyEnvironments.set("COOLIFY_CONTAINER_NAME", containerName);

    // A preview reads the domains of the preview the deployment names.
    let domains = resource.build_pack !== "dockercompose" ? new PhpArray() : isPullRequest ? phpJsonDecodeArray(deploymentPreview?.docker_compose_domains ?? null) : parser.domains();
    const fqdnsText = getComposeServiceDomainString(domains, serviceName);
    // SERVICE_URL_<NAME> and SERVICE_FQDN_<NAME> of every service with a domain.
    if (resource.build_pack === "dockercompose") {
      for (const [forServiceName, domain] of domains) {
        let parsedDomain = composeDomainEntryString(domain);
        const serviceEnvKey = normalizeComposeServiceName(String(forServiceName)).toUpperCase();
        if (!blank(parsedDomain)) {
          parsedDomain = (parsedDomain ?? "").split(",")[0] ?? "";
          const { url, host } = urlWithoutPort(parsedDomain);
          coolifyEnvironments.set(`SERVICE_URL_${serviceEnvKey}`, url);
          coolifyEnvironments.set(`SERVICE_FQDN_${serviceEnvKey}`, host);
          // A preview uses its own domains; the stored variables belong to the main application.
          if (!isPullRequest) parser.syncServiceUrlVariables(serviceEnvKey, url, host);
        } else if (!isPullRequest) {
          parser.syncServiceUrlVariables(serviceEnvKey, null, null);
        }
      }
    } else {
      domains = new PhpArray();
    }
    let fqdns = !blank(fqdnsText) ? (fqdnsText ?? "").split(",") : null;
    // The preview's own domains, generated from the application's when it has none yet.
    if (fqdns !== null && isPullRequest) {
      const previewDomains = phpJsonDecodeArray(deploymentPreview?.docker_compose_domains ?? null);
      if (previewDomains.size > 0) {
        const found = getComposeServiceDomainString(previewDomains, serviceName);
        fqdns = phpTruthy(found) ? (found ?? "").split(",").map((fqdn) => trim(fqdn)).filter((fqdn) => phpTruthy(fqdn)) : [];
      } else if (deploymentPreview) {
        const generatedDomains = fqdns.map((fqdn) =>
          generatedPreviewDomain(fqdn, options.previewUrlTemplate ?? null, pullRequestId, resource.domain_port_overrides, (options.newPublicId ?? (() => ""))()),
        );
        fqdns = generatedDomains.map((generated) => generated.url);
        const overrides: Record<string, number> = {};
        for (const generated of generatedDomains) if (generated.port !== null) overrides[generated.url] = generated.port;
        // The saving hook of the preview's fqdn.
        const normalized = normalizeDomainPortOverrides(fqdns.join(",") === "" ? null : fqdns.join(","), overrides);
        deploymentPreview.fqdn = normalized.fqdn;
        deploymentPreview.domain_port_overrides = normalized.overrides;
      }
    }

    const defaults = defaultLabels({ uuid: resource.uuid, name: containerName, projectName: context.projectName, resourceName: resource.name, pullRequestId, type: "application", environment: context.environmentName });
    const isDatabase = isDatabaseImage(image, service);
    if (!isDatabase && fqdns !== null && fqdns.length > 0) {
      coolifyEnvironments.set("COOLIFY_URL", fqdns.map(getFqdnWithoutPort).join(","));
      coolifyEnvironments.set("COOLIFY_FQDN", fqdns.map(getHostWithoutPort).join(","));
    }
    // coolifyDefaultEnvironmentVariables(), without the keys the user defines.
    if (settings.include_coolify_default_variables !== false) {
      const userDefinedKeys = new Set<string>([...loadedKeys, ...environment.keys().map(String)]);
      const defaultVariables: [string, string][] = [["COOLIFY_APP_NAME", resource.name], ["COOLIFY_PROJECT_NAME", context.projectName], ["COOLIFY_ENVIRONMENT_NAME", context.environmentName], ["COOLIFY_SERVER_IP", server.ip]];
      for (const [key, value] of defaultVariables) if (!userDefinedKeys.has(key)) coolifyEnvironments.set(key, escapeDollarSign(value));
    }
    if (environment.size > 0) {
      const filtered = new PhpArray();
      for (const [key, original] of environment) {
        if (String(key).startsWith("SERVICE_FQDN_")) continue;
        let value = original;
        let isValueFromDatabase = false;
        if (value === "" && !(isPullRequest && String(key).startsWith("SERVICE_URL_"))) {
          // An empty value takes the saved one, when there is one. Null stays null: the variable is unset.
          // A preview uses its preview variables; a public one not those that still have the production value.
          let saved = isPullRequest ? parser.findPreview(String(key)) : parser.findProduction(String(key));
          if (saved && isPublicPullRequest && (parser.findProduction(String(key))?.value ?? null) === saved.value) saved = undefined;
          if (saved && saved.value !== null && saved.value !== "") {
            value = saved.value;
            isValueFromDatabase = true;
          }
        }
        // {{team.VAR}} and the like: the literal text in `environment:` would win over the resolved value of the .env file.
        // A public preview resolves them only in its own variables, not in the compose file of the pull request.
        if (typeof value === "string" && value.includes("{{") && (isValueFromDatabase || !isPublicPullRequest)) {
          const trimmed = trim(value);
          value = context.resolveSharedVariables ? context.resolveSharedVariables(trimmed) : trimmed;
        }
        filtered.set(key, value);
      }
      environment = filtered;
    }

    let serviceLabels = merge(labels, PhpArray.list(defaults));
    if (serviceLabels.size > 0 && settings.is_container_label_escape_enabled) {
      serviceLabels = PhpArray.from(serviceLabels.entries().map(([key, value]) => [key, escapeDollarSign(phpString(value))] as const));
    }
    if (!isDatabase && fqdns !== null && fqdns.length > 0) {
      const exact = server.generateExactLabels;
      const domainServiceName = findComposeServiceName(serviceName, domains.keys().map(String));
      const composeRedirect = domainServiceName === null ? null : dataGet(domains.get(domainServiceName) ?? null, "redirect");
      const redirectDirection = typeof composeRedirect === "string" && ["www", "non-www", "both"].includes(composeRedirect) ? composeRedirect : "both";
      const onlyPort = firstDockerComposeServicePort(service);
      if (!useNetworkMode && (!exact || server.proxyType === "TRAEFIK")) serviceLabels = addTraefikDockerNetworkLabel(serviceLabels, baseNetwork);
      const plainLabels = (): PhpValue[] => serviceLabels.values().map((label) => (label instanceof PhpArray ? (Object.fromEntries(label.entries().map(([key, value]) => [String(key), phpString(value)])) as unknown as PhpValue) : label));
      // A preview's labels: its own router names, its network, all its domains noindex, its own ports.
      const previewForPorts = isPullRequest ? pullRequestPreview : null;
      const common = {
        uuid: isPullRequest ? `${uuid}-${pullRequestId}` : uuid,
        domains: fqdns,
        isForceHttpsEnabled: settings.is_force_https_enabled,
        isPermanentRedirectEnabled: settings.is_permanent_redirect_enabled,
        isGzipEnabled: settings.is_gzip_enabled,
        isStripprefixEnabled: settings.is_stripprefix_enabled,
        serviceName,
        onlyPort,
        domainPortOverrides: (isPullRequest ? previewForPorts?.domain_port_overrides : resource.domain_port_overrides) ?? {},
        noindexDomains: isPullRequest ? fqdns : noindexDomainsOf(resource.noindex_domains),
        redirectDirection,
      };
      const labelDependencies = context.labels ?? DEFAULT_LABEL_DEPENDENCIES;
      const traefik = (): string[] =>
        fqdnLabelsForTraefik({ ...common, serviceLabels: plainLabels(), image, certificateResolver: traefikCertificateResolver({ traefikCertificateResolver: server.traefikCertificateResolver }, settings.traefik_certificate_resolver) }, labelDependencies);
      const caddy = (): string[] =>
        fqdnLabelsForCaddy(
          { ...common, network: isPullRequest ? `${context.destinationNetwork}-${pullRequestId}` : context.destinationNetwork, serviceLabels: plainLabels(), predefinedPort: null, isTrafficAnalyticsEnabled: server.isTrafficAnalyticsEnabled, supportsLogAppend: server.caddySupportsLogAppend },
          labelDependencies,
        );
      if (exact) {
        if (server.proxyType === "TRAEFIK") serviceLabels = merge(serviceLabels, PhpArray.list(traefik()));
        else if (server.proxyType === "CADDY") serviceLabels = merge(serviceLabels, PhpArray.list(caddy()));
      } else {
        serviceLabels = merge(serviceLabels, PhpArray.list(traefik()));
        serviceLabels = merge(serviceLabels, PhpArray.list(caddy()));
      }
    }

    // data_forget($service, 'volumes.*.content') …, 'exclude_from_hc'
    if (service instanceof PhpArray) {
      const cleaned = service.clone();
      const serviceVolumes = cleaned.get("volumes");
      if (serviceVolumes instanceof PhpArray) cleaned.set("volumes", PhpArray.from(serviceVolumes.entries().map(([key, volume]) => [key, forgetVolumeFields(volume)] as const)));
      cleaned.delete("exclude_from_hc");
      service = cleaned;
    }

    const payload = merge(collect(service), PhpArray.from<PhpValue>([["container_name", containerName], ["restart", restart], ["labels", serviceLabels]]));
    // A security update of this service, while the compose file still names the image it replaced.
    const imageOverride = composeImageOverride(resource, serviceName, image === "" ? null : image);
    if (imageOverride !== null) payload.set("image", imageOverride);
    if (!useNetworkMode) payload.set("networks", networksTemp);
    if (ports.size > 0) payload.set("ports", ports);
    if (volumesParsed.size > 0) payload.set("volumes", PhpArray.from(volumesParsed.entries().map(([key, volume]) => [key, forgetVolumeFields(volume)] as const)));
    if (environment.size > 0 || coolifyEnvironments.size > 0) {
      // preserveLegacyDockerComposeNullAssignments(): variables that were saved as "KEY=" before null was kept.
      for (const row of legacyNullKeys) {
        const key = row.key;
        if (!row.preserve_compose_null || row.value !== null || !environment.has(key)) continue;
        const value = environment.get(key) ?? null;
        if (value === null || value === `$${key}`) {
          environment.set(key, "");
          continue;
        }
        if (typeof value !== "string" || !value.startsWith("${")) continue;
        const reference = extractBalancedBraceContent(value);
        if (reference === null || reference.end !== value.length - 1) continue;
        if ((splitOnOperatorOutsideNested(reference.content)?.variable ?? reference.content) === key) environment.set(key, "");
      }
      payload.set("environment", merge(environment, coolifyEnvironments, serviceNameVariables));
    }
    if (phpTruthy(logging)) payload.set("logging", logging);
    if (renamesServices) {
      const renamed = new PhpArray();
      for (const [condition, dependency] of dependsOn) {
        if (typeof condition === "number" || isNumeric(String(condition))) renamed.set(condition, addPreviewDeploymentSuffix(phpString(dependency), pullRequestId));
        else renamed.set(addPreviewDeploymentSuffix(String(condition), pullRequestId), dependency);
      }
      if (dependsOn.size > 0) payload.set("depends_on", renamed);
    } else if (dependsOn.size > 0) payload.set("depends_on", dependsOn);
    // Coolify's .env file, so that the application's variables reach its containers.
    payload.set("env_file", composeEnvFilesWithCoolifyEnv(dataGet(service, "env_file")));
    // A service that is built and names no image gets an image per commit, which a rollback starts again.
    const hasBuild = dataGet(service, "build") !== null;
    const hasImage = dataGet(service, "image") !== null;
    if (hasBuild && !hasImage && phpTruthy(options.commit ?? null)) payload.set("image", `${uuid}_${serviceName}:${isPullRequest ? `pr-${pullRequestId}` : (options.commit ?? "").slice(0, 128)}`);
    // A preview keeps the Compose service names, which other Compose files and start commands use: its own
    // project and network isolate it — unless it shares a network with production (renamesPreviewComposeServices()).
    parsedServices.set(renamesServices ? addPreviewDeploymentSuffix(serviceName, pullRequestId) : serviceName, payload);
  }
  // The preview mounts its own volumes instead of these external and network volumes, so it does not declare them.
  for (const source of previewOwnVolumes) topLevelVolumes.delete(source);

  // services, volumes, networks, configs, secrets — the empty sections left out.
  const topLevel = new PhpArray();
  topLevel.set("services", parsedServices);
  const sections: [string, PhpArray][] = [["volumes", topLevelVolumes], ["networks", topLevelNetworks], ["configs", topLevelConfigs], ["secrets", topLevelSecrets]];
  for (const [name, section] of sections) if (section.size > 0) topLevel.set(name, section);

  // A preview parse keeps the Compose fields of the application: a preview can use the Compose file of its pull request.
  if (!isPullRequest) resource.docker_compose = dumpYaml(deepClone(topLevel), 10, 2);

  // docker_compose_raw loses `content:` (and is_directory) of its volumes, so that the content is applied once.
  try {
    const originalYaml = parseDockerComposeYaml(originalCompose ?? "");
    const cleanedYaml = deepClone(originalYaml);
    const cleanedServices = dataGet(cleanedYaml, "services");
    if (cleanedServices instanceof PhpArray) {
      for (const service of cleanedServices.values()) {
        const serviceVolumes = service instanceof PhpArray ? service.get("volumes") : undefined;
        if (!(serviceVolumes instanceof PhpArray)) continue;
        for (const volume of serviceVolumes.values()) {
          if (!(volume instanceof PhpArray)) continue;
          volume.delete("content");
          volume.delete("isDirectory");
          volume.delete("is_directory");
        }
      }
    }
    if (!isPullRequest && !phpIdentical(originalYaml, cleanedYaml)) {
      resource.docker_compose_raw = removeComposeVolumeFieldsPreservingComments(originalCompose ?? "", cleanedYaml, ["content", "isDirectory", "is_directory"]);
    }
  } catch {
    // The raw file stays as it is.
  }

  // syncDockerComposeEnvironmentVariableRequiredState(): production and preview variables.
  const requiredSource = resource.docker_compose_raw ?? resource.docker_compose;
  for (const row of keepsApplicationRows ? [] : [...parser.production(), ...store.environmentVariables().filter((variable) => variable.is_preview)]) {
    const required = !(row.preserve_compose_null && row.value === null) && dockerComposeEnvironmentVariableIsRequired(requiredSource, row.key);
    if (row.is_required !== required) row.is_required = required;
  }

  return { compose: topLevel, warnings: parser.warnings };
}

/**
 * Application::loadComposeFile() once the file is read from the repository: the file checked, stored as
 * docker_compose_raw and parsed, and the domains re-keyed to the services that are left (reconcileDockerComposeDomains).
 * Throws Coolify's RuntimeException for an empty file and its DeploymentException for one it refuses; the caller
 * restores docker_compose_location and base_directory then, as Coolify does.
 */
export function loadApplicationComposeFile(store: ApplicationComposeStore, context: ApplicationComposeContext, content: string): ApplicationComposeResult {
  const application = store.application;
  const workdir = (application.base_directory ?? "").replace(/\/+$/, "");
  const composeFile = application.docker_compose_location ?? "";
  if (!phpTruthy(content)) {
    throw new ApplicationComposeError(
      `Docker Compose file at ${workdir}${composeFile} (branch: ${application.git_branch ?? ""}) is empty.<br><br>Check that the file in the repository has content and that your changes are committed and pushed.`,
      "RuntimeException",
    );
  }
  try {
    validateDockerComposeForInjection(content);
  } catch (error) {
    throw new ApplicationComposeError(
      escapeHtml(`The Docker Compose file at ${workdir}${composeFile} (branch: ${application.git_branch ?? ""}) is not safe to use, so Freeploy did not load it. ${(error as Error).message}`),
      "App\\Exceptions\\DeploymentException",
    );
  }
  application.docker_compose_raw = content;
  const parsed = parseApplicationCompose(store, context);
  if (phpTruthy(application.docker_compose_domains)) {
    const services = dataGet(parsed.compose, "services");
    const serviceNames = services instanceof PhpArray ? services.keys().map(String) : [];
    if (serviceNames.length > 0) {
      const rekeyed = rekeyComposeDomainsToServiceNames(phpJsonDecodeArray(application.docker_compose_domains), serviceNames);
      const kept = PhpArray.from(rekeyed.entries().filter(([key]) => findComposeServiceName(String(key), serviceNames) !== null));
      application.docker_compose_domains = kept.size > 0 ? phpJsonEncodeArray(kept) : null;
    }
  }
  return parsed;
}

/** preferredComposeServiceNamesFromDomainKeys(): per group of twin keys, the first one with a separator. */
function preferredComposeServiceNamesFromDomainKeys(domainKeys: readonly string[]): string[] {
  const groups = new Map<string, string[]>();
  for (const key of domainKeys) groups.set(normalizeComposeServiceName(key), [...(groups.get(normalizeComposeServiceName(key)) ?? []), key]);
  return [...groups].map(([normalized, keys]) => {
    const unique = [...new Set(keys)];
    return unique.find((key) => key !== normalized) ?? unique[0] ?? "";
  });
}

export interface PreviewComposeDomains {
  docker_compose_domains: string;
  fqdn: string | null;
  domain_port_overrides: Record<string, number> | null;
}

/**
 * ApplicationPreview::generate_preview_fqdn_compose(): the domain of every Compose service of the preview, from the
 * application's through the preview URL template. Its service names come from a pull request parse that names no
 * preview (composeServiceNamesForPreview()), which runs on the store as Coolify's does. With `keepExistingDomains` a
 * service keeps the preview domain it has. What the preview's row is saved with is returned.
 */
export function generatePreviewFqdnCompose(
  store: ApplicationComposeStore,
  context: ApplicationComposeContext,
  preview: ApplicationComposePreview,
  options: Pick<ApplicationComposeOptions, "publicPullRequests" | "previewUrlTemplate" | "newPublicId"> & { generateWithoutApplicationDomain?: boolean; keepExistingDomains?: boolean },
): PreviewComposeDomains {
  const application = store.application;
  const pullRequestId = preview.pull_request_id;
  let applicationDomains = phpJsonDecodeArray(application.docker_compose_domains);
  let previewDomains = phpJsonDecodeArray(preview.docker_compose_domains);

  // composeServiceNamesForPreview(): the services that are no database, the legacy "-pr-<id>" suffix taken off.
  const parsed = parseApplicationCompose(store, context, { pullRequestId, preview: null, pullRequestPreview: preview, publicPullRequests: options.publicPullRequests ?? false, previewUrlTemplate: options.previewUrlTemplate ?? null, ...(options.newPublicId ? { newPublicId: options.newPublicId } : {}) });
  const parsedServices = dataGet(parsed.compose, "services", new PhpArray());
  const renames = renamesPreviewComposeServices(application, store.settings);
  const composeServiceNames: string[] = [];
  for (const [serviceName, service] of parsedServices instanceof PhpArray ? parsedServices.entries() : []) {
    const image = dataGet(service, "image");
    if (isDatabaseImage(typeof image === "string" ? image : image === null ? null : phpString(image))) continue;
    let name = String(serviceName);
    if (renames) {
      const suffix = `-pr-${pullRequestId}`;
      const at = name.lastIndexOf(suffix);
      if (at !== -1) name = name.slice(0, at) + name.slice(at + suffix.length);
    }
    if (!composeServiceNames.includes(name)) composeServiceNames.push(name);
  }

  // Canonical compose names first; leftover domain-map twins collapse when the parse is empty.
  const domainKeys = [...applicationDomains.keys(), ...previewDomains.keys()].map(String);
  const unmappedDomainKeys = domainKeys.filter((key) => findComposeServiceName(key, composeServiceNames) === null);
  const knownServiceNames = [...new Set([...composeServiceNames, ...preferredComposeServiceNamesFromDomainKeys(composeServiceNames.length === 0 ? domainKeys : unmappedDomainKeys)])];
  applicationDomains = rekeyComposeDomainsToServiceNames(applicationDomains, knownServiceNames);
  previewDomains = rekeyComposeDomainsToServiceNames(previewDomains, knownServiceNames);
  // Every non-database compose service has a domain slot (empty if unset).
  for (const serviceName of composeServiceNames) if (!applicationDomains.has(serviceName)) applicationDomains.set(serviceName, PhpArray.from<PhpValue>([["domain", ""]]));
  const serviceNames = [...new Set([...applicationDomains.keys().map(String), ...composeServiceNames])];

  let dockerComposeDomains = new PhpArray();
  let previewPortOverrides: Record<string, number> = {};
  for (const serviceName of serviceNames) {
    const existing = options.keepExistingDomains ? normalizeDomainPortOverrides(getComposeServiceDomainString(previewDomains, serviceName), preview.domain_port_overrides) : { fqdn: null, overrides: null };
    if (!blank(existing.fqdn)) {
      dockerComposeDomains = putComposeServiceDomain(dockerComposeDomains, serviceName, existing.fqdn, serviceNames);
      previewPortOverrides = { ...previewPortOverrides, ...(existing.overrides ?? {}) };
      continue;
    }
    let domainString = getComposeServiceDomainString(applicationDomains, serviceName);
    if (!phpTruthy(domainString) && options.generateWithoutApplicationDomain) domainString = generateUrl(context.server, `${slug(serviceName)}-${application.uuid}`);
    if (!phpTruthy(domainString)) {
      dockerComposeDomains = putComposeServiceDomain(dockerComposeDomains, serviceName, "", serviceNames);
      continue;
    }
    const previewDomainsOfService: string[] = [];
    for (const domain of (domainString ?? "").split(",").map((d) => trim(d))) {
      if (!phpTruthy(domain)) continue;
      const generated = generatedPreviewDomain(domain, options.previewUrlTemplate ?? null, pullRequestId, application.domain_port_overrides, (options.newPublicId ?? (() => ""))());
      previewDomainsOfService.push(generated.url);
      if (generated.port !== null) previewPortOverrides[generated.url] = generated.port;
    }
    dockerComposeDomains = putComposeServiceDomain(dockerComposeDomains, serviceName, previewDomainsOfService.length > 0 ? previewDomainsOfService.join(",") : "", serviceNames);
  }
  // Drop any leftover twin keys that were not rewritten above.
  dockerComposeDomains = rekeyComposeDomainsToServiceNames(dockerComposeDomains, serviceNames);
  const allDomains = dockerComposeDomains
    .values()
    .map((entry) => composeDomainEntryString(entry))
    .filter((domain): domain is string => phpTruthy(domain))
    .flatMap((domain) => domain.split(","))
    .join(",");
  // The saving hook of a changed fqdn.
  const normalized = normalizeDomainPortOverrides(allDomains !== "" ? allDomains : null, Object.keys(previewPortOverrides).length > 0 ? previewPortOverrides : null);
  return { docker_compose_domains: phpJsonEncodeArray(dockerComposeDomains), fqdn: normalized.fqdn, domain_port_overrides: normalized.overrides };
}

/**
 * ApplicationPreview's forceDeleting hook, for a Compose application: the volumes the parser generated for the preview,
 * "<uuid>_<volume>-pr-<id>" of the top-level volumes of a pull request parse (generatedComposeVolumeNames()). The parse
 * runs on the store, as Coolify's does.
 */
export function previewComposeVolumeNames(store: ApplicationComposeStore, context: ApplicationComposeContext, pullRequestId: number, options: Pick<ApplicationComposeOptions, "pullRequestPreview" | "publicPullRequests" | "previewUrlTemplate"> = {}): string[] {
  const parsed = parseApplicationCompose(store, context, { pullRequestId, preview: null, ...options });
  const volumes = dataGet(parsed.compose, "volumes", new PhpArray());
  const prefix = `${store.application.uuid}${(Math.trunc(Number(store.application.compose_parsing_version)) || 0) >= 3 ? "_" : "-"}`;
  const suffix = addPreviewDeploymentSuffix("", pullRequestId);
  const names: string[] = [];
  for (const [rawKey, volume] of volumes instanceof PhpArray ? volumes.entries() : []) {
    const key = String(rawKey);
    if (isComposeExternalVolume(volume)) continue;
    if (phpString(dataGet(volume, "name", key)) !== key) continue;
    if (key.length <= (prefix + suffix).length || !key.startsWith(prefix) || !key.endsWith(suffix) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(key)) continue;
    if (!names.includes(key)) names.push(key);
  }
  return names;
}

/** Laravel's e(): htmlspecialchars with ENT_QUOTES. */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}
