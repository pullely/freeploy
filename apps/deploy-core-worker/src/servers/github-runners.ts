// Derived from coollabsio/coolify@91b7e3e:app/Enums/{GithubRunnerStatus,GithubRunnerDockerMode}.php,
// app/Models/GithubRunnerConfig.php (registeredLabels, matchesLabels, runnerImage), app/Models/GithubApp.php
// (missingRunnerRequirements), app/Models/GithubRunnerExecution.php (workflowJobUrl), app/Livewire/Server/GithubRunners.php
// (RESERVED_LABELS, parseLabels, rules), app/Actions/Server/InstallSysbox.php, app/Services/GithubRunner/GithubRunnerApi.php
// and config/constants.php (github_runner) (Apache-2.0), modified.
//
// DP-222: what GitHub Actions runners share — the status and Docker mode enums, the labels a configuration registers and
// matches, what a GitHub App misses to run them, the settings form's rules, InstallSysbox's checks and commands, and the
// organization runner API (GithubRunnerApi) over the App's installation token. The token is asked for by each call that
// needs it and never leaves this module's requests; nothing here logs a token or a JIT configuration.
import { base64Encode, phpTrim, rawurlencode } from "../deployments/php.js";
import type { Rule, Rules } from "../api-v1/rules.js";
import { DOCKER_IMAGE_NAME_PATTERN } from "../applications/validation.js";
import type { GithubAppCredentials, SourceHttp } from "../sources/github.js";

// ── config/constants.php (github_runner) ─────────────────────────────────────────────────────────────────

/** GitHub stops sending jobs to runners that are more than 30 days behind, so the default follows "latest". */
export const GITHUB_RUNNER_IMAGE = "ghcr.io/actions/actions-runner:latest";
export const GITHUB_RUNNER_DIND_IMAGE = "docker:29.8-dind";
export const SYSBOX_VERSION = "0.7.1";
export const SYSBOX_CHECKSUMS: Readonly<Record<string, string>> = {
  amd64: "9d6d5484f980d0a17f86c492c1262015c2afb66280bdb97215b79fde6a0261c5",
  arm64: "04ca894ae0b53f0fa54eaacc173ce40363c9a95ea5450f773716a84ef650a69b",
};

// ── GithubRunnerStatus, GithubRunnerDockerMode ───────────────────────────────────────────────────────────

export const RUNNER_STATUSES = ["queued", "provisioning", "idle", "running", "completed", "failed", "cancelled", "timed_out"] as const;
export type RunnerStatus = (typeof RUNNER_STATUSES)[number];
/** GithubRunnerStatus::active(): states that still need work. */
export const ACTIVE_STATUSES: readonly RunnerStatus[] = ["queued", "provisioning", "idle", "running"];
/** GithubRunnerStatus::occupying(): states in which a runner container exists on a server. */
export const OCCUPYING_STATUSES: readonly RunnerStatus[] = ["provisioning", "idle", "running"];
export const isActiveStatus = (s: string): boolean => (ACTIVE_STATUSES as readonly string[]).includes(s);

