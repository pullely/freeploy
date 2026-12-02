// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (deploy_docker_compose_buildpack,
// withRepositoryEnvFiles, existingRepositoryFiles, compose_build_interpolation_variables, registry_image_compose_services,
// composeProjectName, remove_containers_with_removed_volumes, docker_compose_build_fingerprint, add_build_fingerprint_to_compose,
// can_reuse_docker_compose_images, composeServiceUrlVariables, isGeneratedDockerComposeEnvironmentVariable,
// shouldOmitBlankComposeEnvironmentVariable, generate_coolify_env_variables, generate_env_variables,
// generate_buildtime_environment_variables and generate_runtime_environment_variables for a Compose application,
// modify_dockerfiles_for_compose, resolveComposeDockerfilePath, composeBuildContextOutsideRepository,
// ensure_compose_build_contexts_inside_repository, composeArgInjectionSkippedMessage), app/Models/Application.php
// (composeFileReadCommands, composeFileSubmoduleCommand, serverCheckout, serverGitSshSetupPrefix, gitSshKeySetupCommands,
// gitFailureReason, the parts of generateGitImportCommands, setGitImportSettings and generateGitLsRemoteCommands a
// public repository, a GitHub App and a deploy key use on the server), bootstrap/helpers/parsers.php (composeEnvFileEntries, composeEnvFileEntryPath, isCoolifyComposeEnvFile,
// composeEnvFileProjectPath), bootstrap/helpers/docker.php (composeProjectMountsCommand,
// composeContainersWithRemovedVolumes, composeServiceVolumeTargets) and bootstrap/helpers/shared.php
// (dockerComposeEnvironmentVariableShouldBeUnset, extractHardcodedEnvironmentVariables) (Apache-2.0), modified.
//
// What the deployment of a Docker Compose application computes: the commands that read the Compose file from the
// repository on the server, the variables of its build and of its containers, the image names, the services to pull
// and the containers that would keep a deleted volume. Pure functions of plain data; engine.ts runs them in Coolify's
// order (tests/deploy-core-worker replays Coolify's own runs, fixtures/deployments `compose.*`).
//
// The build fingerprint is Freeploy's own: Coolify hashes its configuration snapshot (ApplicationConfigurationSnapshot),
// which Freeploy does not store; this one hashes the build columns Freeploy has, the build-time variables and the
// variables of the build command. It does what Coolify's does — an image built from other inputs is never reused —
// but its value differs, so the replay compares every byte of a written Compose file except that label's value.
import { PhpArray, deepClone, phpString, type PhpValue } from "../compose/php.js";
import { blank, collect, dataGet } from "../compose/support.js";
import { dumpYaml, parseDockerComposeYaml } from "../compose/yaml.js";
import { phpJsonDecodeArray } from "../applications/compose-parser.js";
import { extractDockerComposeEnvironmentVariableReferences, extractDockerComposePassthroughKeys, convertToKeyValueCollection, legacyReplaceLocalSource, normalizeComposeServiceName, parseDockerVolumeString, replaceLocalSource, sourceIsLocal } from "../services/compose-helpers.js";
import { normalizeUnixPath } from "../applications/storage-paths.js";
import { isValidEnvironmentVariableKey } from "../environment-variables/validation.js";
import { parseUrl } from "../s3-storages/safe-url.js";
import { buildtimeVariables, escapeBashDoubleQuoted, rawValue, resolvedValue, usesRemoteSecretReferences, validatedBuildtimeKey } from "./build.js";
import { gitSshCommand } from "./build.js";
import { gitKnownHostsFile, gitSshConfigFile, gitSshSetupCommand } from "./git-ssh.js";
import { base64Encode, escapeshellarg, phpTrim } from "./php.js";
import { escapeBashEnvValue, escapeComposeEnvFileValue, hostsFromFqdn, runtimeEnvironmentAssignment, type RuntimeVariable } from "./runtime-env.js";

export const BUILD_FINGERPRINT_LABEL = "coolify.build-fingerprint";
/** Application::MAX_DOCKER_COMPOSE_SIZE_BYTES */
export const MAX_DOCKER_COMPOSE_SIZE_BYTES = 5 * 1024 * 1024;
export const COMPOSE_TOO_LARGE_MARKER = "__COOLIFY_COMPOSE_TOO_LARGE__";

// ── Reading the Compose file from the repository on the server ──────────────────────────────────────────

export interface ServerCheckoutInput {
  /** The uuid of the read: its folder in /tmp. */
  uuid: string;
  /** The repository's URL, as git clones it: the public source's address with the repository, or the URL itself. */
  repositoryUrl: string;
  branch: string;
  /** git_commit_sha: "HEAD", or the commit to check out. */
  commit: string;
  baseDirectory: string;
  dockerComposeLocation: string;
  isShallowCloneEnabled: boolean;
  isSubmodulesEnabled: boolean;
  /**
   * DP-138, a GitHub App: its `-c url.….insteadOf` options, which send the installation token to submodules on the
   * same host too (the token is also in `repositoryUrl`, `scheme://x-access-token:<token>@host/<owner/repo>`).
   */
  gitConfigOptions?: string;
  /**
   * DP-175, HTTPS credentials: the `-c` option of the Basic auth header (gitHttpsCredentialConfigOption()), on the
   * ls-remote and the clone. Coolify's `git` of the later commands (the submodule update) is plain `git` for them.
   */
  httpsCredentialOption?: string;
  /** DP-138, a deploy key: the key (decrypted), the repository's SSH port, and the application's saved SSH host keys. */
  deployKey?: { privateKey: string; port: string | number | null; knownHosts: string | null };
}

/** The deploy key's file on the server: Coolify's customSshKeyLocation. */
const deployKeyFile = (uuid: string): string => `/root/.ssh/id_rsa_coolify_${uuid}`;

/**
 * serverGitSshSetupPrefix(): the SSH client setup git on the server needs for a deploy key, its files removed when
 * the script exits. A public repository over HTTPS and a GitHub App (a token over HTTPS) get none.
 */
