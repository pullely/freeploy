// Derived from coollabsio/coolify@91b7e3e:app/Services/ImageScan/ScannerCommands.php, resources/image-scan/grype.tmpl,
// resources/image-scan/syft.tmpl, config/constants.php (image_scan.images), bootstrap/helpers/docker.php
// (serverDockerConfigPrefix) and app/Actions/ImageScan/ScanImage.php (lockTtl, sbomStepTimeout,
// registrySbomStepTimeout, grypeStepTimeout, gateScanReserveSeconds, readPayload) (Apache-2.0), modified.
//
// The shell commands that run Syft, Grype and regctl on a server (DP-180), held to
// tests/deploy-core-worker/fixtures/image-scan-run/goldens.json byte for byte. Each method answers one command list for
// one SSH batch (instantRemoteProcess, with sudo for a non-root user); the output contract is Coolify's:
// `coolify-scan-exit {step} {code} [{bytes}]` markers, `coolify-scan-oom {step}`, then `coolify-scan-payload` and the
// payload (parseOutput()). Registry credentials travel base64-encoded inside the batch (writeFile()), never as an
// argument; a caller never logs a command list that carries them.
import { escapeshellarg } from "../deployments/php.js";
import { ImageRef, InvalidImageRef } from "./image-ref.js";
import { dataGet, int, isRecord } from "./php.js";
import { CPU_OPTIONS, MEMORY_OPTIONS_MB, TIMEOUT_OPTIONS_SECONDS, scannerCpus } from "./server-scanning.js";

/** InvalidArgumentException of ScannerCommands. */
export class InvalidScannerArgument extends Error {}

export const BASE_DIR = "/data/coolify/image-scans";
export const SBOM_DIR = `${BASE_DIR}/sboms`;
export const DB_VOLUME = "coolify-grype-db";
export const OUTPUT_LIMIT = 10485760;
export const OUTPUT_FILE_LIMIT_BLOCKS = 40960;
export const SBOM_FILE_LIMIT_BLOCKS = 2097152;
export const MARKER = "coolify-scan-exit";
export const PAYLOAD_SEPARATOR = "coolify-scan-payload";
export const OOM_MARKER = "coolify-scan-oom";
export const HOST_SBOM = "host";
export const MAX_SYFT_TIMEOUT = 3600;
export const MAX_GRYPE_TIMEOUT = 3600;

const HOST_PACKAGE_PATHS = ["/etc/os-release", "/usr/lib/os-release", "/var/lib/dpkg/status", "/var/lib/dpkg/status.d", "/lib/apk/db/installed", "/var/lib/rpm", "/usr/lib/sysimage/rpm", "/var/lib/pacman/local"];
const HOST_PACKAGE_DATABASES = ["/var/lib/dpkg/status", "/var/lib/dpkg/status.d", "/lib/apk/db/installed", "/var/lib/rpm", "/usr/lib/sysimage/rpm", "/var/lib/pacman/local"];
const HOST_CATALOGERS = "dpkg-db-cataloger,rpm-db-cataloger,apk-db-cataloger,alpm-db-cataloger";
const SCANNER_USER = "65534:65534";
const TIMEOUT_SAVE = 600;
const TIMEOUT_PACKAGES = 300;
const TIMEOUT_REGISTRY = 30;
const TIMEOUT_DB_UPDATE = 900;
const TIMEOUT_PULL = 600;
const TIMEOUT_VOLUME_SETUP = 120;
const DEFAULT_TIMEOUT_SECONDS = 600;
const DEFAULT_MEMORY_MB = 1024;

/** config('constants.image_scan.images'): each scanner image pinned to its digest. */
export const SCANNER_IMAGES = {
  syft: { repo: "anchore/syft", version: "1.55.0", digest: "sha256:4cc92b64ca74ffca4c94d4c8fcc01f217731375300be14d0b6eeb2e82eaa110a" },
  grype: { repo: "anchore/grype", version: "0.121.0", digest: "sha256:621d56d1d68106b787022c81546f7e0a36202a25d1239f0c20195fab8c16f7ea" },
  regctl: { repo: "regclient/regctl", version: "0.11.7", digest: "sha256:45b57933c2b67bb1e280b4baaa220ef1ab212c81268ab19589fa1e83719c7c82" },
  init: { repo: "alpine", version: "3.22.7", digest: "sha256:2e0b81d60597f449baa56dc25d355367869d2dca4cd57e866f1e2b52af3eb55f" },
} as const;
type Tool = keyof typeof SCANNER_IMAGES;