/** GithubRunnerStatus::label() */
export function runnerStatusLabel(s: RunnerStatus): string {
  if (s === "idle") return "Waiting for job";
  if (s === "timed_out") return "Timed out";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** github-runner-executions.blade.php: the badge type of a status. */
export function runnerStatusBadge(s: RunnerStatus, conclusion: string | null): "success" | "neutral" | "error" | "warning" {
  if (s === "completed") return conclusion === "success" ? "success" : "neutral";
  if (s === "failed" || s === "timed_out") return "error";
  if (s === "cancelled") return "neutral";
  return "warning";
}

export const DOCKER_MODES = ["dind", "sysbox", "none"] as const;
export type DockerMode = (typeof DOCKER_MODES)[number];

// ── Labels ───────────────────────────────────────────────────────────────────────────────────────────────

/** GithubRunnerConfig::DEFAULT_LABELS: what every runner registers besides the custom labels. */
export const DEFAULT_RUNNER_LABELS = ["self-hosted", "linux"] as const;
/** GithubRunners::RESERVED_LABELS: labels GitHub or the runner already set. */
export const RESERVED_RUNNER_LABELS = ["self-hosted", "linux", "x64", "arm64", "arm", "windows", "macos"] as const;

/** PHP's strtolower(): ASCII only. */
export const asciiLower = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

const NUMERIC = /^[ \t\n\r\v\f]*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?[ \t\n\r\v\f]*$/;
/** PHP 8's loose == of two strings: numerically when both are numeric strings. */
const looseEqual = (a: string, b: string): boolean => a === b || (NUMERIC.test(a) && NUMERIC.test(b) && Number(a) === Number(b));
/** array_unique() (SORT_STRING) / Collection::unique() (SORT_REGULAR, `loose`): the first of equal values, in order. */
function uniqueStrings(values: readonly string[], loose = false): string[] {
  const out: string[] = [];
  for (const v of values) if (!out.some((o) => (loose ? looseEqual(o, v) : o === v))) out.push(v);
  return out;
}

/** GithubRunnerConfig::registeredLabels(): the defaults, then the custom labels in lower case, without repeats. */
export function registeredLabels(labels: readonly string[] | null): string[] {
  return uniqueStrings([...DEFAULT_RUNNER_LABELS, ...(labels ?? []).map(asciiLower)]);
}

/** GithubRunnerConfig::matchesLabels(): a custom label asked for, and every label asked for registered. */
export function matchesLabels(labels: readonly string[] | null, requested: readonly unknown[]): boolean {
  const asked = requested.map((l) => asciiLower(String(l)));
  const custom = (labels ?? []).map(asciiLower);
  if (!asked.some((l) => custom.includes(l))) return false;
  const registered = registeredLabels(labels);
  return asked.every((l) => registered.includes(l));
}

/** A refusal of the settings form: the field's message (a ValidationException), or a toast (handleError). */
export class RunnerFormError extends Error {
  constructor(
    message: string,
    readonly field: string | null = null,
  ) {
    super(message);
  }
}

export const GITHUB_RUNNER_MESSAGES = {
  saved: "GitHub runner settings saved.",
  enabled: "GitHub runners enabled.",
  disabled: "GitHub runners disabled. Running jobs continue until they finish.",
  cancelled: "Runner cancelled.",
  needsBuildRole: "GitHub Actions runners need a server with the Builds only or Deployments and builds role.",
  appNotReady: "The GitHub App is not ready for runners. Freeploy cannot take workflow jobs until you update its permissions on GitHub.",
  defaultGroup: "Runners use the Default runner group of the organization. Check which repositories can use that group on GitHub.",
  sysboxMissing: "Sysbox is not installed on this server. Install it, then save again.",
  customLabel: 'Add at least one custom label, for example "coolify". Freeploy only takes jobs that ask for a custom label.',
  disabledByUser: "Runners were disabled on this server.",
  cancelledByUser: "Cancelled by a user.",
  /** Freeploy's: the page's SSH and Workflow actions need the SSH executor. */
  sshUnavailable: "This needs the SSH executor, which is not available yet.",
} as const;

/** The label's message of parseLabels(). */
export const invalidLabelMessage = (label: string): string => `The label "${label}" can only contain letters, numbers, dots, dashes, and underscores.`;

/** GithubRunners::parseLabels(): the custom labels of the comma-separated text, in lower case, without repeats. */
export function parseLabels(text: string): string[] {
  // collect(explode(','))->map(strtolower(trim()))->filter()->unique(): filter() drops "" and "0".
  const labels = uniqueStrings(
    text
      .split(",")
      .map((l) => asciiLower(phpTrim(l)))
      .filter((l) => l !== "" && l !== "0"),
    true,
  );
  for (const label of labels) if (!/^[a-z0-9][a-z0-9._-]{0,99}$/.test(label)) throw new RunnerFormError(invalidLabelMessage(label), "labels");
  const custom = labels.filter((l) => !(RESERVED_RUNNER_LABELS as readonly string[]).includes(l));
  if (custom.length === 0) throw new RunnerFormError(GITHUB_RUNNER_MESSAGES.customLabel, "labels");
  return custom;
}

/** DockerImageFormat (no variable tags), as the runner image's rule: Coolify's two messages. */
const runnerImageFormat: Rule = {
  closure: (value) => {
    const invalid = "The runner image format is invalid. Use image:tag or image@sha256:hash format.";
    if (typeof value !== "string") return [invalid];
    if (/:sha256?:/i.test(value)) return ["The runner image must use @ before sha256 digest (e.g., image@sha256:hash, not image:sha256:hash)."];
    let imageName = value;
    let tag: string | null = null;
    const digest = /^(.+)@sha256:([a-f0-9]{64})$/i.exec(value);
    if (digest) imageName = digest[1]!;
    else {
      const lastSlash = value.lastIndexOf("/");
      const tagColon = value.indexOf(":", lastSlash === -1 ? 0 : lastSlash + 1);
      if (tagColon !== -1) {
        imageName = value.slice(0, tagColon);
        tag = value.slice(tagColon + 1);
      }
    }
    const nameOk = phpTrim(imageName) === "" || DOCKER_IMAGE_NAME_PATTERN.test(imageName);
    const tagOk = tag === null || phpTrim(tag) === "" || /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag);
    return nameOk && tagOk ? [] : [invalid];
  },
};