function serverGitSshSetupPrefix(input: ServerCheckoutInput): string {
  if (!input.deployKey) return "";
  return `trap 'rm -f ${gitSshConfigFile(input.uuid)} ${gitKnownHostsFile(input.uuid)}' EXIT && ${gitSshSetupCommand(input.uuid, input.deployKey.knownHosts, true)} && `;
}

/** gitSshKeySetupCommands(exec_in_docker: false): the key written to a file of its own, removed when the script exits. */
function serverDeployKeyCommands(input: ServerCheckoutInput): string[] {
  const key = deployKeyFile(input.uuid);
  return [`trap 'rm -f ${key} ${gitSshConfigFile(input.uuid)} ${gitKnownHostsFile(input.uuid)}' EXIT`, "mkdir -p /root/.ssh", `echo '${base64Encode(input.deployKey?.privateKey ?? "")}' | base64 -d | tee ${key} > /dev/null`, `chmod 600 ${key}`];
}

/** The deploy key's GIT_SSH_COMMAND (gitSshCommand() with the key and the repository's port). */
const deployKeySshCommand = (input: ServerCheckoutInput): string => gitSshCommand(input.uuid, input.deployKey?.port ?? null, deployKeyFile(input.uuid));

/**
 * getGitRemoteStatus()'s command, generateGitLsRemoteCommands(exec_in_docker: false): can the server read the repository.
 * A GitHub App's URL carries the token; a deploy key is written first and given to ssh.
 */
export function serverLsRemoteCommand(input: ServerCheckoutInput): string {
  if (!input.deployKey) return `${input.httpsCredentialOption ? `git ${input.httpsCredentialOption}` : "git"} ls-remote -- ${escapeshellarg(input.repositoryUrl)}`;
  return `${serverGitSshSetupPrefix(input)}${[...serverDeployKeyCommands(input), `GIT_SSH_COMMAND="${deployKeySshCommand(input)}" git ls-remote -- ${escapeshellarg(input.repositoryUrl)}`].join(" && ")}`;
}

/** The git command of the later steps, with the clone's credentials (serverCheckout()'s `git`). */
function credentialedGit(input: ServerCheckoutInput): string {
  if (input.deployKey) return `GIT_SSH_COMMAND="${deployKeySshCommand(input)}" git`;
  return input.gitConfigOptions ? `git ${input.gitConfigOptions}` : "git";
}

/** serverCheckout(): the clone without a checkout into /tmp/<uuid>/checkout, its progress on stderr. */
function serverCheckoutCommand(input: ServerCheckoutInput, checkoutDir: string): string {
  const depth = input.isShallowCloneEnabled ? " --depth=1" : "";
  const submodules = input.isSubmodulesEnabled ? ` --recurse-submodules${input.isShallowCloneEnabled ? " --shallow-submodules" : ""}` : "";
  const baseDir = escapeshellarg(checkoutDir);
  const options = input.gitConfigOptions ?? input.httpsCredentialOption;
  const git = options ? `git ${options}` : "git";
  // A deploy key's clone carries its GIT_SSH_COMMAND in front; the later git commands get it from setGitImportSettings().
  const keySsh = input.deployKey ? `GIT_SSH_COMMAND="${deployKeySshCommand(input)}"` : null;
  // setGitImportSettings(onlyCheckout: true): no LFS objects, no submodule update.
  let clone = `export GIT_LFS_SKIP_SMUDGE=1 && ${keySsh ? `${keySsh} ` : ""}${git} clone${depth}${submodules} --no-checkout -b ${escapeshellarg(input.branch)} -- ${escapeshellarg(input.repositoryUrl)} ${baseDir}`;
  if (input.commit !== "HEAD") {
    const commit = escapeshellarg(input.commit);
    const ssh = keySsh ?? `GIT_SSH_COMMAND="${gitSshCommand(input.uuid)}"`;
    if (input.isShallowCloneEnabled) {
      const checkout = `${git} -c advice.detachedHead=false checkout ${commit} >/dev/null 2>&1`;
      if (/^[0-9a-fA-F]{7,39}$/.test(input.commit)) {
        const refspec = escapeshellarg("+refs/heads/*:refs/remotes/origin/*");
        clone += ` && cd ${baseDir} && echo 'Fetching the commit.' && ${ssh} ${git} fetch --depth=1 origin ${refspec} && (${checkout} || (echo 'The commit is not a branch tip. Fetching the full history.' && ${ssh} ${git} fetch --unshallow origin ${refspec} && ${checkout}))`;
      } else {
        clone += ` && cd ${baseDir} && echo 'Fetching the commit.' && ${ssh} ${git} fetch --depth=1 origin ${commit} && ${checkout}`;
      }
    } else {
      clone += ` && cd ${baseDir} && ${ssh} ${git} -c advice.detachedHead=false checkout ${commit} >/dev/null 2>&1`;
    }
  }
  const commands = input.deployKey ? [...serverDeployKeyCommands(input), clone] : [clone];
  return `exec >&2 && ${serverGitSshSetupPrefix(input)}${commands.join(" && ").replaceAll(" clone ", " clone --quiet ")}`;
}