/** resources/image-scan/*.tmpl, byte for byte. */
export const TEMPLATES: Record<"grype.tmpl" | "syft.tmpl", string> = {
  "grype.tmpl":
    "{{- $eol := dict }}\n{{- range .AlertsByPackage }}{{- range .Alerts }}{{- if and (eq .Type \"distro-eol\") (not $eol) }}{{- $eol = dict \"name\" .Metadata.Name \"version\" .Metadata.Version }}{{- end }}{{- end }}{{- end }}\n{{- if $eol }}{{ dict \"eol\" $eol | toJson }}{{ else }}{\"eol\":null}{{ end }}\n{{- range .Matches }}\n{{- $sugg := \"\" }}{{- $mt := \"\" }}{{- range .MatchDetails }}{{- if not $mt }}{{- $mt = .Type }}{{- end }}{{- if and (not $sugg) .Fix }}{{- if .Fix.SuggestedVersion }}{{- $sugg = .Fix.SuggestedVersion }}{{- end }}{{- end }}{{- end }}\n{{- $rel := list }}{{- $rdesc := \"\" }}{{- $rcvss := list }}\n{{- range .RelatedVulnerabilities }}\n{{- $rel = append $rel .ID }}\n{{- if not $rdesc }}{{- $rdesc = .Description }}{{- end }}\n{{- if not $rcvss }}{{- range .Cvss }}{{- $rcvss = append $rcvss (dict \"source\" .Source \"version\" .Version \"score\" .Metrics.BaseScore) }}{{- end }}{{- end }}\n{{- end }}\n{{- $cvss := list }}{{- range .Vulnerability.Cvss }}{{- $cvss = append $cvss (dict \"source\" .Source \"version\" .Version \"score\" .Metrics.BaseScore) }}{{- end }}\n{{- $m := dict \"id\" .Vulnerability.ID \"rel\" $rel \"sev\" .Vulnerability.Severity \"pkg\" .Artifact.Name \"ver\" .Artifact.Version \"type\" .Artifact.Type \"art\" .Artifact.ID \"fix\" .Vulnerability.Fix.State \"fixv\" .Vulnerability.Fix.Versions \"kev\" (ne (len .Vulnerability.KnownExploited) 0) \"risk\" .Vulnerability.Risk \"desc\" (.Vulnerability.Description | trunc 400) \"rdesc\" ($rdesc | trunc 400) \"cvss\" $cvss \"rcvss\" $rcvss \"ns\" .Vulnerability.Namespace \"mt\" $mt }}\n{{- if $sugg }}{{- $_ := set $m \"sugg\" $sugg }}{{- end }}\n{{- if .Vulnerability.EPSS }}{{- $_ := set $m \"epss\" (first .Vulnerability.EPSS).EPSS }}{{- end }}\n{{ toJson $m }}\n{{- end }}\n",
  "syft.tmpl":
    "{{- range .artifacts }}\n{{- $lic := list }}{{- range .licenses }}{{- $lic = append $lic .value }}{{- end }}\n{{- $layer := \"\" }}{{- range .locations }}{{- if and (not $layer) .layerID }}{{- $layer = .layerID }}{{- end }}{{- end }}\n{{ dict \"id\" .id \"name\" .name \"version\" .version \"type\" .type \"licenses\" $lic \"purl\" .purl \"layer\" $layer | toJson }}\n{{- end }}\n",
};

/** What the commands read of a server: its SSH user, server_metadata and the image_scan_* settings columns. */
export interface ScannerServer {
  name: string;
  user: string;
  serverMetadata: unknown;
  settings: Record<string, unknown>;
}

/** ScannerCommands::clampTimeout() */
function clampTimeout(seconds: unknown): number {
  const value = int(seconds ?? DEFAULT_TIMEOUT_SECONDS);
  return Math.min(Math.max(...TIMEOUT_OPTIONS_SECONDS), Math.max(Math.min(...TIMEOUT_OPTIONS_SECONDS), value));
}

export const syftTimeout = (server: ScannerServer): number => clampTimeout(server.settings.image_scan_syft_timeout);
export const grypeTimeout = (server: ScannerServer): number => clampTimeout(server.settings.image_scan_grype_timeout);
export const saveTimeout = (server: ScannerServer): number => Math.max(TIMEOUT_SAVE, syftTimeout(server));
export const cpus = (server: ScannerServer): string => scannerCpus(server);
const memoryMb = (server: ScannerServer): number => int(server.settings.image_scan_memory_mb ?? DEFAULT_MEMORY_MB);

/** serverDockerConfigPrefix(): a non-root user's own Docker login. */
export const serverDockerConfigPrefix = (server: Pick<ScannerServer, "user">): string =>
  server.user !== "root" ? 'DOCKER_CONTEXT=default DOCKER_CONFIG="$(find "$HOME/.docker/config.json" -maxdepth 0 -exec dirname {} \\; 2>/dev/null)" ' : "";

// ── ScanImage's time limits ─────────────────────────────────────────────────