/** GithubRunners::rules(), for validateRules() with Livewire's options. */
export function runnerFormRules(appIds: ReadonlyArray<string | number>): Rules {
  return [
    ["githubAppId", ["required", "integer", { in: appIds.map(String) }]],
    ["labels", ["required", "string", "max:1000"]],
    ["maxRunners", ["required", "integer", "min:1", "max:32"]],
    ["dockerMode", ["required", { in: DOCKER_MODES }]],
    ["runnerImage", ["nullable", "string", "max:255", runnerImageFormat]],
    ["cpuLimit", ["nullable", "string", { regex: /^\d+(\.\d+)?$/ }]],
    ["memoryLimit", ["nullable", "string", { regex: /^\d+[bkmg]?$/i }]],
    ["capacityWaitTimeout", ["required", "integer", "min:1", "max:1440"]],
    ["idleTimeout", ["required", "integer", "min:1", "max:1440"]],
    ["jobTimeout", ["required", "integer", "min:1", "max:7200"]],
    ["isDedicated", ["required", "boolean"]],
    ["allowPullRequests", ["required", "boolean"]],
  ];
}

/** GithubRunnerConfig::runnerImage() */
export const runnerImageOf = (image: string | null): string => (image !== null && phpTrim(image) !== "" ? image : GITHUB_RUNNER_IMAGE);

// ── GithubApp ────────────────────────────────────────────────────────────────────────────────────────────

/** The App columns the runner checks read. */
export interface RunnerAppPermissions {
  organization: string | null;
  organization_self_hosted_runners: string | null;
  actions: string | null;
  webhook_events: unknown;
}

const blankString = (v: string | null): boolean => v === null || phpTrim(v) === "";

/** The webhook_events column (json cast): its list. */
export function webhookEventsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? Object.values(parsed) : [];
    } catch {
      return [];
    }
  }
  return value && typeof value === "object" ? Object.values(value) : [];
}

/** GithubApp::missingRunnerRequirements() */
export function missingRunnerRequirements(app: RunnerAppPermissions): string[] {
  const missing: string[] = [];
  if (blankString(app.organization)) missing.push("An organization (runners are registered at organization level)");
  if (app.organization_self_hosted_runners !== "write") missing.push('Organization permission "Self-hosted runners": write');
  if (app.actions !== "read" && app.actions !== "write") missing.push('Repository permission "Actions": read');
  if (!webhookEventsOf(app.webhook_events).includes("workflow_job")) missing.push('Webhook event "Workflow job"');
  return missing;
}

/** GithubRunnerExecution::workflowJobUrl(): only an https:// link. */
export function workflowJobUrl(url: string | null): string | null {
  const u = phpTrim(url ?? "");
  return u.startsWith("https://") ? u : null;
}

// ── InstallSysbox ────────────────────────────────────────────────────────────────────────────────────────

export const SYSBOX_RUNTIME = "sysbox-runc";
const MINIMUM_KERNEL = [5, 12] as const;
const DAEMON_CONFIG = "/etc/docker/daemon.json";