/** composeFileReadCommands(): clone on the server and print the Compose file from the Git objects. */
export function composeFileReadCommands(input: ServerCheckoutInput): string[] {
  const checkoutDir = `/tmp/${input.uuid}/checkout`;
  const clone = serverCheckoutCommand(input, checkoutDir);
  const git = credentialedGit(input);
  const composeFile = `${input.baseDirectory.replace(/\/+$/, "")}${input.dockerComposeLocation}`.replace(/^\/+/, "");
  const submodule = input.isSubmodulesEnabled
    ? `cd ${escapeshellarg(checkoutDir)} && git read-tree HEAD && git ls-files -s | while read -r mode object stage path; do if [ "$mode" = 160000 ]; then case ${escapeshellarg(composeFile)} in "$path"/*) ${git} submodule update --init --recursive${input.isShallowCloneEnabled ? " --depth=1" : ""} -- "$path" >/dev/null || exit 1 ;; esac; fi; done`
    : null;
  const enterSubmodule =
    submodule === null
      ? ""
      : [
          'while sub=$(git ls-tree -r HEAD | while read -r mode type object path; do',
          'if [ "$mode" = 160000 ]; then case "$file" in "$path"/*) echo "$path"; break ;; esac; fi; done) && [ -n "$sub" ];',
          'do cd "$sub" || exit 1; file="${file#"$sub"/}"; done;',
        ].join(" ");
  const read = [
    `file=${escapeshellarg(composeFile)};`,
    enterSubmodule,
    'git ls-tree HEAD -- "$file" | {',
    "read -r mode type object path;",
    'case "$mode" in',
    "100644|100755) ;;",
    "120000) echo 'The Docker Compose file is a symbolic link.' >&2; exit 1 ;;",
    "*) echo 'No such file' >&2; exit 1 ;;",
    "esac;",
    `if [ "$(git cat-file -s "$object")" -gt ${MAX_DOCKER_COMPOSE_SIZE_BYTES} ]; then echo '${COMPOSE_TOO_LARGE_MARKER}';`,
    'else git cat-file blob "$object"; fi;',
    "}",
  ].join(" ");
  return [`rm -rf /tmp/${input.uuid}`, `mkdir -p /tmp/${input.uuid}`, `cd /tmp/${input.uuid}`, `sh -c ${escapeshellarg(submodule === null ? clone : `${clone} && ${submodule}`)}`, `cd ${checkoutDir}`, `sh -c ${escapeshellarg(read)}`];
}

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
/** Str::limit($line, 300) */
const limit = (line: string, length: number): string => ([...line].length <= length ? line : `${[...line].slice(0, length).join("").replace(/\s+$/, "")}...`);

/** gitFailureReason(): the last lines of git's error for the user, credentials in URLs removed. */
export function gitFailureReason(errorOutput: string): string {
  const cleaned = phpTrim(errorOutput).replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@'"]+@/gi, "$1***@");
  if (cleaned.includes("you have requested strict checking")) {
    return `<br><br>Reason: ${escapeHtml("No SSH host key is saved for this Git host, and the SSH client on the server (OpenSSH older than 7.6) cannot trust a new host key on first use. Open Source > SSH host keys and use Fetch current host key. Compare the fingerprint with the Git host administrator before you accept it.")}`;
  }
  if (cleaned.includes("Host key verification failed")) {
    return `<br><br>Reason: ${escapeHtml("The Git host sent an SSH host key that is not the saved or published key. Open Source > SSH host keys and use Fetch current host key. Compare the fingerprint with the Git host administrator before you accept it.")}`;
  }
  const lines = cleaned
    .split("\n")
    .map((line) => phpTrim(line))
    .filter((line) => line !== "" && line !== "0");
  const ignored = ["Cloning into", "Warning: Permanently added", "Control socket connect(", "ControlSocket ", "mux_client_", "Please make sure you have the correct access rights", "and the repository exists."];
  let reason = lines.filter((line) => !ignored.some((prefix) => line.startsWith(prefix))).slice(-10);
  if (reason.length === 0) reason = lines.slice(-1);
  return reason.length === 0 ? "" : `<br><br>Reason: ${reason.map((line) => escapeHtml(limit(line, 300))).join("<br>")}`;
}

/** A Coolify RuntimeException of loadComposeFile(): its message with the lines a toast joins with <br> on lines of their own. */
export class ComposeReadError extends Error {}

const brLines = (text: string): string => text.replace(/<br>/g, "\n");

/**
 * Application::loadComposeFile() up to the file: the server can read the repository (getGitRemoteStatus), the file is
 * read from the Git objects and the folder removed again. Throws Coolify's messages as ComposeReadError.
 */
export async function readComposeFile(instant: (commands: string[], throwError?: boolean) => Promise<string | null>, input: ServerCheckoutInput): Promise<string> {
  try {
    await instant([serverLsRemoteCommand(input)]);
  } catch (e) {
    throw new ComposeReadError(brLines(`Failed to read Git source. Please verify repository access and try again.${gitFailureReason(e instanceof Error ? e.message : String(e))}`));
  }
  const workdir = input.baseDirectory.replace(/\/+$/, "");
  const file = `${workdir}${input.dockerComposeLocation}`;
  let content: string | null;
  try {
    content = await instant(composeFileReadCommands(input));
    if (content === COMPOSE_TOO_LARGE_MARKER || new TextEncoder().encode(content ?? "").length > MAX_DOCKER_COMPOSE_SIZE_BYTES) throw new ComposeReadError("Docker Compose file exceeds the 5 MiB size limit.");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("The Docker Compose file is a symbolic link.")) throw new ComposeReadError(`Docker Compose file at ${file} (branch: ${input.branch}) is a symbolic link. Freeploy reads only regular files from the repository. Commit the file itself instead of a link to it.`);
    if (message.includes("No such file")) throw new ComposeReadError(brLines(`Docker Compose file not found at: ${file} (branch: ${input.branch})<br><br>Check if you used the right extension (.yaml or .yml) in the compose file name.`));
    if (message.includes("fatal: repository") && message.includes("does not exist")) {
      if (input.deployKey) throw new ComposeReadError("Your deploy key does not have access to the repository. Please check your deploy key and try again.");
      throw new ComposeReadError("Repository does not exist. Please check your repository URL and try again.");
    }
    if (message.includes("exceeds the 5 MiB size limit")) throw e;
    throw new ComposeReadError(brLines(`Failed to read the Docker Compose file from the repository.${gitFailureReason(message)}`));
  } finally {
    await instant([`rm -rf /tmp/${input.uuid}`], false);
  }
  return content ?? "";
}

// ── env_file ────────────────────────────────────────────────────────────────────────────────────────────

const envFileEntries = (envFile: PhpValue): PhpValue[] => (envFile === null ? [] : envFile instanceof PhpArray ? envFile.values() : [envFile]);
const envFileEntryPath = (entry: PhpValue): string => (entry instanceof PhpArray ? phpString(entry.get("path") ?? "") : phpString(entry));
const isCoolifyEnvFile = (entry: PhpValue): boolean => [".env", "./.env"].includes(envFileEntryPath(entry));