/** ScanImage's SSH time limits (seconds). */
export const SCAN_TIMEOUTS = { default: 120, dbUpdate: 960, packages: 360, stepMargin: 60, pull: 660 } as const;
const LOCK_TTL_WITHOUT_SCANNERS = SCAN_TIMEOUTS.dbUpdate + 2 * SCAN_TIMEOUTS.default + SCAN_TIMEOUTS.pull + SCAN_TIMEOUTS.default + SCAN_TIMEOUTS.packages + SCAN_TIMEOUTS.default;
export const sbomStepTimeout = (server: ScannerServer): number => saveTimeout(server) + syftTimeout(server) + SCAN_TIMEOUTS.stepMargin;
export const registrySbomStepTimeout = (server: ScannerServer): number => syftTimeout(server) + SCAN_TIMEOUTS.stepMargin;
export const grypeStepTimeout = (server: ScannerServer): number => grypeTimeout(server) + SCAN_TIMEOUTS.stepMargin;
export const lockTtl = (server: ScannerServer): number => LOCK_TTL_WITHOUT_SCANNERS + sbomStepTimeout(server) + 4 * grypeStepTimeout(server);
export const gateScanReserveSeconds = (server: ScannerServer): number => sbomStepTimeout(server) + 2 * grypeStepTimeout(server);
export const MAX_LOCK_TTL = LOCK_TTL_WITHOUT_SCANNERS + (2 * MAX_SYFT_TIMEOUT + SCAN_TIMEOUTS.stepMargin) + 4 * (MAX_GRYPE_TIMEOUT + SCAN_TIMEOUTS.stepMargin);

export { CPU_OPTIONS, MEMORY_OPTIONS_MB };

// ── parseOutput ─────────────────────────────────────────────────────────────

export interface ParsedOutput {
  exit_codes: Record<string, number>;
  sizes: Record<string, number>;
  oom: string[];
  payload: string;
}

/** ScannerCommands::parseOutput(): markers before the separator, the payload after it. */
export function parseOutput(output: string | null): ParsedOutput {
  const lines = (output ?? "").split("\n").map((line) => line.replace(/\r+$/, ""));
  const separator = lines.indexOf(PAYLOAD_SEPARATOR);
  const exitCodes: Record<string, number> = {};
  const sizes: Record<string, number> = {};
  const oom: string[] = [];
  for (const line of separator === -1 ? lines : lines.slice(0, separator)) {
    const o = /^coolify-scan-oom ([a-z-]+)$/.exec(line);
    if (o) {
      oom.push(o[1]!);
      continue;
    }
    const m = /^coolify-scan-exit ([a-z-]+) (\d+)(?: +(\d+))?$/.exec(line);
    if (!m) continue;
    exitCodes[m[1]!] = Number(m[2]);
    if (m[3] !== undefined) sizes[m[1]!] = Number(m[3]);
  }
  return { exit_codes: exitCodes, sizes, oom: [...new Set(oom)], payload: separator === -1 ? "" : lines.slice(separator + 1).join("\n") };
}

/** A step's result: its exit code and size, the payload, every exit code and the OOM lines (ScanImage::runStep()). */
export interface StepResult {
  code: number;
  size: number | null;
  payload: string;
  exit_codes: Record<string, number>;
  oom: string[];
}

/** ScanImage::readPayload(): output over the limit keeps only its complete lines. [payload, cut] */
export function readPayload(result: Pick<StepResult, "size" | "payload">): [string, boolean] {
  let payload = result.payload;
  const bytes = new TextEncoder().encode(payload);
  const cut = (result.size ?? 0) > OUTPUT_LIMIT || bytes.length > OUTPUT_LIMIT;
  if (cut) {
    const head = bytes.slice(0, OUTPUT_LIMIT);
    const lastNewline = head.lastIndexOf(10);
    payload = lastNewline === -1 ? "" : new TextDecoder().decode(head.slice(0, lastNewline));
  }
  return [payload, cut];
}

// ── the commands ────────────────────────────────────────────────────────────

const base64 = (text: string): string => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};

/**
 * json_encode($auth, JSON_UNESCAPED_SLASHES) of what json_decode($json, true) gave: an empty object is an empty PHP
 * array (`[]`), and every character past ASCII is a \u escape.
 */
const phpJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (isRecord(v) && Object.keys(v).length === 0 ? [] : v)).replace(/[\u0080-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

type Auth = Record<string, unknown>;

export class ScannerCommands {
  constructor(
    readonly server: ScannerServer,
    readonly runId: string,
  ) {
    if (!/^[a-z0-9]{8,32}$/.test(runId)) throw new InvalidScannerArgument("Invalid scan run ID.");
  }

  /** The SBOM directory, the scanner images pulled, the database volume set up. */
  prepare(): string[] {
    return [
      this.removeContainer(),
      ...this.sbomDirectory(),
      ...(["syft", "grype", "regctl", "init"] as const).map((tool) => this.step(`pull-${tool}`, `timeout -k 10 ${TIMEOUT_PULL} docker pull ${escapeshellarg(this.image(tool))} >/dev/null 2>&1`)),
      this.databaseVolume(),
    ];
  }

  /** Whether every scanner image is on the server. */
  scannerImages(): string[] {
    const images = (["syft", "grype", "regctl", "init"] as const).map((tool) => escapeshellarg(this.image(tool))).join(" ");
    return [this.removeContainer(), this.step("scanner-images", `docker image inspect ${images} >/dev/null 2>&1`)];
  }

  dbUpdate(): string[] {
    const env = { GRYPE_DB_CACHE_DIR: "/db", TMPDIR: "/db/tmp" };
    return [
      ...this.start(["scratch"]),
      ...this.ownWorkDir(),
      this.databaseVolume(),
      this.step("db-update", this.dockerRun("grype", TIMEOUT_DB_UPDATE, true, env, [`type=volume,src=${DB_VOLUME},dst=/db`], ["db", "update"]) + " >/dev/null 2>&1"),
      ...this.finish(),
    ];
  }

  /** `grype db status -o json` as payload. */
  dbStatus(): string[] {
    return this.capture("db-status", this.dockerRun("grype", grypeTimeout(this.server), false, this.grypeDatabaseEnv(), [this.databaseMount()], ["db", "status", "-o", "json"]));
  }

  /** Pulls an image with the server user's registry login. */
  pull(imageRef: string): string[] {
    const ref = escapeshellarg(String(parseRef(imageRef)));
    return [this.removeContainer(), this.step("pull", `${serverDockerConfigPrefix(this.server)}timeout -k 10 ${TIMEOUT_PULL} docker pull ${ref} >/dev/null 2>&1`)];
  }

  inspect(imageRef: string): string[] {
    const ref = escapeshellarg(String(parseRef(imageRef)));
    const format = escapeshellarg("{{.Id}}|{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}|{{.Os}}/{{.Architecture}}|{{.Size}}");
    return [this.removeContainer(), this.step("inspect", `docker image inspect --format '{{.Id}}' ${ref} >/dev/null 2>&1`), `echo ${PAYLOAD_SEPARATOR}`, `docker image inspect --format ${format} ${ref} 2>/dev/null || true`];
  }

  diskFree(): string[] {
    const base = escapeshellarg(BASE_DIR);
    return [this.removeContainer(), `mkdir -p -m 0755 ${base}`, `df -P -B1 "$(docker info -f '{{.DockerRootDir}}')" | awk 'NR==2 {printf "%s ", $4}'`, `df -P -B1 ${base} | awk 'NR==2 {print $4}'`];
  }

  diskUsage(): string[] {
    const mountpoint = `"$(docker volume inspect -f '{{.Mountpoint}}' ${DB_VOLUME} 2>/dev/null)"`;
    return [this.removeContainer(), this.shell(this.usageMarker("disk-db", mountpoint)), this.shell(this.usageMarker("disk-sboms", escapeshellarg(BASE_DIR)))];
  }

  /** Saves a local image by its ID and writes its SBOM to `sboms/{imageIdHex}.json`. */
  sbomFromLocal(imageRef: string, imageIdHex: string): string[] {
    parseRef(imageRef);
    if (!/^[a-f0-9]{64}$/.test(imageIdHex)) throw new InvalidScannerArgument("Invalid image ID.");
    const archive = `${this.workDir()}/in/image.tar`;
    return [
      this.removeContainer(),
      `rm -rf ${escapeshellarg(this.workDir())} || true`,
      ...this.sbomDirectory(),
      `rm -f ${escapeshellarg(this.sbomTmpPath(imageIdHex))} || true`,
      `mkdir -p -m 0700 ${escapeshellarg(`${this.workDir()}/in`)} ${escapeshellarg(`${this.workDir()}/scratch`)}`,
      this.step("save", `timeout -k 10 ${saveTimeout(this.server)} docker save -o ${escapeshellarg(archive)} ${escapeshellarg(`sha256:${imageIdHex}`)} >/dev/null 2>&1`),
      ...this.ownWorkDir(),
      this.writeSbom(imageIdHex, this.dockerRun("syft", syftTimeout(this.server), false, {}, [`type=bind,src=${this.workDir()}/in,dst=/in,readonly`], ["scan", "docker-archive:/in/image.tar", "-o", "syft-json", "-q"])),
      ...this.finish([`rm -f ${escapeshellarg(this.sbomTmpPath(imageIdHex))} || true`]),
    ];
  }

  hostPackagesSize(): string[] {
    const paths = HOST_PACKAGE_PATHS.map(escapeshellarg).join(" ");
    return [this.shell(`total=0; failed=0; for p in ${paths}; do if [ -e "$p" ]; then if out=$(du -skL "$p" 2>/dev/null); then total=$((total + \${out%%[[:space:]]*})); else failed=1; fi; fi; done; echo "${MARKER} packages-size $failed $total"`)];
  }

  sbomFromHost(): string[] {
    const host = `${this.workDir()}/in/host`;
    const copies = HOST_PACKAGE_PATHS.map((path) => {
      const source = escapeshellarg(path);
      const target = escapeshellarg(host + path);
      const skipLink = path === "/var/lib/rpm" ? ` && [ ! -L ${source} ]` : "";
      return `if [ -e ${source} ]${skipLink}; then mkdir -p "$(dirname ${target})" && cp -RL ${source} ${target} 2>/dev/null || failed=1; fi`;
    });
    const found = HOST_PACKAGE_DATABASES.map((path) => escapeshellarg(host + path)).join(" ");
    const copied = `found=0; for p in ${found}; do if [ -e "$p" ]; then found=1; fi; done; if [ $failed -eq 1 ]; then echo '${MARKER} copy 2'; elif [ $found -eq 1 ]; then echo '${MARKER} copy 0'; else echo '${MARKER} copy 1'; fi`;
    return [
      this.removeContainer(),
      `rm -rf ${escapeshellarg(this.workDir())} || true`,
      ...this.sbomDirectory(),
      `rm -f ${escapeshellarg(this.sbomTmpPath(HOST_SBOM))} || true`,
      `mkdir -p -m 0700 ${escapeshellarg(host)} ${escapeshellarg(`${this.workDir()}/scratch`)}`,
      this.shell(["failed=0", ...copies, copied].join("; ")),
      ...this.ownWorkDir(),
      this.writeSbom(
        HOST_SBOM,
        this.dockerRun("syft", syftTimeout(this.server), false, {}, [`type=bind,src=${this.workDir()}/in,dst=/in,readonly`], ["scan", "dir:/in/host", "--override-default-catalogers", HOST_CATALOGERS, "-o", "syft-json", "-q"]),
      ),
      ...this.finish([`rm -f ${escapeshellarg(this.sbomTmpPath(HOST_SBOM))} || true`]),
    ];
  }

  /** The SBOM of a registry image to `sboms/{outName}.json` (network on, no socket). */
  sbomFromRegistry(imageRef: string, platform: string, outName: string, authConfigB64: string | null): string[] {
    const parsed = parseRef(imageRef);
    const ref = String(parsed);
    const valid = validPlatform(platform);
    validSbomName(outName);
    const auth = this.authConfig(authConfigB64, parsed);
    return [
      this.removeContainer(),
      `rm -rf ${escapeshellarg(this.workDir())} || true`,
      ...this.sbomDirectory(),
      `rm -f ${escapeshellarg(this.sbomTmpPath(outName))} || true`,
      ...this.workDirSetup(auth),
      this.writeSbom(outName, this.dockerRun("syft", syftTimeout(this.server), true, this.authEnv(auth), this.authMounts(auth), ["scan", "--platform", valid, `registry:${ref}`, "-o", "syft-json", "-q"])),
      ...this.finish([`rm -f ${escapeshellarg(this.sbomTmpPath(outName))} || true`]),
    ];
  }

  /** A stored SBOM matched against the cached database; payload: the NDJSON of grype.tmpl. */
  grype(sbomName: string): string[] {
    validSbomName(sbomName);
    return this.capture(
      "grype",
      this.dockerRun("grype", grypeTimeout(this.server), false, this.grypeDatabaseEnv(), [this.databaseMount(), this.sbomMount(sbomName), `type=bind,src=${this.workDir()}/tpl,dst=/tpl,readonly`], ["sbom:/sbom/sbom.json", "-o", "template", "-t", "/tpl/grype.tmpl", "-q"]),
      "grype.tmpl",
      null,
      sbomName === HOST_SBOM,
    );
  }

  /** The packages of a stored SBOM; payload: the NDJSON of syft.tmpl. */
  packages(sbomName: string): string[] {
    validSbomName(sbomName);
    return this.capture("packages", this.dockerRun("syft", TIMEOUT_PACKAGES, false, {}, [this.sbomMount(sbomName), `type=bind,src=${this.workDir()}/tpl,dst=/tpl,readonly`], ["convert", "/sbom/sbom.json", "-o", "template", "-t", "/tpl/syft.tmpl", "-q"]), "syft.tmpl");
  }

  tags(repository: string, authConfigB64: string | null): string[] {
    const parsed = parseRef(repository);
    const auth = this.authConfig(authConfigB64, parsed);
    return this.capture("tags", this.dockerRun("regctl", TIMEOUT_REGISTRY, true, this.authEnv(auth), this.authMounts(auth), ["tag", "ls", parsed.qualifiedName()]), null, auth);
  }

  digest(imageRef: string, platform: string | null, authConfigB64: string | null): string[] {
    const parsed = parseRef(imageRef);
    const ref = String(parsed);
    const args = ["image", "digest"];
    if (platform !== null) args.push("--platform", validPlatform(platform));
    const auth = this.authConfig(authConfigB64, parsed);
    return this.capture("digest", this.dockerRun("regctl", TIMEOUT_REGISTRY, true, this.authEnv(auth), this.authMounts(auth), [...args, ref]), null, auth);
  }

  cleanup(): string[] {
    return [
      this.removeContainer(),
      `rm -rf ${escapeshellarg(this.workDir())} || true`,
      `find ${escapeshellarg(BASE_DIR)} -maxdepth 1 -name 'tmp-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true`,
      `find ${escapeshellarg(SBOM_DIR)} -maxdepth 1 -name '*.json.tmp-*' -mmin +60 -delete 2>/dev/null || true`,
    ];
  }

  deleteScannerData(): string[] {
    return [
      this.removeContainer(),
      `rm -rf ${escapeshellarg(BASE_DIR)} || true`,
      `docker volume rm -f ${DB_VOLUME} >/dev/null 2>&1 || true`,
      `docker image rm ${(["syft", "grype", "regctl"] as const).map((tool) => escapeshellarg(this.image(tool))).join(" ")} >/dev/null 2>&1 || true`,
    ];
  }

  runningContainers(): string[] {
    const format = escapeshellarg('{"id":{{json .Image}},"ref":{{json .Config.Image}},"labels":{{json .Config.Labels}}}');
    return [
      this.removeContainer(),
      this.shell(`ids=$(docker ps -q --no-trunc 2>/dev/null); rc=$?; echo "${MARKER} containers $rc"; echo ${PAYLOAD_SEPARATOR}; if [ -n "$ids" ]; then docker inspect --format ${format} $ids 2>/dev/null | head -c ${OUTPUT_LIMIT + 1}; fi`),
    ];
  }

  deleteSboms(imageIds: readonly string[]): string[] {
    if (imageIds.length === 0) throw new InvalidScannerArgument("No SBOM to delete.");
    const paths = imageIds.map((imageId) => {
      const m = /^sha256:([a-f0-9]{64})$/.exec(imageId);
      if (!m) throw new InvalidScannerArgument("Invalid image ID.");
      return escapeshellarg(this.sbomPath(m[1]!));
    });
    return [this.removeContainer(), this.shell(`rm -f ${paths.join(" ")}; echo "${MARKER} sbom-delete $?"`)];
  }

  // ── private ───────────────────────────────────────────────────────────────

  private containerName(): string {
    return `coolify-scan-${this.runId}`;
  }

  private workDir(): string {
    return `${BASE_DIR}/tmp-${this.runId}`;
  }

  private sbomPath(name: string): string {
    return `${SBOM_DIR}/${name}.json`;
  }

  private sbomTmpPath(name: string): string {
    return `${this.sbomPath(name)}.tmp-${this.runId}`;
  }

  private removeContainer(): string {
    return `docker rm -f ${this.containerName()} >/dev/null 2>&1 || true`;
  }

  private oomCheck(step: string): string {
    const name = this.containerName();
    return `if [ "$(docker inspect -f '{{.State.OOMKilled}}' ${name} 2>/dev/null)" = true ]; then echo '${OOM_MARKER} ${step}'; fi; docker rm -f ${name} >/dev/null 2>&1`;
  }

  private image(tool: Tool): string {
    const { repo, digest } = SCANNER_IMAGES[tool];
    return `${repo}@${digest}`;
  }

  private step(step: string, command: string): string {
    return `if ${command}; then echo '${MARKER} ${step} 0'; else echo "${MARKER} ${step} $?"; fi`;
  }

  private dockerRun(tool: Tool, timeout: number, network: boolean, env: Record<string, string>, mounts: string[], args: string[]): string {
    const memory = memoryMb(this.server);
    const merged: Record<string, string> = {
      SYFT_CHECK_FOR_APP_UPDATE: "false",
      SYFT_PARALLELISM: "1",
      SYFT_FILE_METADATA_SELECTION: "none",
      GRYPE_CHECK_FOR_APP_UPDATE: "false",
      GOMEMLIMIT: `${Math.trunc((memory * 85) / 100)}MiB`,
      TMPDIR: "/scratch",
      XDG_CACHE_HOME: "/scratch/cache",
      ...env,
    };
    const allMounts = [`type=bind,src=${this.workDir()}/scratch,dst=/scratch`, ...mounts];
    const parts = [
      `timeout -k 10 ${timeout} docker run`,
      `--name ${this.containerName()}`,
      "--cap-drop ALL --security-opt no-new-privileges --read-only --pids-limit 256",
      `--user ${SCANNER_USER} --cpus ${cpus(this.server)} --memory ${memory}m --memory-swap ${memory}m --log-driver none`,
    ];
    if (!network) parts.push("--network none");
    for (const [key, value] of Object.entries(merged)) parts.push(`-e ${escapeshellarg(`${key}=${value}`)}`);
    for (const mount of allMounts) parts.push(`--mount ${escapeshellarg(mount)}`);
    parts.push(escapeshellarg(this.image(tool)));
    for (const arg of args) parts.push(escapeshellarg(arg));
    return parts.join(" ");
  }

  private capture(step: string, dockerRun: string, template: keyof typeof TEMPLATES | null = null, auth: Auth | null = null, hostFilter = false): string[] {
    const out = escapeshellarg(`${this.workDir()}/out`);
    const dedupe = [
      '{ if (!match($0, /"id":"[^"]*"/)) { line[++n] = $0; next }',
      "k = substr($0, RSTART, RLENGTH); image = 0;",
      'if (match($0, /"pkg":"[^"]*"/)) { p = substr($0, RSTART, RLENGTH);',
      'if (p ~ /^"pkg":"(linux|kernel)[-"]/) { image = (p ~ /^"pkg":"(linux-(image|modules)-[^"]*|kernel(-core)?)"$/); p = "kernel" } k = k p }',
      'if (match($0, /"ver":"[^"]*"/)) k = k substr($0, RSTART, RLENGTH);',
      'if (match($0, /"fix":"[^"]*"/)) k = k substr($0, RSTART, RLENGTH);',
      'if (match($0, /"fixv":\\[[^]]*\\]/)) k = k substr($0, RSTART, RLENGTH);',
      "if (k in at) { if (image && !isImage[k]) { line[at[k]] = $0; isImage[k] = 1 } next }",
      "at[k] = ++n; isImage[k] = image; line[n] = $0 }",
      "END { for (i = 1; i <= n; i++) print line[i] }",
    ].join(" ");
    const run = hostFilter
      ? `( ${dockerRun} 2>/dev/null; echo $? > ${out}.rc ) | grep -v -F '"fix":"wont-fix"' | awk '${dedupe}' > ${out}; frc=$?; rc=$(cat ${out}.rc 2>/dev/null || echo 1); if [ "$rc" -eq 0 ]; then rc=$frc; fi`
      : `${dockerRun} > ${out} 2>/dev/null; rc=$?`;
    let commands = [...this.start(template === null ? ["scratch"] : ["scratch", "tpl"])];
    if (template !== null) commands.push(this.writeFile(TEMPLATES[template], `${this.workDir()}/tpl/${template}`));
    if (auth !== null) commands = [...commands, ...this.authSetup(auth)];
    return [
      ...commands,
      ...this.ownWorkDir(auth !== null),
      this.shell(
        `ulimit -f ${OUTPUT_FILE_LIMIT_BLOCKS}; ${run}; ${this.oomCheck(step)}; size=$(wc -c < ${out} 2>/dev/null | tr -cd 0-9); size=\${size:-0}; if [ "$size" -ge ${OUTPUT_FILE_LIMIT_BLOCKS * 512} ]; then rc=0; fi; echo "${MARKER} ${step} $rc $size"`,
      ),
      ...this.finish([`echo ${PAYLOAD_SEPARATOR}`, `head -c ${OUTPUT_LIMIT + 1} ${out} 2>/dev/null || true`]),
    ];
  }

  private writeSbom(name: string, dockerRun: string): string {
    const tmp = escapeshellarg(this.sbomTmpPath(name));
    const final = escapeshellarg(this.sbomPath(name));
    return this.shell(
      `ulimit -f ${SBOM_FILE_LIMIT_BLOCKS}; ${dockerRun} > ${tmp} 2>/dev/null; rc=$?; ${this.oomCheck("sbom")}; if [ $rc -eq 0 ]; then chown ${SCANNER_USER} ${tmp} && chmod 600 ${tmp} && mv -f ${tmp} ${final}; rc=$?; fi; echo "${MARKER} sbom $rc"`,
    );
  }

  private usageMarker(step: string, path: string): string {
    return `echo "${MARKER} ${step} 0 $(du -sb ${path} 2>/dev/null | cut -f1 | grep -E '^[0-9]+$' || echo 0)"`;
  }

  private shell(script: string): string {
    return `sh -c ${escapeshellarg(script)}`;
  }

  private start(subdirectories: string[]): string[] {
    return [this.removeContainer(), `rm -rf ${escapeshellarg(this.workDir())} || true`, `mkdir -p -m 0700 ${subdirectories.map((dir) => escapeshellarg(`${this.workDir()}/${dir}`)).join(" ")}`];
  }

  private finish(before: string[] = []): string[] {
    return [this.removeContainer(), ...before, `rm -rf ${escapeshellarg(this.workDir())} || true`];
  }

  private ownWorkDir(hasAuth = false): string[] {
    const commands = [`chown -R ${SCANNER_USER} ${escapeshellarg(this.workDir())}`, `chmod 700 ${escapeshellarg(this.workDir())}`];
    if (hasAuth) commands.push(`chmod 600 ${escapeshellarg(`${this.workDir()}/auth/config.json`)}`);
    return commands;
  }

  private workDirSetup(auth: Auth | null): string[] {
    return [`mkdir -p -m 0700 ${escapeshellarg(`${this.workDir()}/scratch`)}`, ...(auth !== null ? this.authSetup(auth) : []), ...this.ownWorkDir(auth !== null)];
  }

  private sbomDirectory(): string[] {
    const dir = escapeshellarg(SBOM_DIR);
    return [`mkdir -p -m 0700 ${dir}`, `chown ${SCANNER_USER} ${dir}`, `chmod 700 ${dir}`];
  }

  private databaseVolume(): string {
    const script = "mkdir -p /db/tmp && chown 65534:65534 /db && chown -h 65534:65534 /db/tmp && chmod 700 /db/tmp";
    const run = [
      `timeout -k 10 ${TIMEOUT_VOLUME_SETUP} docker run`,
      `--rm --name ${this.containerName()}`,
      "--network none --cap-drop ALL --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER",
      "--security-opt no-new-privileges --read-only --pids-limit 64",
      "--user 0:0 --cpus 0.5 --memory 64m --memory-swap 64m --log-driver none",
      `--mount type=volume,src=${DB_VOLUME},dst=/db`,
      escapeshellarg(this.image("init")),
      `sh -c ${escapeshellarg(script)}`,
    ].join(" ");
    return this.shell(this.step("db-volume", `docker volume create ${DB_VOLUME} >/dev/null && ${run} >/dev/null 2>&1`));
  }

  private grypeDatabaseEnv(): Record<string, string> {
    return { GRYPE_DB_CACHE_DIR: "/db", GRYPE_DB_AUTO_UPDATE: "false" };
  }

  private databaseMount(): string {
    return `type=volume,src=${DB_VOLUME},dst=/db,readonly`;
  }

  private sbomMount(name: string): string {
    return `type=bind,src=${this.sbomPath(name)},dst=/sbom/sbom.json,readonly`;
  }

  /** `echo` is a shell builtin: the content never shows in a process list; only `base64 -d` and `tee` run with sudo. */
  private writeFile(content: string, path: string): string {
    return `echo ${escapeshellarg(base64(content))} | base64 -d | tee ${escapeshellarg(path)} >/dev/null`;
  }

  /** A Docker config with one registry in `auths` and nothing else; the registry must be the image's. */
  private authConfig(authConfigB64: string | null, image: ImageRef): Auth | null {
    if (authConfigB64 === null) return null;
    let config: unknown = null;
    if (/^[A-Za-z0-9+/]+={0,2}$/.test(authConfigB64)) {
      try {
        const binary = atob(authConfigB64);
        config = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
      } catch {
        config = null;
      }
    }
    const auths = isRecord(config) ? config.auths : undefined;
    const isArray = (v: unknown): boolean => isRecord(v) || Array.isArray(v);
    const entries = isRecord(auths) ? Object.entries(auths) : Array.isArray(auths) ? auths.map((v, i) => [String(i), v] as const) : [];
    if (!isRecord(config) || Object.keys(config).length !== 1 || !("auths" in config) || !isArray(auths) || entries.length !== 1 || !isArray(entries[0]![1])) {
      throw new InvalidScannerArgument("The registry credentials must be a Docker config for one registry.");
    }
    if (!credentialsMatchRegistry(entries[0]![0], image.registry)) throw new InvalidScannerArgument("The registry credentials are not for the registry of the image.");
    return config;
  }

  private authSetup(auth: Auth): string[] {
    return [`mkdir -p -m 0700 ${escapeshellarg(`${this.workDir()}/auth`)}`, this.writeFile(phpJson(auth), `${this.workDir()}/auth/config.json`)];
  }

  private authEnv(auth: Auth | null): Record<string, string> {
    return auth === null ? {} : { DOCKER_CONFIG: "/auth" };
  }

  private authMounts(auth: Auth | null): string[] {
    return auth === null ? [] : [`type=bind,src=${this.workDir()}/auth,dst=/auth,readonly`];
  }
}

/** ImageRef::parse() with ScannerCommands' exception. */
function parseRef(ref: string): ImageRef {
  try {
    return ImageRef.parse(ref);
  } catch (e) {
    if (e instanceof InvalidImageRef) throw new InvalidScannerArgument(e.message);
    throw e;
  }
}

function credentialsMatchRegistry(key: string, registry: string): boolean {
  const host = key.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  if (registry === "docker.io") return ["index.docker.io/v1", "index.docker.io", "docker.io", "registry-1.docker.io"].includes(host);
  return host === registry;
}

function validPlatform(platform: string): string {
  if (!/^[a-z0-9]+\/[a-z0-9_]+(\/[a-z0-9]+)?$/.test(platform)) throw new InvalidScannerArgument("Invalid platform.");
  return platform;
}

function validSbomName(name: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(name)) throw new InvalidScannerArgument("Invalid SBOM name.");
}

/** data_get($server->server_metadata, …) for callers that read the metadata the same way. */
export const metadataOf = (server: ScannerServer, key: string): unknown => dataGet(server.serverMetadata, key, null);