export const SYSBOX_MESSAGES = {
  notDebian:
    "Automatic Sysbox installation is only available on Debian and Ubuntu servers. Install Sysbox manually: https://github.com/nestybox/sysbox/blob/master/docs/user-guide/install-package.md",
  architecture: (a: string) => `Sysbox packages are not available for the ${a} architecture.`,
  kernel: (k: string) => `Sysbox needs Linux kernel 5.12 or newer. This server runs ${k}.`,
  daemonJson: `${DAEMON_CONFIG} is not a valid JSON object. Fix it, then install Sysbox again.`,
  bridge: "Could not read the address of the default Docker bridge network.",
} as const;

export class SysboxError extends Error {}

/** InstallSysbox::installedCheckCommand(): the Docker runtimes, when the Sysbox services run and FUSE 3 is there. */
export const SYSBOX_INSTALLED_CHECK = "systemctl is-active --quiet sysbox-mgr sysbox-fs && test -x /usr/bin/fusermount3 && docker info --format '{{range $name, $runtime := .Runtimes}}{{$name}} {{end}}'";

/** InstallSysbox::isInstalled() over the check's output (null when it failed). */
export const sysboxInstalledFrom = (output: string | null): boolean => phpTrim(output ?? "").split(" ").includes(SYSBOX_RUNTIME);

/** InstallSysbox::isKernelSupported() */
export function isKernelSupported(kernel: string): boolean {
  const m = /^(\d+)\.(\d+)/.exec(kernel);
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > MINIMUM_KERNEL[0] || (major === MINIMUM_KERNEL[0] && minor >= MINIMUM_KERNEL[1]);
}

/** A value of json_decode($json) (objects as stdClass): an object keeps its keys in order. */
type JsonValue = null | boolean | string | { num: string } | { list: JsonValue[] } | { object: Map<string, JsonValue> };

/** json_decode($text) — undefined for text that is no JSON. */
function decodeJson(text: string): JsonValue | undefined {
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  let at = 0;
  const space = () => {
    while (at < text.length && " \t\n\r".includes(text[at]!)) at++;
  };
  const string = (): string => {
    const from = at++;
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    at++;
    return JSON.parse(text.slice(from, at)) as string;
  };
  const value = (): JsonValue => {
    space();
    const c = text[at]!;
    if (c === '"') return string();
    if (c === "{") {
      at++;
      const object = new Map<string, JsonValue>();
      space();
      while (text[at] !== "}") {
        const key = string();
        space();
        at++;
        object.set(key, value());
        space();
        if (text[at] === ",") at++;
        space();
      }
      at++;
      return { object };
    }
    if (c === "[") {
      at++;
      const list: JsonValue[] = [];
      space();
      while (text[at] !== "]") {
        list.push(value());
        space();
        if (text[at] === ",") at++;
        space();
      }
      at++;
      return { list };
    }
    for (const [word, constant] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(word, at)) {
        at += word.length;
        return constant;
      }
    }
    const lexeme = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(at))![0];
    at += lexeme.length;
    return { num: lexeme };
  };
  return value();
}

/** json_encode() of a number as json_decode() read it: an integer as written, a float in PHP's shortest form. */
function encodeNumber(lexeme: string): string {
  if (/^-?\d+$/.test(lexeme) && BigInt(lexeme) >= -(2n ** 63n) && BigInt(lexeme) < 2n ** 63n) return BigInt(lexeme).toString();
  const v = Number(lexeme);
  if (!Number.isFinite(v)) return "0";
  if (v === 0) return Object.is(v, -0) ? "-0" : "0";
  const [mantissa = "0", exp = "0"] = Math.abs(v).toExponential().split("e");
  const digits = mantissa.replace(".", "");
  const e = Number(exp);
  const sign = v < 0 ? "-" : "";
  if (e < -4 || e >= 15) return `${sign}${digits.charAt(0)}.${digits.length > 1 ? digits.slice(1) : "0"}e${e < 0 ? "-" : "+"}${Math.abs(e)}`;
  if (e < 0) return `${sign}0.${"0".repeat(-e - 1)}${digits}`;
  if (digits.length <= e + 1) return `${sign}${digits}${"0".repeat(e + 1 - digits.length)}`;
  return `${sign}${digits.slice(0, e + 1)}.${digits.slice(e + 1)}`;
}