/** composeEnvFileProjectPath(): a relative env file's path from the repository directory, or null. */
export function composeEnvFileProjectPath(path: string, composeDirectory: string): string | null {
  if (path === "" || path.startsWith("/")) return null;
  const segments: string[] = [];
  for (const segment of `${composeDirectory.replace(/^\/+|\/+$/g, "")}/${path}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length === 0 ? null : segments.join("/");
}

/** dirname() of the Compose location, trimmed of slashes: the directory env files are read from. */
export function composeDirectoryOf(location: string): string {
  const index = location.lastIndexOf("/");
  const directory = index <= 0 ? (index === 0 ? "/" : ".") : location.slice(0, index);
  return directory.replace(/^\/+|\/+$/g, "") === "." ? "" : directory.replace(/^\/+|\/+$/g, "");
}

/** The env files of the Compose services that withRepositoryEnvFiles() asks the repository about. */
export function repositoryEnvFileCandidates(composeFile: PhpArray, composeDirectory: string): string[] {
  const candidates: string[] = [];
  for (const service of collect(dataGet(composeFile, "services", new PhpArray())).values()) {
    for (const entry of envFileEntries(dataGet(service, "env_file"))) {
      if (isCoolifyEnvFile(entry)) continue;
      const path = composeEnvFileProjectPath(envFileEntryPath(entry), composeDirectory);
      if (path !== null && path !== "" && path !== "0" && !candidates.includes(path)) candidates.push(path);
    }
  }
  return candidates;
}

/** existingRepositoryFiles()'s command: the candidates that are regular files inside the repository. */
export function existingRepositoryFilesCommand(workdir: string, paths: string[]): string {
  const quoted = paths.map((path) => escapeshellarg(path)).join(" ");
  return `wd=$(readlink -f ${escapeshellarg(workdir)}); for p in ${quoted}; do r=$(readlink -f "$wd/$p") && [ -f "$r" ] && case "$r" in "$wd"/*) echo "$p";; esac; done; true`;
}

/** withRepositoryEnvFiles(): each service's env files that are in the repository, then `.env`; the others with a warning. */
export function withRepositoryEnvFiles(composeFile: PhpArray, composeDirectory: string, existing: string[]): { compose: PhpArray; warnings: string[] } {
  const warnings: string[] = [];
  const result = composeFile.clone();
  const services = new PhpArray();
  for (const [name, service] of collect(dataGet(composeFile, "services", new PhpArray()))) {
    const files: PhpValue[] = [];
    for (const entry of envFileEntries(dataGet(service, "env_file"))) {
      if (isCoolifyEnvFile(entry)) continue;
      const path = composeEnvFileProjectPath(envFileEntryPath(entry), composeDirectory);
      if (path === null || !existing.includes(path)) {
        warnings.push(`Warning: the env_file ${envFileEntryPath(entry)} of service ${String(name)} is not a file in the repository. Freeploy skips it.`);
        continue;
      }
      files.push(entry instanceof PhpArray ? entry.clone().set("path", path) : path);
    }
    const kept: PhpValue[] = [];
    for (const entry of [...files, ".env"]) {
      const same = (other: PhpValue): boolean => (entry instanceof PhpArray || other instanceof PhpArray ? dumpYaml(entry, 0) === dumpYaml(other, 0) : phpString(entry) === phpString(other));
      if (!kept.some(same)) kept.push(entry);
    }
    const updated = service instanceof PhpArray ? service.clone() : new PhpArray();
    updated.set("env_file", PhpArray.list(kept));
    services.set(name, updated);
  }
  result.set("services", services);
  return { compose: result, warnings };
}

// ── Images ──────────────────────────────────────────────────────────────────────────────────────────────

/** registry_image_compose_services(): the services that get their image from a registry, not from a build. */
export function registryImageComposeServices(composeFile: PhpArray): string[] {
  const services = collect(dataGet(composeFile, "services", new PhpArray()));
  const builtImages = services
    .values()
    .filter((service) => !blank(dataGet(service, "build")))
    .map((service) => dataGet(service, "image"))
    .filter((image) => image !== null && image !== false && image !== "" && image !== "0");
  return services
    .entries()
    .filter(([, service]) => !blank(dataGet(service, "image")) && blank(dataGet(service, "build")) && !builtImages.some((image) => phpString(image) === phpString(dataGet(service, "image"))))
    .map(([name]) => String(name));
}

/** add_build_fingerprint_to_compose(): the fingerprint as a label of every image the file builds. */
export function withBuildFingerprint(composeFile: PhpArray, fingerprint: string): PhpArray {
  const result = deepClone(composeFile) as PhpArray;
  const services = result.get("services");
  if (!(services instanceof PhpArray)) return result;
  for (const [name, original] of services) {
    if (!(original instanceof PhpArray) || !original.has("build")) continue;
    const service = original.clone();
    let build = service.get("build") ?? null;
    if (typeof build === "string") build = PhpArray.from<PhpValue>([["context", build]]);
    const buildArray = build instanceof PhpArray ? build.clone() : new PhpArray();
    const existing = buildArray.get("labels");
    const labels = existing instanceof PhpArray ? existing.clone() : new PhpArray();
    if (labels.isList()) labels.push(`${BUILD_FINGERPRINT_LABEL}=${fingerprint}`);
    else labels.set(BUILD_FINGERPRINT_LABEL, fingerprint);
    buildArray.set("labels", labels);
    service.set("build", buildArray);
    services.set(name, service);
  }
  return result;
}

/** The images can_reuse_docker_compose_images() looks for: every built service's, when each is "<uuid>_<service>:<commit>". */
export function reusableComposeImages(composeFile: PhpArray, applicationUuid: string, commit: string): string[] | null {
  const images: [PhpValue, string][] = [];
  for (const [name, service] of collect(dataGet(composeFile, "services", new PhpArray()))) {
    if (dataGet(service, "build") === null) continue;
    images.push([dataGet(service, "image"), `${applicationUuid}_${String(name)}:${commit}`]);
  }
  if (images.length === 0 || images.some(([image, expected]) => image !== expected)) return null;
  return images.map(([, expected]) => expected);
}

// ── Build contexts and Dockerfiles ──────────────────────────────────────────────────────────────────────

const REMOTE_CONTEXT = /^[a-z][a-z0-9+.-]*:\/\/|^git@/i;

/** resolveComposeDockerfilePath() */
export function resolveComposeDockerfilePath(build: PhpValue): string | null {
  if (typeof build !== "string" && !(build instanceof PhpArray)) return null;
  const context = typeof build === "string" ? build : dataGet(build, "context", ".");
  const dockerfile = build instanceof PhpArray ? dataGet(build, "dockerfile", "Dockerfile") : "Dockerfile";
  if (typeof context !== "string" || typeof dockerfile !== "string" || context === "" || (build instanceof PhpArray && build.has("dockerfile_inline"))) return null;
  if (`${context}${dockerfile}`.includes("$") || REMOTE_CONTEXT.test(context)) return null;
  return dockerfile.startsWith("/") ? dockerfile : `${context.replace(/\/+$/, "")}/${dockerfile}`;
}

/** composeBuildContextOutsideRepository() */
function composeBuildContextOutsideRepository(build: PhpValue, baseDirectory: string): string | null {
  const context = typeof build === "string" ? build : build instanceof PhpArray ? dataGet(build, "context") : null;
  if (typeof context !== "string" || context === "" || context.startsWith("/") || context.includes("$") || REMOTE_CONTEXT.test(context)) return null;
  let depth = 0;
  for (const segment of `${baseDirectory.replace(/^\/+|\/+$/g, "")}/${context}`.split("/")) {
    if (segment === "..") {
      depth--;
      if (depth < 0) return context;
    } else if (segment !== "" && segment !== ".") depth++;
  }
  return null;
}

/** ensure_compose_build_contexts_inside_repository(): Coolify's message for the first context outside, or null. */
export function composeBuildContextOutsideMessage(composeFile: PhpArray, baseDirectoryColumn: string | null, dockerComposeLocation: string): string | null {
  const baseDirectory = `/${(baseDirectoryColumn ?? "").replace(/^\/+|\/+$/g, "")}`;
  for (const [name, service] of collect(dataGet(composeFile, "services", new PhpArray()))) {
    const context = composeBuildContextOutsideRepository(dataGet(service, "build"), baseDirectory);
    if (context === null) continue;
    let message = `The build context "${context}" of service "${String(name)}" is outside the repository. Freeploy runs Docker Compose in the base directory (${baseDirectory}), not in the directory of the Compose file, so relative paths resolve from the base directory.`;
    const composeDirectory = composeDirectoryOf(dockerComposeLocation);
    if (composeDirectory !== "") {
      const slash = dockerComposeLocation.lastIndexOf("/");
      message += ` If the paths in the file are relative to the Compose file, set Base Directory to ${baseDirectory.replace(/\/+$/, "")}/${composeDirectory} and Docker Compose Location to /${dockerComposeLocation.slice(slash + 1)}.`;
    } else {
      message += " Change the build context so that it stays inside the repository.";
    }
    return message;
  }
  return null;
}

/** composeArgInjectionSkippedMessage() */
export function composeArgInjectionSkippedMessage(serviceName: string, build: PhpValue, names: string[]): string {
  const context = typeof build === "string" ? build : dataGet(build, "context");
  const dockerfile = build instanceof PhpArray ? dataGet(build, "dockerfile") : null;
  const reason =
    build instanceof PhpArray && build.has("dockerfile_inline")
      ? "the service uses an inline Dockerfile (dockerfile_inline)"
      : typeof context === "string" && REMOTE_CONTEXT.test(context)
        ? "the build context is a remote Git URL"
        : (typeof context === "string" && context.includes("$")) || (typeof dockerfile === "string" && dockerfile.includes("$"))
          ? "the build context or Dockerfile path uses variables"
          : "Freeploy cannot read the build definition";
  const valid = names.filter((name) => isValidEnvironmentVariableKey(name));
  const sorted = [...valid.filter((name) => !name.startsWith("COOLIFY_")), ...valid.filter((name) => name.startsWith("COOLIFY_"))];
  const message = `Skipping ARG injection for service ${serviceName}: ${reason}. Docker ignores build-time variables that the Dockerfile does not declare, so add 'ARG <NAME>' lines to the Dockerfile for the ones you need`;
  if (sorted.length === 0) return `${message}.`;
  const listed = sorted.slice(0, 10).join(", ");
  const more = sorted.length - 10;
  return more > 0 ? `${message}: ${listed} and ${more} more.` : `${message}: ${listed}.`;
}

// ── Variables ───────────────────────────────────────────────────────────────────────────────────────────

/** isGeneratedDockerComposeEnvironmentVariable() */
export const isGeneratedComposeVariable = (key: string): boolean => key.startsWith("SERVICE_FQDN_") || key.startsWith("SERVICE_URL_") || key.startsWith("SERVICE_NAME_");

/** dockerComposeEnvironmentVariableShouldBeUnset(): a variable without a value that the file passes through or refers to. */
export function dockerComposeEnvironmentVariableShouldBeUnset(dockerCompose: string | null, key: string, value: string | null): boolean {
  if (value !== null || blank(dockerCompose)) return false;
  let yaml: PhpValue;
  try {
    yaml = parseDockerComposeYaml(dockerCompose ?? "");
  } catch {
    yaml = null;
  }
  for (const service of collect(dataGet(yaml, "services", new PhpArray())).values()) {
    const environment = collect(dataGet(service, "environment", new PhpArray()));
    if (environment.size === 0) continue;
    const passthrough = extractDockerComposePassthroughKeys(environment);
    for (const envKey of convertToKeyValueCollection(environment).keys()) if (String(envKey) === key && passthrough.includes(key)) return true;
  }
  return extractDockerComposeEnvironmentVariableReferences(dockerCompose).includes(key);
}

/** The application as the variables of a Compose deployment read it. */
export interface ComposeVariablesInput {
  uuid: string;
  name: string;
  fqdn: string | null;
  docker_compose_raw: string | null;
  docker_compose: string | null;
  docker_compose_domains: string | null;
  includeSourceCommit: boolean;
  includeCoolifyDefaultVariables: boolean | null;
  commit: string;
  projectName: string;
  environmentName: string;
  serverIp: string | null;
  /** The production variables, in the order of the Environment Variables page (or by key, when sorted); a preview's own. */
  variables: RuntimeVariable[];
  /**
   * DP-149, a preview deployment: `variables` are its deployed preview variables, fqdn and docker_compose_domains its
   * own; SERVICE_NAME_* come from its Compose file (previewComposeServiceNameVariables()), the port forms of
   * SERVICE_URL_* from the keys of the production variables, and its .env gets the production runtime variables
   * it has no preview variable of (previewGetsProductionRuntimeFallback()).
   */
  preview?: { serviceNames: Array<[string, string]>; storedKeys: string[]; fallback: RuntimeVariable[] };
}

/** Application::MAX_DOCKER_COMPOSE_SIZE_BYTES's marker and the others of pullRequestComposeFileReadCommand(). */
export const PULL_REQUEST_COMPOSE_MARKERS = { notFound: "__COOLIFY_COMPOSE_NOT_FOUND__", symlink: "__COOLIFY_COMPOSE_SYMLINK__", tooLarge: COMPOSE_TOO_LARGE_MARKER } as const;

/**
 * pullRequestComposeFileReadCommand() (DP-149): the content of a regular file inside the repository, or a marker when the
 * file is missing, a symbolic link (also through a linked directory), or larger than the size limit.
 */
export function pullRequestComposeFileReadCommand(path: string, repositoryRoot: string): string {
  return [
    `file=${escapeshellarg(path)}; root=${escapeshellarg(repositoryRoot.replace(/\/+$/, ""))};`,
    'if [ -L "$file" ]; then echo __COOLIFY_COMPOSE_SYMLINK__;',
    'elif [ ! -f "$file" ]; then echo __COOLIFY_COMPOSE_NOT_FOUND__;',
    'else case "$(realpath "$file")" in',
    `"$root"/*) if [ "$(stat -c %s "$file")" -gt ${MAX_DOCKER_COMPOSE_SIZE_BYTES} ]; then echo __COOLIFY_COMPOSE_TOO_LARGE__; else cat "$file"; fi ;;`,
    "*) echo __COOLIFY_COMPOSE_SYMLINK__ ;;",
    "esac; fi",
  ].join(" ");
}

const has = (variables: RuntimeVariable[], key: string): boolean => variables.some((variable) => variable.key === key);

/** generate_coolify_env_variables() of a Compose application (parser version 3 and later) that is no preview. */
function composeCoolifyVariables(input: ComposeVariablesInput, forBuildTime: boolean): Array<[string, string]> {
  const envs = new Map<string, string>();
  if ((!forBuildTime || input.includeSourceCommit) && !has(input.variables, "SOURCE_COMMIT")) envs.set("SOURCE_COMMIT", input.commit);
  if (!has(input.variables, "COOLIFY_FQDN")) envs.set("COOLIFY_URL", input.fqdn ?? "");
  if (!has(input.variables, "COOLIFY_URL")) envs.set("COOLIFY_FQDN", hostsFromFqdn(input.fqdn));
  // The parser sets it in each Compose service; Docker Compose reads it from .env for ${COOLIFY_RESOURCE_UUID} in the file.
  if (!forBuildTime && !has(input.variables, "COOLIFY_RESOURCE_UUID")) envs.set("COOLIFY_RESOURCE_UUID", input.uuid);
  if (!forBuildTime && input.includeCoolifyDefaultVariables !== false) {
    const defaults: Array<[string, string | null]> = [["COOLIFY_APP_NAME", input.name], ["COOLIFY_PROJECT_NAME", input.projectName], ["COOLIFY_ENVIRONMENT_NAME", input.environmentName], ["COOLIFY_SERVER_IP", input.serverIp]];
    for (const [key, value] of defaults) if (value !== null && !has(input.variables, key)) envs.set(key, value);
  }
  return [...envs];
}

/** composeServiceUrlVariables(): SERVICE_URL_* and SERVICE_FQDN_* of the domains, and the stored port forms. */
export function composeServiceUrlVariables(domainsJson: string | null, storedKeys: string[]): Array<[string, string]> {
  const variables = new Map<string, string>();
  for (const [forServiceName, domain] of phpJsonDecodeArray(domainsJson)) {
    const parsedDomain = domain instanceof PhpArray ? domain.get("domain") ?? null : domain;
    if (typeof parsedDomain !== "string" || blank(parsedDomain)) continue;
    const first = parsedDomain.split(",")[0] ?? "";
    const url = parseUrl(first);
    const host = url?.host ?? "";
    const path = url?.path ?? "/";
    const userInfo = url?.user ? `${url.user}${url.pass !== undefined ? `:${url.pass}` : ""}@` : "";
    const scheme = (url?.scheme ?? "").toLowerCase();
    const text = `${scheme !== "" ? `${scheme}://` : host !== "" ? "//" : ""}${host !== "" ? `${userInfo}${host}` : ""}${path !== "/" ? path : ""}${url?.query ? `?${url.query}` : ""}${url?.fragment ? `#${url.fragment}` : ""}`;
    const values: Record<string, string> = { URL: text, FQDN: host };
    const serviceEnvKey = normalizeComposeServiceName(String(forServiceName)).toUpperCase();
    for (const type of ["URL", "FQDN"]) variables.set(`SERVICE_${type}_${serviceEnvKey}`, values[type] ?? "");
    const pattern = new RegExp(`^SERVICE_(URL|FQDN)_${serviceEnvKey.replace(/[.\\+*?[^\]$(){}=!<>|:\-#/]/g, "\\$&")}_(\\d+)$`);
    for (const key of storedKeys) {
      const match = pattern.exec(key);
      if (match) variables.set(key, `${values[match[1] ?? ""] ?? ""}:${match[2] ?? ""}`);
    }
  }
  return [...variables];
}

/** SERVICE_NAME_<NAME> of every service of the parsed Compose file. */
function serviceNameVariables(dockerCompose: string | null): Array<[string, string]> {
  let yaml: PhpValue = null;
  try {
    yaml = parseDockerComposeYaml(dockerCompose ?? "");
  } catch {
    yaml = null;
  }
  return collect(dataGet(yaml, "services", new PhpArray()))
    .keys()
    .map((name) => [`SERVICE_NAME_${String(name).replaceAll("-", "_").replaceAll(".", "_").toUpperCase()}`, String(name)] as [string, string]);
}

const omitBlank = (input: ComposeVariablesInput, variable: RuntimeVariable): boolean => dockerComposeEnvironmentVariableShouldBeUnset(input.docker_compose_raw ?? input.docker_compose, variable.key, variable.value);

/** generate_env_variables(): $this->env_args of a Compose build, by name. */
export function composeEnvArgs(input: ComposeVariablesInput): Array<[string, string]> {
  const args = new Map<string, string>();
  if (input.includeSourceCommit) args.set("SOURCE_COMMIT", input.commit);
  for (const [key, value] of composeCoolifyVariables(input, true)) if (value !== "") args.set(key, value);
  for (const variable of buildtimeVariables(input.variables, true)) {
    if (isGeneratedComposeVariable(variable.key) || omitBlank(input, variable)) continue;
    args.set(variable.key, usesRemoteSecretReferences(variable) ? rawValue(variable) : resolvedValue(variable));
  }
  return [...args];
}

/** generate_buildtime_environment_variables() of a Compose build: the lines of /artifacts/build-time.env. */
export function composeBuildtimeEnvironmentVariables(input: ComposeVariablesInput): string[] {
  const dict = new Map<string, string>();
  for (const [key, value] of composeCoolifyVariables(input, true)) dict.set(key, escapeBashEnvValue(value));
  for (const [key, value] of input.preview?.serviceNames ?? serviceNameVariables(input.docker_compose)) dict.set(key, escapeBashEnvValue(value));
  for (const [key, value] of composeServiceUrlVariables(input.docker_compose_domains, storedKeysOf(input))) dict.set(key, escapeBashEnvValue(value));
  for (const variable of buildtimeVariables(input.variables)) {
    if (isGeneratedComposeVariable(variable.key) || omitBlank(input, variable)) continue;
    if (usesRemoteSecretReferences(variable)) {
      dict.set(variable.key, escapeBashEnvValue(rawValue(variable)));
      continue;
    }
    const resolved = resolvedValue(variable);
    dict.set(variable.key, variable.is_literal || variable.is_multiline ? escapeBashEnvValue(phpTrim(resolved, "'")) : escapeBashDoubleQuoted(resolved));
  }
  return [...dict].map(([key, value]) => `${validatedBuildtimeKey(key, "the build-time environment")}=${value}`);
}

const RUNTIME_BUILDPACK_CONTROL_VARIABLES = ["NIXPACKS_PHP_ROOT_DIR", "NIXPACKS_PHP_FALLBACK_PATH", "NIXPACKS_SPA_OUTPUT_DIR", "RAILPACK_SKIP_MIGRATIONS"];
const isRuntimeScoped = (key: string): boolean => RUNTIME_BUILDPACK_CONTROL_VARIABLES.includes(key) || !(key.startsWith("NIXPACKS_") || key.startsWith("RAILPACK_"));

/** generate_runtime_environment_variables() of a Compose application: the lines of its .env file. */
export function composeRuntimeEnvironmentVariables(input: ComposeVariablesInput): string[] {
  const lines = composeCoolifyVariables(input, false).map(([key, value]) => `${key}=${escapeComposeEnvFileValue(value)}`);
  for (const [key, value] of composeServiceUrlVariables(input.docker_compose_domains, storedKeysOf(input))) lines.push(`${key}=${value}`);
  for (const [key, value] of input.preview?.serviceNames ?? serviceNameVariables(input.docker_compose)) lines.push(`${key}=${value}`);
  const runtime = input.variables.filter((variable) => isRuntimeScoped(variable.key) && !isGeneratedComposeVariable(variable.key) && variable.is_runtime);
  const referencesService = (variable: RuntimeVariable): boolean => (variable.value ?? "").startsWith("$SERVICE_") || (variable.value ?? "").includes("${SERVICE_");
  for (const variable of [...runtime.filter((v) => !referencesService(v)), ...runtime.filter(referencesService)]) {
    if (omitBlank(input, variable)) continue;
    lines.push(runtimeEnvironmentAssignment(variable));
  }
  if (input.preview) {
    // The production runtime variables that have no preview variable; HOST unless the preview or a line sets it.
    for (const variable of input.preview.fallback) if (!omitBlank(input, variable)) lines.push(runtimeEnvironmentAssignment(variable));
    if (!has(input.variables, "HOST") && !lines.some((line) => line.startsWith("HOST="))) lines.push("HOST=0.0.0.0");
    return lines;
  }
  if (!has(input.variables, "HOST")) lines.push("HOST=0.0.0.0");
  return lines;
}

/** environment_variables()->pluck('key'): the production keys, whose port forms of SERVICE_URL_* are written. */
const storedKeysOf = (input: ComposeVariablesInput): string[] => input.preview?.storedKeys ?? input.variables.map((variable) => variable.key);

/** compose_build_interpolation_variables(): the runtime lines of the variables the file uses outside its build sections. */
export function composeBuildInterpolationLines(composeFile: PhpArray, buildEnvironment: string[], runtimeLines: () => string[]): string[] {
  const compose = deepClone(composeFile) as PhpArray;
  const flatten = (value: PhpValue): PhpValue[] => (value instanceof PhpArray ? value.values().flatMap(flatten) : [value]);
  const references = (value: PhpValue): string[] => flatten(value).flatMap((leaf) => extractDockerComposeEnvironmentVariableReferences(leaf));
  const readByBuilds: string[] = collect(dataGet(compose, "secrets", new PhpArray()))
    .values()
    .map((secret) => dataGet(secret, "environment"))
    .filter((name) => name !== null && name !== false && name !== "" && name !== "0")
    .map((name) => phpString(name));
  const services = compose.get("services");
  if (services instanceof PhpArray) {
    for (const [name, service] of services.entries()) {
      const build = dataGet(service, "build");
      if (build === null) continue;
      const args = dataGet(build, "args", new PhpArray());
      const argNames = args instanceof PhpArray && args.isList() ? args.values().map((arg) => phpString(arg).split("=", 1)[0] ?? "") : args instanceof PhpArray ? args.keys().map(String) : [];
      readByBuilds.push(...argNames, ...references(build instanceof PhpArray ? build : collect(build)));
      if (service instanceof PhpArray) {
        const copy = service.clone();
        copy.delete("build");
        services.set(name, copy);
      }
    }
  }
  const buildKeys = buildEnvironment.map((line) => line.split("=", 1)[0] ?? "");
  const keys = [...new Set(references(compose))].filter((key) => !readByBuilds.includes(key) && !buildKeys.includes(key));
  if (keys.length === 0) return [];
  return runtimeLines().filter((line) => keys.includes(line.split("=", 1)[0] ?? ""));
}

/** Freeploy's build fingerprint (see the head of this file). */
export async function composeBuildFingerprint(buildSettings: Record<string, unknown>, buildEnvironment: string[], coolifyVariables: string | null): Promise<string> {
  const data = new TextEncoder().encode(JSON.stringify([buildSettings, buildEnvironment, coolifyVariables]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ── Volumes the user deleted ────────────────────────────────────────────────────────────────────────────

/** composeProjectMountsCommand() */
export function composeProjectMountsCommand(projectName: string): string {
  const format = '{"name":{{json .Name}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"imageVolumes":{{json .Config.Volumes}},"mounts":{{json .Mounts}}}';
  return `docker ps -aq --filter ${escapeshellarg(`label=com.docker.compose.project=${projectName}`)} | xargs -r docker inspect --format ${escapeshellarg(format)} 2>/dev/null || true`;
}

/** composeServiceVolumeTargets(): the container paths of a service's volumes, or null when one is not literal. */
function composeServiceVolumeTargets(volumes: PhpValue): string[] | null {
  const targets: string[] = [];
  for (const volume of volumes instanceof PhpArray ? volumes.values() : []) {
    let target: PhpValue;
    if (volume instanceof PhpArray) {
      target = dataGet(volume, "target");
    } else {
      // source:target:mode, where the source can contain colons, for example ${DATA:-/data}.
      const parts = phpString(volume).split(":");
      if (parts.length > 1 && /^[a-zA-Z,]+$/.test(parts[parts.length - 1] ?? "")) parts.pop();
      target = parts[parts.length - 1] ?? null;
    }
    if (typeof target !== "string" || !target.startsWith("/")) return null;
    targets.push(target.replace(/\/+$/, "") || "/");
  }
  return targets;
}

/** composeContainersWithRemovedVolumes(): container name → the deleted volume it would keep. */
export function composeContainersWithRemovedVolumes(projectMounts: string, composeServices: PhpValue, uuid: string, storageNames: string[]): Array<[string, string]> {
  const normalize = (path: string): string => path.replace(/\/+$/, "") || "/";
  const containers = new Map<string, string>();
  for (const line of phpTrim(projectMounts).split(/\r\n|\n|\r/)) {
    let container: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(line);
      container = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      container = null;
    }
    const service = container?.service;
    if (!container || typeof service !== "string" || !(dataGet(composeServices, [service]) instanceof PhpArray)) continue;
    const targets = composeServiceVolumeTargets(dataGet(composeServices, [service, "volumes"], new PhpArray()));
    if (targets === null) continue;
    const imageVolumes = Object.keys((container.imageVolumes as Record<string, unknown> | null) ?? {}).map(normalize);
    for (const mount of (container.mounts as Array<Record<string, unknown>> | null) ?? []) {
      const name = String(mount.Name ?? "");
      const path = normalize(String(mount.Destination ?? ""));
      if (mount.Type !== "volume" || !name.startsWith(`${uuid}_`) || storageNames.includes(name) || !imageVolumes.includes(path) || targets.includes(path)) continue;
      containers.set(String(container.name ?? "").replace(/^\/+/, ""), name);
    }
  }
  return [...containers];
}

// ── Content files (DP-154) ──────────────────────────────────────────────────────────────────────────────

/**
 * LocalFileVolume::isAdminControlledComposeMount() of an application's file storage: a bind mount of the Compose file
 * (the mount's target, a local source that resolves to the storage's path) keeps the host path the administrator wrote.
 * The Compose source directory of an application is its own directory (composeResourceDirectory()).
 */
export function isAdminControlledComposeMount(dockerComposeRaw: string | null, file: { fs_path: string; mount_path: string | null }, workdir: string): boolean {
  if (typeof dockerComposeRaw !== "string" || dockerComposeRaw === "") return false;
  try {
    const services = dataGet(parseDockerComposeYaml(dockerComposeRaw), "services", new PhpArray());
    if (!(services instanceof PhpArray)) return false;
    for (const service of services.values()) {
      const volumes = dataGet(service, "volumes", new PhpArray());
      if (!(volumes instanceof PhpArray)) continue;
      for (const volume of volumes.values()) {
        let source: PhpValue;
        let target: PhpValue;
        if (typeof volume === "string") {
          const parsed = parseDockerVolumeString(volume);
          source = parsed.source;
          target = parsed.target;
        } else {
          source = dataGet(volume, "source");
          target = dataGet(volume, "target");
        }
        if (phpString(target) !== file.mount_path || !sourceIsLocal(phpString(source))) continue;
        const fsPath = normalizeUnixPath(file.fs_path);
        if (normalizeUnixPath(legacyReplaceLocalSource(phpString(source), workdir)) === fsPath) return true;
        let resolved: string;
        try {
          resolved = replaceLocalSource(phpString(source), workdir);
        } catch {
          continue;
        }
        if (normalizeUnixPath(resolved) === fsPath) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}