/** A string as json_encode(JSON_UNESCAPED_SLASHES) writes it: every non-ASCII character escaped. */
const encodeString = (s: string): string => JSON.stringify(s).replace(/[\u0080-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** json_encode($value, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) */
function encodePretty(value: JsonValue, depth = 0): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return encodeString(value);
  const pad = "    ".repeat(depth + 1);
  const end = "    ".repeat(depth);
  if ("num" in value) return encodeNumber(value.num);
  if ("list" in value) return value.list.length === 0 ? "[]" : `[\n${value.list.map((v) => pad + encodePretty(v, depth + 1)).join(",\n")}\n${end}]`;
  if (value.object.size === 0) return "{}";
  return `{\n${[...value.object].map(([k, v]) => `${pad}${encodeString(k)}: ${encodePretty(v, depth + 1)}`).join(",\n")}\n${end}}`;
}

/** filled() of a decoded value. */
function filledJson(v: JsonValue | undefined): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === "string") return phpTrim(v) !== "";
  if (typeof v === "boolean") return true;
  if ("list" in v) return v.list.length > 0;
  return true;
}

/** The address pools Docker uses when "default-address-pools" is not set. */
function dockerDefaultAddressPools(): JsonValue {
  const pools: JsonValue[] = [];
  for (let octet = 17; octet <= 31; octet++) pools.push({ object: new Map<string, JsonValue>([["base", `172.${octet}.0.0/16`], ["size", { num: "16" }]]) });
  pools.push({ object: new Map<string, JsonValue>([["base", "192.168.0.0/16"], ["size", { num: "20" }]]) });
  return { list: pools };
}

/**
 * InstallSysbox::daemonConfigWithNetworkSettings(): the daemon configuration with "bip" and "default-address-pools" set
 * to what Docker already uses, or null when both are set. `bridge` is "<gateway> <subnet>" of the default bridge.
 */
export function daemonConfigWithNetworkSettings(currentConfig: string | null, bridge: string): string | null {
  const decoded = phpTrim(currentConfig ?? "") !== "" ? decodeJson(currentConfig!) : { object: new Map<string, JsonValue>() };
  if (!decoded || decoded === null || typeof decoded !== "object" || !("object" in decoded)) throw new SysboxError(SYSBOX_MESSAGES.daemonJson);
  const config = decoded.object;
  const hasBip = filledJson(config.get("bip"));
  const hasPools = filledJson(config.get("default-address-pools"));
  if (hasBip && hasPools) return null;
  if (!hasBip) {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3}) \d{1,3}(?:\.\d{1,3}){3}\/(\d{1,2})$/.exec(phpTrim(bridge));
    if (!m) throw new SysboxError(SYSBOX_MESSAGES.bridge);
    config.set("bip", `${m[1]}/${m[2]}`);
  }
  if (!hasPools) config.set("default-address-pools", dockerDefaultAddressPools());
  // Sysbox checks both keys with a regex that expects one key per indented line.
  return encodePretty(decoded) + "\n";
}

/** InstallSysbox::installCommands() */
export function sysboxInstallCommands(architecture: string, daemonConfig: string | null): string[] {
  const checksum = SYSBOX_CHECKSUMS[architecture] ?? "";
  const pkg = `/tmp/sysbox-ce_${SYSBOX_VERSION}_${architecture}.deb`;
  const url = `https://github.com/nestybox/sysbox/releases/download/v${SYSBOX_VERSION}/sysbox-ce_${SYSBOX_VERSION}.linux_${architecture}.deb`;
  const apt = "DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300";
  const commands = [`echo 'Installing Sysbox ${SYSBOX_VERSION}.'`];
  if (daemonConfig !== null) {
    commands.push(
      `echo 'Saving the current Docker network settings in ${DAEMON_CONFIG} so that Docker does not restart.'`,
      "mkdir -p /etc/docker",
      `cp ${DAEMON_CONFIG} ${DAEMON_CONFIG}.before-sysbox 2>/dev/null || true`,
      `echo ${base64Encode(daemonConfig)} | base64 -d | tee ${DAEMON_CONFIG} > /dev/null`,
    );
  }
  return [
    ...commands,
    "echo 'Downloading the Sysbox package.'",
    `curl -fsSL -o ${pkg} ${url}`,
    `echo '${checksum}  ${pkg}' | sha256sum -c -`,
    "echo 'Installing the Sysbox package. Docker reloads its configuration, running containers are not restarted.'",
    `${apt} update`,
    // Sysbox needs fusermount3, but its "fuse" dependency is satisfied by FUSE 2 on Debian 12.
    `${apt} install -y fuse3 ${pkg}`,
    `rm -f ${pkg}`,
    "systemctl is-active --quiet sysbox-mgr sysbox-fs",
    "test -x /usr/bin/fusermount3",
    `docker info --format '{{range $name, $runtime := .Runtimes}}{{$name}} {{end}}' | grep -qw ${SYSBOX_RUNTIME}`,
    "echo 'Sysbox is installed.'",
  ];
}

/** What InstallSysbox::handle() runs with instant_remote_process(): the output (trimmed), or what it throws. */
export type SysboxRun = (command: string) => Promise<string | null>;

/** InstallSysbox::handle()'s checks: the architecture and the daemon configuration the installation writes. */
export async function prepareSysboxInstall(run: SysboxRun): Promise<{ architecture: string; daemonConfig: string | null }> {
  if (phpTrim((await run("command -v apt-get || true")) ?? "") === "") throw new SysboxError(SYSBOX_MESSAGES.notDebian);
  const architecture = phpTrim((await run("dpkg --print-architecture")) ?? "");
  if (architecture !== "amd64" && architecture !== "arm64") throw new SysboxError(SYSBOX_MESSAGES.architecture(architecture));
  const kernel = phpTrim((await run("uname -r")) ?? "");
  if (!isKernelSupported(kernel)) throw new SysboxError(SYSBOX_MESSAGES.kernel(kernel));
  const current = await run(`cat ${DAEMON_CONFIG} 2>/dev/null || true`);
  const bridge = (await run("docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}} {{.Subnet}}{{end}}'")) ?? "";
  return { architecture, daemonConfig: daemonConfigWithNetworkSettings(current, bridge) };
}

// ── GithubRunnerApi ──────────────────────────────────────────────────────────────────────────────────────

/** The App row's columns the runner API reads besides its credentials. */
export interface RunnerApiApp extends GithubAppCredentials {
  id: string | number;
  uuid: string;
  runner_group_id: string | number | null;
}

export interface RunnerApiDeps {
  http: SourceHttp;
  /** generateGithubInstallationToken(): asked for by each call, inside the step that makes it. */
  token(app: RunnerApiApp): Promise<string>;
  /** $githubApp->update(['runner_group_id' => …]) */
  saveRunnerGroup(appId: string | number, groupId: number): Promise<void>;
}

export class RunnerApiError extends Error {}

const USER_AGENT = "Freeploy";

interface Answer {
  status: number;
  json: unknown;
}

const okStatus = (s: number): boolean => s >= 200 && s < 300;
const field = (json: unknown, path: string): unknown => path.split(".").reduce<unknown>((v, k) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), json);
/** (string) ($response->json('message') ?? "HTTP {status}") */
function errorMessage(a: Answer): string {
  const m = field(a.json, "message");
  if (m === null || m === undefined) return `HTTP ${a.status}`;
  if (typeof m === "boolean") return m ? "1" : "";
  return typeof m === "object" ? "Array" : String(m);
}
/** (int) of a JSON value */
function intOf(v: unknown): number {
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "string") return parseInt(v, 10) || 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  return 0;
}
/** blank() of a JSON value */
function blankJson(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === "string") return phpTrim(v) === "";
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  return false;
}
/** (bool) of a JSON value */
function boolOf(v: unknown): boolean {
  if (v === null || v === undefined || v === false || v === 0 || v === "" || v === "0") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

/** GithubRunnerApi: the organization's runner endpoints with the App installation token. */
export class GithubRunnerApi {
  constructor(
    private readonly app: RunnerApiApp,
    private readonly deps: RunnerApiDeps,
  ) {}

  private organization(): string {
    const organization = phpTrim(this.app.organization ?? "");
    if (organization === "") throw new RunnerApiError("GitHub Actions runners need a GitHub App that belongs to an organization.");
    return rawurlencode(organization);
  }

  /** Http::GitHub($api_url, token)->timeout(30) */
  private async send(method: "GET" | "POST" | "DELETE", path: string, body?: Record<string, unknown>, timeoutSeconds = 30): Promise<Answer> {
    const headers: Record<string, string> = {
      "X-GitHub-Api-Version": "2022-11-28",
      Accept: "application/vnd.github.v3+json",
      Authorization: `Bearer ${await this.deps.token(this.app)}`,
      "User-Agent": USER_AGENT,
    };
    const init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal } = { method, headers, signal: AbortSignal.timeout(timeoutSeconds * 1000) };
    if (body) {
      init.body = JSON.stringify(body);
      init.headers = { ...headers, "Content-Type": "application/json" };
    }
    const response = await this.deps.http.fetch(this.app.api_url.replace(/\/+$/, "") + path, init);
    let json: unknown = null;
    try {
      json = JSON.parse(await response.text());
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  /**
   * ensureRunnerGroup(): the App's runner group, or a new one every repository of the organization may use. An
   * existing group is never changed; a failed creation is an error (never the Default group).
   */
  async ensureRunnerGroup(): Promise<{ id: number; is_default: boolean }> {
    const org = this.organization();
    const current = this.app.runner_group_id;
    if (current !== null && current !== "" && Number(current) !== 0) {
      const r = await this.send("GET", `/orgs/${org}/actions/runner-groups/${current}`);
      if (okStatus(r.status)) return { id: intOf(current), is_default: boolOf(field(r.json, "default")) };
      if (r.status !== 404) throw new RunnerApiError(`Could not read the runner group: ${errorMessage(r)}`);
    }
    const r = await this.send("POST", `/orgs/${org}/actions/runner-groups`, { name: `Freeploy ${this.app.uuid}`, visibility: "all", allows_public_repositories: true });
    if (!okStatus(r.status) || !boolOf(field(r.json, "id"))) throw new RunnerApiError(`Could not create a runner group: ${errorMessage(r)}`);
    const group = { id: intOf(field(r.json, "id")), is_default: false };
    await this.deps.saveRunnerGroup(this.app.id, group.id);
    return group;
  }

  /** generateJitConfig(): the runner registered; its id and the encoded JIT configuration (a secret). */
  async generateJitConfig(runnerName: string, labels: readonly string[], runnerGroupId: number): Promise<{ runner_id: number; encoded_jit_config: string }> {
    const r = await this.send("POST", `/orgs/${this.organization()}/actions/runners/generate-jitconfig`, { name: runnerName, runner_group_id: runnerGroupId, labels, work_folder: "_work" });
    if (!okStatus(r.status) || blankJson(field(r.json, "encoded_jit_config"))) throw new RunnerApiError(`Could not register the runner on GitHub: ${errorMessage(r)}`);
    const encoded = field(r.json, "encoded_jit_config");
    return { runner_id: intOf(field(r.json, "runner.id")), encoded_jit_config: typeof encoded === "string" ? encoded : JSON.stringify(encoded) };
  }

  /** workflowRunEvent(): the event that started a workflow run (5 seconds at most). */
  async workflowRunEvent(repositoryFullName: string, runId: number): Promise<string> {
    const at = repositoryFullName.indexOf("/");
    const repository = at === -1 ? rawurlencode(repositoryFullName) : `${rawurlencode(repositoryFullName.slice(0, at))}/${rawurlencode(repositoryFullName.slice(at + 1))}`;
    const r = await this.send("GET", `/repos/${repository}/actions/runs/${runId}`, undefined, 5);
    const event = field(r.json, "event");
    if (!okStatus(r.status) || typeof event !== "string") throw new RunnerApiError(`Could not read the workflow run: ${errorMessage(r)}`);
    return event;
  }

  /** deleteRunner(): 404 is no error — GitHub removes a JIT runner itself after its job. */
  async deleteRunner(runnerId: number | string): Promise<void> {
    const r = await this.send("DELETE", `/orgs/${this.organization()}/actions/runners/${runnerId}`);
    if (!okStatus(r.status) && r.status !== 404) throw new RunnerApiError(`Could not remove the runner from GitHub: ${errorMessage(r)}`);
  }
}

