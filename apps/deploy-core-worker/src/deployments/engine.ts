// Derived from coollabsio/coolify@91b7e3e:app/Jobs/ApplicationDeploymentJob.php (handle, networkHostFlags,
// deploy_docker_compose_buildpack, loadComposeFileForDeployment, parseComposeFileForDeployment, build_docker_compose_images,
// save_buildtime_environment_variables, pull_docker_compose_images, start_docker_compose_services, stopComposeDeployment,
// detectBuildKitCapabilities, decide_what_to_do, post_deployment, deploy_dockerimage_buildpack,
// write_deployment_configurations, save_runtime_environment_variables, rolling_update,
// wait_for_proxy_to_route_new_container, proxyLabelsChanged, health_check, query_logs, create_workdir,
// hostCaBundleMount, dockerConfigPath, prepare_builder_image, write_compose_file_to_workdir,
// graceful_shutdown_container, removeContainerWithTimeout, stop_running_container, oldGeneratedContainerNames,
// containerNamesToRemove, start_by_compose_file, pull_docker_image, resolveCommandContainer,
// run_pre_deployment_command, run_post_deployment_command, checkForCancellation, startDeployPhase,
// transitionToStatus, isInTerminalState, handleSuccessfulDeployment, handleFailedDeployment, failed),
// app/Traits/ExecuteRemoteCommand.php (execute_remote_command, executeCommandWithProcess, commandFailureMessage and
// its hints, redactSensitiveCommandPayloads, saveCommandOutput), app/Models/{Application,Server,StandaloneDocker}.php
// (the status mutator, isFunctional, hasPlaceholderIp, proxyConnectCommand), bootstrap/helpers/remoteProcess.php
// (instant_remote_process, excludeCertainErrors), bootstrap/helpers/docker.php (executeInDocker,
// getCurrentApplicationContainerStatus, containersOwnedBy, format_docker_command_output_to_json) and
// bootstrap/helpers/shared.php (validateGitRef, generate_readme_file, sanitize_string, coolifyHelperImage)
// (Apache-2.0), modified.
//
// The deployment of a Docker image application — one server, no preview, no Swarm — as Coolify's job runs it:
// the same commands in the same order with the same flags, the same log entries, the same status updates. It
// is written against an executor and a store, and every source of time is given to it, so it runs the same in
// a test as in a Workflow. tests/deploy-core-worker replays every run Coolify's own PHP made
// (fixtures/deployments) through it: each process must be the one Coolify started, and the log and the
// statuses must come out the same.
//
// It is a list of steps (DEPLOYMENT_STEPS). The state between two steps is a plain object (EngineState):
// runStep() takes one and gives the next, so a Workflow can keep it and go on after a restart, and
// runDeployment() runs them all. A step that fails does what handle()'s `catch` and `finally` do: Coolify's
// failed() as the next step, then the cleanup.
//
// The build packs that build on the server (DP-61) — a Dockerfile in a public Git repository, a pasted
// Dockerfile, Nixpacks and a static site — follow Coolify's deploy_dockerfile_buildpack,
// deploy_simple_dockerfile, deploy_nixpacks_buildpack, deploy_static_buildpack and just_restart, with
// check_git_if_build_needed, clone_repository, import_repository, save_git_ssh_known_hosts, generate_image_names,
// check_image_locally_or_remotely, should_skip_build, save_buildtime_environment_variables,
// generate_build_env_variables, add_build_env_variables_to_dockerfile, modify_dockerfile_for_secrets,
// generate_nixpacks_confs, build_image, build_static_image and push_to_docker_registry. What they compute is in
// build.ts; here is their order, their commands and their log.
//
// DP-136: a Docker Compose application from a public repository follows deploy_docker_compose_buildpack() — its file
// read from the repository on the server and parsed (applications/compose-parser.ts), its images built and pulled,
// its services started with `docker compose up -d` — all in the configure step (compose-buildpack.ts computes it).
// DP-138: so does one from a private repository, through a GitHub App (the installation token in the URL git reads on
// the server) or a deploy key (written to a file on the server that the script removes when it exits).
//
// DP-143: the deployment of a pull request (a preview) of a Docker image, a Dockerfile, a Nixpacks and a static site
// application follows deploy_pull_request() and the preview branches of the job: the preview's container
// (`<uuid>-pr-<id>`), domains (generate_preview_fqdn(), the URL template), image tag, variables (the preview's, without
// the production values a public preview must not get), labels, volumes and folder on the server, the clone of the pull
// request's head, and the pull request updates it hands on (ApplicationPullRequestUpdateJob, as `effects`).
// DP-149: a Docker Compose application's preview (deploy_docker_compose_buildpack with pull_request_id): its domains
// from generate_preview_fqdn_compose(), the base branch's or the pull request's own Compose file, the pull request
// parse, its project "<uuid>-pr-<id>" and network "<uuid>-<id>".
// DP-154: write_missing_content_files() before `docker compose up` (start_by_compose_file() and
// start_docker_compose_services()): each content file of the application missing on its server is written
// (EnsureContentFilesOnServer, databases/content-files.ts), a Compose application's `content:` mounts at the
// administrator's host path and a Compose preview's at its `-pr-<id>` copy.
// DP-157: a pasted Dockerfile's preview, which deploy_pull_request() builds from the repository's Dockerfile.
// DP-155: a server reached as an SSH user that is not root: each instant_remote_process() list through
// parseCommandsByLineForSudo(), each execute_remote_command() through parseLineForSudo() (`sudo docker exec` for
// `docker exec`), root's Docker config after the user's, and the user's registry logins for a pull (helpers/sudo.ts).
//
// DP-156: a build server (selectBuildServer()): "Use a Build Server", or a deployment server set to deployments only,
// builds on the least busy build server of the org — $this->server switches between the two as Coolify's job switches
// it (EngineState.onBuildServer; the build server's executor is its own SshSession, EngineDeps.buildExecutor): the
// helper, the clone and the build on the build server, the push to the application's registry, then the .env and
// compose files written to the deployment server, which pulls the image and starts it with `docker compose up --pull
// always`. Docker image and Docker Compose applications never use one (supportsBuildServer()).
//
// DP-182: a Docker Swarm server (a manager or a worker; its destination a SwarmDocker on an overlay network) follows the
// job's Swarm branches: generate_compose_file()'s `deploy` block (compose.ts), rolling_update()'s `docker stack deploy`
// from the helper (no health check, no old container stopped: Swarm's start-first update does that), no containers from
// getCurrentApplicationContainerStatus(), and no network step before a Docker Compose application's `up`. DP-319: a
// build server for a Swarm server builds and pushes as for any server; the stack file and the .env go to the Swarm
// server, which deploys the stack itself (`docker stack deploy` with its SSH user's registry logins).
//
// DP-203: "Preserve Repository During Deployment" — write_deployment_configurations() copies the checkout into the
// application's folder on the server and writes its file storages there, write_missing_content_files() writes nothing,
// and a Docker Compose application's storages follow the checkout before its services start from that folder.
//
// DP-204: "Raw Compose Deployment" — the Compose file deployed as written (oldRawParser(), raw-compose.ts), started on the
// server from the application's folder.
//
// DP-205: the custom Docker Compose build and start commands (compose-commands.ts), validated when the job starts.
//
// DP-206: a Docker Compose application's build secrets (add_build_secrets_to_compose(), the helper's values unset before
// a Compose command that pulls or starts services).
//
// DP-207: an application's additional destinations. The deployment of the application's own server, once finished,
// queues one deployment for each additional server (deploy_to_additional_destinations(): the same commit and image tag,
// "Deployment to <server>. Logs: <url>", and "Additional destinations are not supported in swarm mode." on a Swarm
// server), and the deployment queued for an additional server (its row names that server and its network; sql.ts reads
// them with onDeploymentServer()) pulls the image the main server pushed instead of building it (selectBuildServer(),
// pull_image_for_additional_server(), should_skip_build()'s additional-server branches, no push), its containers on its
// own network, its proxy labels the main server's (compose.ts's caddy_ingress_network). Before anything runs, a deployment
// of an application with additional servers needs a Docker image name (ensureRegistryImageForMultipleServers()) and warns
// about persistent storage and mixed proxies. The last of them to end sends the one notification of them all
// (sendMultiServerDeploymentNotification()).
//
// DP-219: image scanning in the deployment (DeploymentImageScan, image-scan-gate.ts) — the deploy gate before the start,
// the start pins of a security update, the Compose image overrides and the scan after the start — at Coolify's call
// points, each marked "DP-219" here; without EngineDeps.imageScan none of them runs.
//
// What Coolify does here and Freeploy does not yet (each named where it would happen):
// Railpack, private Git sources of GitLab and Gitea,
// the configuration snapshot of a finished deployment (so a
// deployment whose image exists rebuilds, as Coolify does after a deployment without a snapshot),
// notifications and the container status check (both asked of `effects`), the retry
// of a command after an SSH connection error (but for the clone), and the PID of the SSH process (there is
// none: the executor owns the connection).
import type { ApplicationHealthcheckChanges, DeployDeploymentApplicationRow, DeployDeploymentBuildRow, DeployDeploymentRow, DeployFileStorageRow, DeployPersistentStorageRow, NewDeploymentLogEntry } from "@saas/db/deploy";
import { DEPLOYMENT_STATUS, GIT_SOURCE_MORPH_CLASS, PUBLIC_GITHUB_SOURCE, isBuildServerEnabled, leastBusyBuildServer, mustBuildOnBuildServer } from "@saas/db/deploy";
import { base64Decode as storedBase64Decode, defaultNginxConfiguration, STATIC_IMAGES } from "../applications/build.js";
import { dockerfileHealthcheckInstruction, dockerfileHealthcheckOptions } from "../applications/dockerfile.js";
import { convertGitUrl, deploymentType, type ResolvedSource } from "../applications/source.js";
import { CONTAINER_NAME_PATTERN } from "../applications/validation.js";
import { isValidEnvironmentVariableKey } from "../environment-variables/validation.js";
import { DEFAULT_ROLLING_UPDATE_DRAIN_SECONDS, MAX_ROLLING_UPDATE_DRAIN_SECONDS } from "../applications/settings-validation.js";
import { dockerPsByOwnerCommands, dockerRemoveCommandWithTimeout, dockerStopCommand, parseDockerEngineVersion } from "../helpers/docker.js";
import { remoteCommandWithTimeout, sanitize_utf8_text } from "../helpers/remote-process.js";
import { ComposeError, explodeList, generateApplicationContainerName, generateComposeFile, previewCustomLabels, productionImageName, resolveDockerImageTag, stopGracePeriodSeconds, type ComposeInput, type ComposeResult } from "./compose.js";
import { seccompProfileMountFlags } from "./docker-run-options.js";
import { DeploymentImageScan, initialImageScanState, withPullPolicyNever, type GateJob, type ImageScanGateDeps, type ImageScanState } from "./image-scan-gate.js";
import {
  addHostFlags,
  analyzeBuildTimeVariables,
  BUILD_SCRIPT_PATH,
  BUILD_TIME_ENV_LAUNCHER_PATH,
  BUILD_TIME_ENV_PATH,
  BuildError,
  buildSecretFlags,
  buildtimeEnvironmentFiles,
  commitFromLsRemote,
  coolifyVariables,
  dockerfileInstructions,
  dockerfileWithBuildArgs,
  dockerfileWithSecretMounts,
  generateBuildtimeEnvironmentVariables,
  generateCoolifyBuildVariables,
  generateEnvVariables,
  fetchesPullRequestRef,
  gitImportCommand,
  gitLsRemoteCommand,
  gitPullRequestEchoCommand,
  gitSshCommand,
  gitTokenUrlRewriteOptions,
  gitHttpsCredentialBasicToken,
  gitHttpsCredentialConfigOption,
  isReservedDockerClientEnvKey,
  phpJsonDecode,
  phpJsonEncodePretty,
  railpackBuildCommand,
  railpackBuildVariables,
  railpackGeneratedConfig,
  railpackPrepareCommand,
  RAILPACK_GENERATED_CONFIG_PATH,
  RAILPACK_PLAN_PATH,
  RAILPACK_REPOSITORY_CONFIG_PATH,
  type GitHttpsCredential,
  HELPER_DOCKER_CONFIG,
  LARAVEL_NIXPACKS_VARIABLES,
  NIXPACKS_PLAN_PATH,
  nixpacksPlan,
  nixpacksPlanCommand,
  nixpacksPlanVariables,
  rawValue,
  secretsHash,
  staticDockerfile,
  staticSiteDockerfile,
  usesRemoteSecretReferences,
  validateBuildEnvironmentVariableKeys,
  validatedBuildtimeKey,
  validatePathField,
  wrapBuildCommand,
  type BuildInput,
} from "./build.js";
import { oldRawParser, RawComposeError } from "./raw-compose.js";
import { injectDockerComposeBuildArgs, injectDockerComposeFlags, shellSafeCommandError, withProjectDirectory } from "./compose-commands.js";
import { GIT_PINNED_HOST_KEYS, gitKnownHostsFile, gitKnownHostsLines, gitSshSetupCommand } from "./git-ssh.js";
import { buildLogEntry, redactLogText, REDACTED } from "./logs.js";
import { deleteStorageOnServer, ensureContentFilesOnServer, saveStorageOnServer, type ContentFile } from "../databases/content-files.js";
import { isOutsideResourceDirectory, resolvedFsPath } from "../applications/storage-paths.js";
import { executeRemoteCommandForSudo, isNonRootUser, parseCommandsByLineForSudo } from "../helpers/sudo.js";
import { serverDockerConfigPrefix } from "../servers/proxy.js";
import { githubApi, GithubSourceError, type GithubAppCredentials, type InstallationTokens, type SourceHttp } from "../sources/github.js";
import { gitRepositorySlug } from "../sources/pr-updates.js";
import { isOauthConnected, type OauthCredentials } from "../sources/oauth-git.js";
import { generatedPreviewDomain } from "../sources/preview-domain.js";
import { normalizeDomainPortOverrides } from "../applications/domains.js";
import type { LabelPreview } from "../labels/labels.js";
import { parseUrl } from "../s3-storages/safe-url.js";
import { base64DecodeStrict, base64Encode, escapeshellarg, phpRtrim, phpTrim, rawurlencode, utf8FromBinary } from "./php.js";
import {
  ApplicationComposeError,
  generatePreviewFqdnCompose,
  loadApplicationComposeFile,
  parseApplicationCompose,
  previewComposeServiceNameVariables,
  previewSharedNetworkHostnameWarnings,
  type ApplicationComposeContext,
  type ApplicationComposePreview,
  type ApplicationComposeStore,
} from "../applications/compose-parser.js";
import { validateDockerComposeForInjection } from "../services/compose-validation.js";
import { PhpArray, deepClone, type PhpValue } from "../compose/php.js";
import { dumpYaml, parseDockerComposeYaml, parseYaml } from "../compose/yaml.js";
import { ComposeError as ComposeParserError } from "../services/compose-helpers.js";
import { EnvFormatError } from "../environment-variables/env-format.js";
import { newPublicId } from "../helpers/names.js";
import {
  composeArgInjectionSkippedMessage,
  composeBuildContextOutsideMessage,
  composeBuildFingerprint,
  composeBuildInterpolationLines,
  composeBuildtimeEnvironmentVariables,
  composeContainersWithRemovedVolumes,
  composeDirectoryOf,
  composeEnvArgs,
  composeProjectMountsCommand,
  composeRuntimeEnvironmentVariables,
  existingRepositoryFilesCommand,
  registryImageComposeServices,
  repositoryEnvFileCandidates,
  resolveComposeDockerfilePath,
  reusableComposeImages,
  withBuildFingerprint,
  withRepositoryEnvFiles,
  readComposeFile,
  gitFailureReason,
  ComposeReadError,
  COMPOSE_TOO_LARGE_MARKER,
  isGeneratedComposeVariable,
  pullRequestComposeFileReadCommand,
  isAdminControlledComposeMount,
  type ComposeVariablesInput,
  type ServerCheckoutInput,
} from "./compose-buildpack.js";
import { generateRuntimeEnvironmentVariables, isRuntimeScoped, logRedactionSecretsFor, RuntimeEnvError, validateDeploymentEnvironmentVariableKeys, type EnvLogEntry, type LogRedactionSecrets, type RuntimeVariable } from "./runtime-env.js";

// ── What the engine is given ────────────────────────────────────────────────────────────────────────────

/** One SSH process, as Coolify starts one for each command of a deployment. */
export interface RemoteProcess {
  /**
   * Without `input`: the command batch, which goes to the remote shell on its stdin. With `input`: one remote
   * command, and the input goes to that command's stdin.
   */
  script: string;
  input?: string;
}

export interface RemoteResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface DeploymentExecutor {
  /** Runs the process on the deployment's server. `onOutput` gets each piece of output as it arrives. */
  run(process: RemoteProcess, onOutput?: (stream: "out" | "err", chunk: string) => Promise<void> | void): Promise<RemoteResult>;
  /**
   * DP-155: the SSH user, when it is not root: instantRemote() (databases/content-files.ts) puts sudo in front of each
   * command of its list (parseCommandsByLineForSudo), as instant_remote_process() does for Server::isNonRoot().
   */
  nonRootUser?: string;
}

/** Everything a deployment reads, as plain row data. */
export interface DeploymentContext {
  orgId: string;
  deployment: DeployDeploymentRow;
  /** The application with its settings, its destination and that destination's server. */
  application: DeployDeploymentApplicationRow;
  /** The production variables in the order of the Environment Variables page (by key when the application sorts them). */
  variables: RuntimeVariable[];
  persistentStorages: DeployPersistentStorageRow[];
  fileStorages: DeployFileStorageRow[];
  /**
   * DP-154: $application->fileStorages()->get() with their content decrypted (oldest first), which
   * write_missing_content_files() writes to the server before the containers start. Read again for every step.
   */
  contentFiles?: ContentFile[];
  /** generateLabelsApplication($application, $preview), with the decrypted Basic Authentication password; null: the application's own. */
  generateLabels: (preview?: LabelPreview | null) => string[];
  /** The Git and build columns of the application and its settings, which only a build reads. */
  build: DeployDeploymentBuildRow;
  /**
   * $application->pendingDeploymentConfigurationDiff(), which should_skip_build() asks when the image of the
   * commit exists. Freeploy stores no configuration snapshot yet, so it is Coolify's answer after a deployment
   * without one: `legacyFallback`, which rebuilds.
   */
  configurationDiff: { legacyFallback: boolean; requiresBuild: boolean };
  /**
   * DP-72: the application's private GitHub App — its source and its credentials (the App's private key
   * decrypted) — when that is its source. The installation token is asked of GitHub at deploy time.
   */
  githubApp?: {
    source: ResolvedSource;
    credentials: GithubAppCredentials;
    /** DP-201: GithubApp::canSyncDeployments() — its "Deployments" repository permission is write. */
    canSyncDeployments?: boolean;
  } | null;
  /** DP-72: the decrypted private key of the application's deploy key (private_key_id). */
  deployKey?: string | null;
  /** DP-72: the application's repository_project_id, which update_repository_project_id() compares. */
  repositoryProjectId?: number | null;
  /**
   * DP-175: the username and the decrypted password or token of a custom Git host's repository (git_https_username,
   * git_https_password), when a password is stored. Read again for every step; never kept in the engine's state.
   */
  gitHttpsCredential?: GitHttpsCredential | null;
  /**
   * DP-176: the application's GitLab or Gitea App, when that is its source: the source, its credentials (the OAuth
   * tokens decrypted) and its own SSH key (decrypted). The clone token is refreshed by EngineDeps.oauthCloneToken.
   */
  oauthApp?: OauthGitApp | null;
  /**
   * DP-143: the preview of a preview deployment (pull_request_id ≠ 0), as findPreviewByApplicationAndPullId() finds it;
   * null when it is gone. With the application's preview settings.
   */
  preview?: DeploymentPreview | null;
  /** DP-143: the application's preview variables (is_preview), decrypted, in the order of the page. */
  previewVariables?: RuntimeVariable[];
  /**
   * DP-207: the application's additional destinations ($application->additional_networks, oldest first): each network,
   * its server and that server's proxy. Without it, none.
   */
  additionalDestinations?: AdditionalDestination[];
  /** DP-207: $this->is_this_additional_server — the deployment's server is one of the application's additional servers. */
  isThisAdditionalServer?: boolean;
  /**
   * DP-230: the query of Application::otherApplicationBuildingSameImage() — another application of the org that builds and
   * pushes the application's Docker image name (not a Docker image or Compose application), first by id. Without it, none.
   */
  otherApplicationBuildingSameImage?: { name: string } | null;
  /**
   * DP-207: the application's own server and network, when the deployment runs on another server (the row's columns
   * are then that server's, onDeploymentServer()): where the proxy labels and the Compose parse come from.
   */
  primary?: { network: string | null; application: DeployDeploymentApplicationRow } | null;
}

/** DP-207: one of an application's additional destinations: the network, its server, and that server's proxy. */
export interface AdditionalDestination {
  /** standalone_dockers.id */
  destinationId: string | number;
  serverId: string | number;
  serverName: string;
  /** servers.proxy (its `type` is what proxyMismatchReason() compares). */
  serverProxy: unknown;
}

/** The columns of the application's row that are its server's: what onDeploymentServer() takes from another server. */
const DEPLOYMENT_SERVER_COLUMNS = [
  "server_id", "server_uuid", "server_name", "server_ip", "server_user", "server_port", "server_proxy", "server_is_swarm_manager", "server_is_swarm_worker",
  "server_is_reachable", "server_is_usable", "server_force_disabled", "server_docker_version", "server_timezone", "server_generate_exact_labels",
  "server_wildcard_domain", "server_traefik_certificate_resolver", "server_is_traffic_analytics_enabled", "is_logdrain_newrelic_enabled",
  "is_logdrain_axiom_enabled", "is_logdrain_custom_enabled", "is_logdrain_cloudwatch_enabled", "logdrain_cloudwatch_region", "logdrain_cloudwatch_group",
  "logdrain_cloudwatch_stream_prefix", "destination_network",
] as const;

/** DP-207: what onDeploymentServer() reads of the deployment's server (DeployDeploymentServerRow's columns). */
export type DeploymentServerColumns = Partial<Record<(typeof DEPLOYMENT_SERVER_COLUMNS)[number] | "server_role", unknown>>;

/**
 * DP-207: the job's $this->server and $this->destination when they are not the application's own: the deployment's row
 * names an additional server (queue_application_deployment(server:, destination:)). The application's columns of its
 * server become that server's ($this->mainServer is the deployment's server), and its network that destination's; the
 * build row's server role too. The application's own row is kept (`primary`) for its proxy labels and its Compose parse.
 */
export function onDeploymentServer(
  application: DeployDeploymentApplicationRow,
  build: DeployDeploymentBuildRow,
  server: DeploymentServerColumns,
): { application: DeployDeploymentApplicationRow; build: DeployDeploymentBuildRow; primary: NonNullable<DeploymentContext["primary"]> } {
  const moved = { ...application } as Record<string, unknown>;
  for (const column of DEPLOYMENT_SERVER_COLUMNS) moved[column] = server[column] ?? null;
  return {
    application: moved as DeployDeploymentApplicationRow,
    build: { ...build, server_role: typeof server.server_role === "string" ? server.server_role : build.server_role },
    primary: { network: application.destination_network ?? null, application },
  };
}

/** DP-207: Application::proxyMismatchReason($server) — Traefik's labels do not work on a Caddy server, nor the reverse. */
export function proxyMismatchReason(primaryProxy: unknown, serverName: string, serverProxy: unknown): string | null {
  const type = (proxy: unknown): unknown => {
    let value = proxy;
    if (typeof proxy === "string") {
      try {
        value = JSON.parse(proxy) as unknown;
      } catch {
        value = null;
      }
    }
    return value !== null && typeof value === "object" ? (value as { type?: unknown }).type : null;
  };
  const routing = ["TRAEFIK", "CADDY"];
  const primary = type(primaryProxy);
  const other = type(serverProxy);
  if (typeof primary !== "string" || typeof other !== "string" || !routing.includes(primary) || !routing.includes(other) || primary === other) return null;
  return `The primary server uses ${primary} and ${serverName} uses ${other}. All servers of an application must use the same proxy, because they share the same proxy labels.`;
}

/** DP-143: what a preview deployment reads of its preview, and the application's preview settings. */
export interface DeploymentPreview {
  id: string | number;
  pull_request_id: number;
  fqdn: string | null;
  domain_port_overrides: Record<string, number> | null;
  docker_registry_image_tag: string | null;
  /** A preview from before public pull request deployments kept the production values. */
  keeps_production_values: boolean;
  /** applications.preview_url_template */
  url_template: string | null;
  /** application_settings.is_pr_deployments_public_enabled */
  public_enabled: boolean;
  /** DP-144: the pull request comment the preview's updates edit. */
  pull_request_issue_comment_id?: string | null;
  /** DP-149: a Docker Compose application's preview: the domains of its services (JSON). */
  docker_compose_domains?: string | null;
  /** DP-149: the branch of the pull request is in the application's repository (its Compose file can deploy). */
  is_same_repository?: boolean;
}

/** ConfigurationDiff::legacy() */
export const LEGACY_CONFIGURATION_DIFF = { legacyFallback: true, requiresBuild: true } as const;

/** What save_git_ssh_known_hosts() decides under the application's lock. */
export interface KnownHostsMerge {
  knownHosts: string;
  changed: boolean;
  added: string[];
  conflicting: string[];
}

/** DP-156: a build server a deployment can build on (DeployBuildServerRow): no credentials, only what is named and counted. */
export interface BuildServerCandidate {
  id: number;
  uuid: string;
  name: string;
  user: string;
  concurrent_builds: number;
  active_builds: number;
  docker_version: string | null;
}

/** DP-156: the build server a deployment builds on, as the state between two steps keeps it. */
export interface EngineBuildServer {
  id: number;
  uuid: string;
  name: string;
  user: string;
  /** Its Docker version: the one the job asked it for, or the stored one. */
  dockerVersion: string | null;
}

/** What a deployment writes. Every method is its own transaction, as each of Coolify's queries is. */
export interface DeploymentStore {
  /** $deployment->refresh()->status; null when the deployment is gone. */
  status(deploymentId: string | number): Promise<string | null>;
  /** addLogEntry(): the entry, and the hint after it unless the log already has one. */
  appendLog(deploymentId: string | number, entry: NewDeploymentLogEntry, hint: NewDeploymentLogEntry | null): Promise<void>;
  /** In progress, unless it was cancelled meanwhile; answers the status afterwards. */
  markInProgress(deploymentId: string | number, worker: string | null): Promise<string | null>;
  markDeployStarted(deploymentId: string | number): Promise<void>;
  setStatus(deploymentId: string | number, status: "finished" | "failed"): Promise<void>;
  setFinishedAt(deploymentId: string | number): Promise<void>;
  updateApplication(applicationId: string | number, changes: { status?: string; restart_count?: number; last_restart_at?: null; last_restart_type?: null; restart_limit_reached?: boolean; container_present?: boolean; custom_labels?: string }): Promise<void>;
  rememberDockerVersion(serverId: string | number, version: string | null): Promise<void>;
  /**
   * DP-156: Application::buildServerCandidates($server) — the org's usable build servers a deployment of the application
   * on that server can build on, with their running builds. Without it, there are none.
   */
  buildServerCandidates?(applicationId: string | number, serverId: string | number | null): Promise<BuildServerCandidate[]>;
  /** DP-156: the build server the job picked, on the deployment (the cancel looks for the helper container there). */
  setBuildServer?(deploymentId: string | number, serverId: number): Promise<void>;
  /** DP-156: the team's is_build_server_fallback_enabled (Coolify's default: true). */
  buildServerFallback?(): Promise<boolean>;
  /** queue_next_deployment(): start what can run now; the uuids of the deployments it started. */
  startNextQueued(applicationId: string | number, serverId: string | number | null): Promise<string[]>;
  /** The commit the branch's head resolved to, on the deployment. */
  setCommit(deploymentId: string | number, commit: string): Promise<void>;
  /** The commit's message, on every deployment of the application of that commit that was not skipped. */
  setCommitMessage(applicationId: string | number, commit: string, message: string): Promise<void>;
  /**
   * DP-153: resolve_bitbucket_pull_request_commit()'s query — the commit of the latest other deployment of the pull
   * request that is not HEAD or empty, or null.
   */
  pullRequestCommit?(applicationId: string | number, pullRequestId: number, exceptDeploymentId: string | number): Promise<string | null>;
  /** reuse_commit_message(): the message an earlier deployment of the commit stored, when this one has none. */
  reuseCommitMessage(deploymentId: string | number, applicationId: string | number, commit: string): Promise<void>;
  /** What a Dockerfile's HEALTHCHECK, or the Nixpacks Rust rule, changes on the application. */
  updateHealthcheck(applicationId: string | number, changes: ApplicationHealthcheckChanges): Promise<void>;
  /** save_git_ssh_known_hosts(), its transaction: the stored keys under the row's lock, and what they become. */
  mergeGitSshKnownHosts(applicationId: string | number, merge: (stored: string | null) => KnownHostsMerge): Promise<KnownHostsMerge | null>;
  /** Which of these container names are deployments: their build helpers are named after them. */
  deploymentUuidsAmong(names: string[]): Promise<string[]>;
  /** A variable Nixpacks needs for a Laravel application, created with the model's defaults (a preview's: a preview variable). */
  createVariable(applicationId: string | number, key: string, value: string, isPreview?: boolean): Promise<void>;
  /** update_repository_project_id() (DP-72): the id GitHub gives the repository of a GitHub App application. */
  setRepositoryProjectId?(applicationId: string | number, repositoryProjectId: number): Promise<void>;
  /**
   * DP-136: a Docker Compose application's rows as its parser reads them, in one transaction: `fn` changes them in
   * memory and what it changed is written, also when it throws, as Coolify's parser saves row by row. Null when the
   * application is gone.
   */
  composeRows?<T>(applicationId: string | number, fn: (store: ApplicationComposeStore) => T): Promise<{ value: T } | null>;
  /** DP-136: the production variables as the deployment's context has them, read again after the parse changed them. */
  deploymentVariables?(application: DeployDeploymentApplicationRow, isPreview?: boolean): Promise<RuntimeVariable[]>;
  /**
   * DP-207: queue_application_deployment(no_questions_asked: true, server:, destination:, parent_deployment_uuid:) of a
   * deployment to an additional server; `started`: its job must be dispatched. Without it, nothing is queued.
   */
  queueAdditionalDeployment?(input: AdditionalDeploymentInput): Promise<{ status: "queued"; started: boolean } | { status: "queue_full" | "skipped"; message: string }>;
  /** DP-207: Cache::put("multi-server-deployment-queued:{$uuid}", true, now()->addDay()) */
  putMultiServerDeploymentQueued?(parentDeploymentUuid: string): Promise<void>;
  /**
   * DP-207: sendMultiServerDeploymentNotification()'s rows — once every deployment the main deployment queued has
   * ended (and only for the first one to ask then: Cache::add()), the notification of them all: DeploymentFailed with
   * the first one that did not finish, else DeploymentSuccess with the main deployment; and the main deployment's
   * commit. Null: no notification.
   */
  multiServerNotification?(parentDeploymentUuid: string): Promise<MultiServerNotification | null>;
  /**
   * DP-143: the preview's save of generate_preview_fqdn(), and resetRestartLimit() after a preview deployment finished.
   */
  updatePreview?(previewId: string | number, changes: { fqdn?: string | null; domain_port_overrides?: Record<string, number> | null; docker_compose_domains?: string | null; restart_count?: number; restart_limit_reached?: boolean; last_restart_at?: null; last_restart_type?: null; status?: string; pull_request_issue_comment_id?: string }): Promise<void>;
}

/** DP-207: what deploy_to_additional_destinations() queues for one additional server. */
export interface AdditionalDeploymentInput {
  applicationId: string | number;
  applicationName: string;
  serverId: string | number;
  serverName: string;
  destinationId: string | number;
  deploymentUuid: string;
  deploymentUrl: string;
  commit: string;
  isWebhook: boolean;
  isApi: boolean;
  isMcp: boolean;
  rollback: boolean;
  dockerRegistryImageTag: string | null;
  parentDeploymentUuid: string;
}

/** DP-207: the one notification of a deployment to several servers. */
export interface MultiServerNotification {
  notification: "DeploymentSuccess" | "DeploymentFailed";
  /** The first deployment that did not finish, or the main one. */
  deploymentUuid: string;
  /** The main deployment's commit and its message (only the main deployment clones). */
  parent: { commit: string | null; commit_message: string | null } | null;
}

/** What Coolify hands to other jobs, notifications and broadcasts: Freeploy's side of each comes later. */
export type DeploymentEffect =
  /** A deployment that was started from the queue: its job must run. */
  | { type: "dispatch"; deploymentUuid: string }
  /** DP-207: the notification of a deployment to several servers names `deploymentUuid` and the main deployment's commit (`deployment`). */
  | { type: "notify"; notification: "DeploymentSuccess" | "DeploymentFailed"; deploymentUuid: string; deployment?: { commit: string | null; commit_message: string | null } | null }
  /** GetContainersStatus, CleanupHelperContainersJob (after `delayMinutes`), RemoveContainerJob (a container, after `delayMinutes`). */
  /** DP-154: FileStorageChanged — a broadcast (queued as a job) after a content file replaced an empty directory. */
  | { type: "job"; job: "GetContainersStatus" | "CleanupHelperContainersJob" | "RemoveContainerJob" | "ServerFilesFromServerJob" | "FileStorageChanged" | "ServerStorageSaveJob" | "SyncMaintenancePage"; serverId: string | number | null; container?: string; delayMinutes?: number }
  /** DP-143: ApplicationPullRequestUpdateJob — the pull request comment of a GitHub source's preview, at this status. */
  | { type: "job"; job: "ApplicationPullRequestUpdateJob"; serverId: string | number | null; status: "in_progress" | "finished" | "error"; deploymentUuid: string; pullRequestId: number }
  | { type: "event"; event: "ServiceStatusChanged" | "ApplicationConfigurationChanged" };

export interface EngineConfig {
  /** coolifyHelperImage(): the image of the helper container that runs docker compose. */
  helperImage: string;
  /** getHelperVersion() */
  helperVersion: string;
  /** gethostname(): the worker that runs the deployment. */
  worker: string | null;
  /**
   * The key of the build secrets hash (Coolify's APP_KEY): the same key gives the same hash for the same
   * values, so the Docker build cache survives a deployment that changed no secret.
   */
  secretsHashKey?: string;
}

/** The helper image Coolify 4.7.6 deploys with (config/constants.php, versions.json). */
export const DEFAULT_ENGINE_CONFIG: EngineConfig = { helperImage: "docker.io/coollabsio/coolify-helper", helperVersion: "1.0.19", worker: null };

export interface EngineDeps {
  executor: DeploymentExecutor;
  store: DeploymentStore;
  /** Carbon::now() */
  now: () => Date;
  /** Sleep::for($seconds)->seconds() */
  sleep: (seconds: number) => Promise<void>;
  effect: (effect: DeploymentEffect) => Promise<void> | void;
  config?: EngineConfig;
  /** DP-72: GitHub, for a GitHub App application: its installation tokens and the repository's id. */
  github?: { http: SourceHttp; tokens: InstallationTokens };
  /**
   * DP-176: generateGitlabCloneToken() / generateGiteaCloneToken() — a connected GitLab or Gitea App's access token,
   * refreshed (and the new tokens stored) when it expires within a minute. Throws the refresh's message.
   */
  oauthCloneToken?: (app: OauthGitApp) => Promise<string>;
  /** new_public_id(): the folder in /tmp where a Docker Compose file is read from the repository (DP-136). */
  newUuid?: () => string;
  /** The generated values of a Compose file's magic variables (generateEnvValue()); a test replays Coolify's. */
  composeMagicValue?: ApplicationComposeContext["magicValue"];
  /**
   * DP-156: the executor of a build server (its own SshSession), for a deployment that builds there. Without it, every
   * command on a build server fails as a closed connection does.
   */
  buildExecutor?: (server: EngineBuildServer) => Promise<DeploymentExecutor>;
  /** DP-156: least_busy_build_server()'s shuffle among equally busy build servers. */
  random?: () => number;
  /** DP-207: base_url() — the console, which "Deployment to <server>. Logs: <url>" links to. */
  consoleUrl?: string;
  /** DP-207: the executor of the application's own server, for a deployment on an additional server (its Compose file read). */
  primaryExecutor?: () => Promise<DeploymentExecutor>;
  /** DP-207: new_public_id() of a deployment queued for an additional server. */
  newDeploymentUuid?: () => string;
  /**
   * DP-219: what the image scan steps read and write (image-scan-gate.ts: the gate, the start pins, the scan after the
   * start). Without it, a deployment neither gates nor scans, as Coolify's job does with scanning off.
   */
  imageScan?: ImageScanGateDeps;
}

// ── Errors, as PHP classes ──────────────────────────────────────────────────────────────────────────────

/** A PHP exception: its class shows in messages and in the log. */
export interface Failure {
  /** get_class($e) */
  phpClass: string;
  message: string;
  code: number;
  /** DeploymentException::alreadyLogged(): the log already explains it. */
  alreadyLogged?: boolean;
  previous?: Failure;
}

const DEPLOYMENT_EXCEPTION = "App\\Exceptions\\DeploymentException";
const RUNTIME_EXCEPTION = "RuntimeException";
/** The code of "cancelled by user" (and of a failed registry push): the new container is not removed. */
const CANCELLED = 69420;

class PhpException extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message);
  }
}

const deploymentException = (message: string, code = 0, previous?: Failure, alreadyLogged = false): PhpException =>
  new PhpException({ phpClass: DEPLOYMENT_EXCEPTION, message, code, ...(alreadyLogged ? { alreadyLogged } : {}), ...(previous ? { previous } : {}) });
const runtimeException = (message: string, code = 0): PhpException => new PhpException({ phpClass: RUNTIME_EXCEPTION, message, code });

/** Anything thrown, as a PHP exception: an error of this code itself is an \Exception. */
function failureOf(error: unknown): Failure {
  if (error instanceof PhpException) return error.failure;
  return { phpClass: "Exception", message: error instanceof Error ? error.message : String(error), code: 0 };
}

// ── The state between two steps ─────────────────────────────────────────────────────────────────────────

export const DEPLOYMENT_STEPS = ["start", "detect", "restart", "prepare", "source", "configure", "build", "env", "deploy", "health", "drain", "remove_old", "post", "failed", "finish"] as const;
export type DeploymentStep = (typeof DEPLOYMENT_STEPS)[number];

export interface EngineState {
  /** The step to run next; "done" when the deployment is over. */
  next: DeploymentStep | "done";
  /** generateApplicationContainerName(), made once when the job is created. */
  containerName: string;
  /** static::$batch_counter: the execute_remote_command() calls so far. */
  batch: number;
  /** $this->saved_outputs */
  saved: Record<string, string>;
  /** `echo $HOME` on the server. */
  home: string;
  /** The Docker config with the registry logins that the helper mounts, or null. */
  dockerConfigPath: string | null;
  /** The Docker version the server answered with (Server::rememberDockerVersion), or the stored one. */
  dockerVersion: string | null;
  /** isset($this->generated_docker_compose): the compose file was generated. */
  composeGenerated: boolean;
  /** $this->full_healthcheck_url */
  fullHealthcheckUrl: string | null;
  /** The rolling update's branch: false when the old container is stopped first. */
  rolling: boolean;
  /** Cache "deployment-new-version-healthy:<uuid>" */
  newVersionHealthy: boolean;
  /** The containers that ran before the rolling update started its new container; null outside one. */
  containerNamesBeforeRollingUpdate: string[] | null;
  /** health_check(): where its loop is. */
  health: { started: boolean; counter: number; done: boolean };
  /** The hint about hidden environment values was added to the log. */
  hintAdded: boolean;
  /** Seconds the caller waits before the next step; `ticks`: one second at a time, as Coolify's loops sleep. */
  wait: { seconds: number; ticks: boolean } | null;
  /** The exception handle()'s catch got: failed() runs with it. */
  failure: Failure | null;
  /** Whether the `finally` of handle() runs after the failure (not for a failure before its try). */
  cleanupAfterFailure: boolean;
  /** What handle() throws in the end; null when it returns. */
  thrown: Failure | null;
  /** $this->commit: the deployment's, then the one the branch's head resolved to. */
  commit: string;
  /** $this->force_rebuild */
  forceRebuild: boolean;
  /** $this->restart_only: a restart of a build pack that keeps its image; false once it has to build. */
  restartOnly: boolean;
  /** just_restart() ended with a rolling update: the deployment is complete without post_deployment(). */
  restartSkipsPost: boolean;
  /** $this->addHosts: the --add-host flags of a build. */
  addHosts: string;
  /** $this->dockerBuildkitSupported and $this->dockerSecretsSupported */
  buildkit: boolean;
  secretsSupported: boolean;
  /** DP-177: $this->dockerBuildxAvailable — what a Railpack build needs on the server. */
  buildx?: boolean;
  /** $this->coolify_variables; null until check_git_if_build_needed() ran. */
  coolifyVariables: string | null;
  /** $this->skip_build: the image of the commit exists and nothing of its build changed. */
  skipBuild: boolean;
  /** $this->useBuildtimeEnvironmentLauncher */
  useLauncher: boolean;
  /** DP-206, $this->helperBuildSecretEnvironmentKeys: the names (never the values) of the build secrets the helper holds. */
  helperSecretKeys?: string[];
  /** $this->nixpacks_plan (the plan the build is given) and $this->nixpacks_type */
  nixpacksPlan: string | null;
  nixpacksType: string | null;
  /** Where a step of several parts is: it goes on there after a wait. */
  phase: number;
  /** import_repository(): the attempt that runs, and whether the interrupted clone must be cleaned up first. */
  cloneAttempt: number;
  cloneCleanup: boolean;
  /** What the job changed on its application, which it reads again: the health check, the saved host keys. */
  applicationChanges: ApplicationHealthcheckChanges & { git_ssh_known_hosts?: string };
  /** The variables the job created, which it reads again before the rows are. */
  createdVariables: Array<{ key: string; value: string }>;
  /**
   * DP-136: what a Docker Compose deployment needs again in a later step to write its Compose file once more
   * (write_deployment_configurations()): the env files of the repository it kept, and the build fingerprint. The file
   * itself is not kept, as it holds values of variables, but made again from the stored docker_compose.
   */
  compose?: { envFiles: string[]; fingerprint: string; /** DP-149: the pull request's own Compose file (repository content, no values). */ pullRequestCompose?: string | null; /** DP-204: the file deployed as written. */ raw?: boolean; /** DP-206: the build secrets' names and their hash (no value). */ secrets?: { keys: string[]; hash: string } } | null;
  /** DP-143: the preview's domains, as generate_preview_fqdn() left them in the job's constructor. */
  preview?: { fqdn: string | null; domainPortOverrides: Record<string, number> | null; dockerComposeDomains?: string | null } | null;
  /** DP-143: rolling_update() of a preview turned consistent container names on for the rest of the job. */
  previewConsistent?: boolean;
  /** DP-156: $this->build_server once selectBuildServer() picked one ($this->use_build_server); null: none. */
  buildServer?: EngineBuildServer | null;
  /** DP-156: $this->server is the build server (true) or the deployment's server. */
  onBuildServer?: boolean;
  /** DP-219: what the image scan steps keep (image-scan-gate.ts): image references, digests, scan ids, the gate's result. */
  imageScan?: ImageScanState;
}

/** The build packs that keep their image over a restart: the others need the cloned repository to start. */
const RESTART_REBUILDS: readonly string[] = ["dockerimage", "dockerfile", "dockercompose"];

export function initialState(ctx: DeploymentContext, now: Date): EngineState {
  return {
    next: "start",
    containerName: previewContainerName(ctx) ?? generateApplicationContainerName(ctx.application, ctx.application, now),
    batch: 0,
    saved: {},
    home: "",
    dockerConfigPath: null,
    dockerVersion: ctx.application.server_docker_version ?? null,
    composeGenerated: false,
    fullHealthcheckUrl: null,
    rolling: false,
    newVersionHealthy: false,
    containerNamesBeforeRollingUpdate: null,
    health: { started: false, counter: 1, done: false },
    hintAdded: false,
    wait: null,
    failure: null,
    cleanupAfterFailure: false,
    thrown: null,
    commit: ctx.deployment.commit ?? "HEAD",
    // A restart reuses the existing image. When a restart must build, the build turns the cache off again.
    forceRebuild: ctx.deployment.force_rebuild || (Boolean(ctx.build.disable_build_cache) && !ctx.deployment.restart_only),
    restartOnly: ctx.deployment.restart_only && !RESTART_REBUILDS.includes(ctx.application.build_pack),
    restartSkipsPost: false,
    addHosts: "",
    buildkit: false,
    secretsSupported: false,
    coolifyVariables: null,
    skipBuild: false,
    useLauncher: false,
    nixpacksPlan: null,
    nixpacksType: null,
    phase: 0,
    cloneAttempt: 0,
    cloneCleanup: false,
    applicationChanges: {},
    createdVariables: [],
    compose: null,
  };
}

// ── Pieces ──────────────────────────────────────────────────────────────────────────────────────────────

/** generateApplicationContainerName() of a preview: "<uuid or custom internal name>-pr-<id>"; null for no preview. */
function previewContainerName(ctx: Pick<DeploymentContext, "deployment" | "application">): string | null {
  const pr = Number(ctx.deployment.pull_request_id) || 0;
  if (pr === 0) return null;
  const a = ctx.application;
  const name = a.is_consistent_container_name_enabled && a.custom_internal_name !== null && a.custom_internal_name !== "" && a.custom_internal_name !== "0" ? a.custom_internal_name : a.uuid;
  return `${name}-pr-${pr}`;
}

/** previewImageTag(): "pr-<id>-<commit or deployment uuid>", the build image's with "-build". */
export function previewImageTag(pullRequestId: number, commit: string, deploymentUuid: string, build = false): string {
  const prefix = `pr-${pullRequestId}-`;
  const suffix = build ? "-build" : "";
  const max = Math.max(1, 128 - prefix.length - suffix.length);
  const source = commit === "HEAD" || phpTrim(commit) === "" ? deploymentUuid : commit;
  const tag = source.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, max);
  return `${prefix}${tag === "" ? "HEAD" : tag}${suffix}`;
}

/** executeInDocker() */
export function executeInDocker(containerId: string, command: string): string {
  return `docker exec ${containerId} bash -c '${command.split("'").join("'\\''")}'`;
}

/** Server::PLACEHOLDER_IPS */
const PLACEHOLDER_IPS = ["1.2.3.4", "0.0.0.0", "::"];

/** Server::isFunctional(): reachable, usable, not disabled, and with a real address. */
export function serverIsFunctional(application: Pick<DeployDeploymentApplicationRow, "server_ip" | "server_is_reachable" | "server_is_usable" | "server_force_disabled">): boolean {
  const ip = application.server_ip;
  const placeholder = ip === null || phpTrim(ip) === "" || PLACEHOLDER_IPS.includes(ip);
  return Boolean(application.server_is_reachable) && Boolean(application.server_is_usable) && application.server_force_disabled === false && !placeholder;
}

/** The Application model's status mutator: "running" is stored as "running:unhealthy" until a status check says more. */
export function storedApplicationStatus(value: string): string {
  if (value.includes("(")) return `${phpTrim(value.slice(0, value.indexOf("(")))}:${phpTrim(value.slice(value.indexOf("(") + 1).split(")")[0] ?? "")}`;
  if (value.includes(":")) return `${phpTrim(value.slice(0, value.indexOf(":")))}:${phpTrim(value.slice(value.indexOf(":") + 1))}`;
  return `${value}:unhealthy`;
}

/** validateGitRef(): HEAD, or a ref of letters, digits, dots, hyphens, underscores and slashes. */
export function validateGitRef(input: string, context = "git ref"): string {
  const ref = phpTrim(input);
  if (ref === "" || ref === "HEAD") return ref;
  if (ref.startsWith("-")) throw new Error(`Invalid ${context}: must not start with a hyphen.`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._\-/]*$/.test(ref)) throw new Error(`Invalid ${context}: contains disallowed characters. Only alphanumeric characters, dots, hyphens, underscores, and slashes are allowed.`);
  return ref;
}

/** strip_tags(): what stands between "<" and ">" goes, when a tag could start there. */
function stripTags(text: string): string {
  return text.replace(/<(?:[^\s<>"']|"[^"]*"|'[^']*')(?:[^<>"']|"[^"]*"|'[^']*')*(?:>|$)/g, "");
}

/** sanitize_string(): no tags, HTML's special characters as entities, no control characters, trimmed. */
function sanitizeString(input: string): string {
  const entities: Record<string, string> = { "&": "&amp;", '"': "&quot;", "'": "&apos;", "<": "&lt;", ">": "&gt;" };
  return phpTrim(stripTags(input).replace(/[&"'<>]/g, (c) => entities[c]!).replace(/[\x00-\x1F\x7F]/g, ""));
}

/** generate_readme_file() */
export function generateReadmeFile(name: string, updatedAt: string): string {
  return `Resource name: ${sanitizeString(name)}\nLatest Deployment Date: ${sanitizeString(updatedAt)}`;
}

/** Carbon's __toString(): 'Y-m-d H:i:s', UTC. */
const dateTimeString = (date: Date): string => date.toISOString().slice(0, 19).replace("T", " ");

/** A container as `docker ps --format '{{json .}}'` prints it. */
type Container = Record<string, unknown>;

/** format_docker_command_output_to_json(): one JSON document a line; nothing when a line is not JSON. */
function parseContainers(output: string | null): Container[] {
  const containers: Container[] = [];
  for (const line of (output ?? "").split("\n")) {
    // reject(fn ($line) => empty($line))
    if (line === "" || line === "0") continue;
    try {
      const decoded: unknown = JSON.parse(line);
      containers.push(decoded !== null && typeof decoded === "object" ? (decoded as Container) : {});
    } catch {
      return [];
    }
  }
  return containers;
}

const nameOf = (container: Container): string | null => (typeof container.Names === "string" && container.Names !== "" && container.Names !== "0" ? container.Names : null);

/** The redaction of a command that embeds secrets: its base64 payloads never reach a log line or a message. */
function redactSensitiveCommandPayloads(text: string, command: string): string {
  if (text === "") return text;
  const candidates: string[] = command.match(/[A-Za-z0-9+/]{16,}={0,2}/g) ?? [];
  const payloads = candidates
    .filter((candidate, index) => candidates.indexOf(candidate) === index)
    .filter((candidate) => {
      const binary = base64DecodeStrict(candidate);
      const decoded = binary === null ? null : utf8FromBinary(binary);
      // Text: valid UTF-8 without control characters other than tab and line breaks.
      return decoded !== null && !/[^\P{C}\t\n\r]/u.test(decoded);
    })
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const payload of payloads) out = out.split(payload).join(REDACTED);
  return out;
}

const SENSITIVE_COMMAND_PLACEHOLDER = "[command hidden because it contains sensitive data]";
const CONTAINER_REMOVE_TIMEOUT_MARKER = "__COOLIFY_CONTAINER_REMOVE_TIMEOUT__";
const HOST_CA_BUNDLE_PATHS = ["/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/ca-bundle.pem", "/etc/pki/tls/cacert.pem", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", "/etc/ssl/cert.pem"];
const HELPER_HOST_CA_BUNDLE_PATH = "/etc/ssl/certs/coolify-host-ca-certificates.crt";
const HELPER_CA_BUNDLE_PATH = "/etc/ssl/certs/ca-certificates.crt";
/** base_configuration_dir().'/applications' */
const APPLICATION_CONFIGURATION_DIR = "/data/coolify/applications";

/** The build packs the engine deploys. */
const BUILD_PACKS: readonly string[] = ["dockerimage", "dockerfile", "nixpacks", "static", "railpack"];

/** What a failure about a variable's name carries as its cause. */
const INVALID_KEY: Failure = { phpClass: "InvalidArgumentException", message: "Invalid build-time environment variable key.", code: 0 };
/** import_repository(): config('constants.ssh.max_retries'), and the delays of calculateRetryDelay(). */
const CLONE_MAX_ATTEMPTS = 3;
const cloneRetryDelay = (attempt: number): number => Math.trunc(Math.min(2 * 2 ** attempt, 30));
const GIT_HOST_KEY_CHANGED_HINT =
  "The Git host sent an SSH host key that is not the saved or published key. This can be an attack. Ask the administrator of the Git host if the key changed. Then open Source > SSH host keys, click Fetch current host key, and accept the key only if its fingerprint is the same as the fingerprint from the administrator. For GitHub and Bitbucket Cloud, Fetch current host key also reads the keys that they publish. For GitLab.com, compare the fingerprint with the keys on docs.gitlab.com.";
/** filled(): not null and not blank. */
const filled = (value: string | null | undefined): value is string => value !== null && value !== undefined && phpTrim(value) !== "";
/** PHP's truthiness of a string. */
const truthy = (value: string | null | undefined): value is string => value !== null && value !== undefined && value !== "" && value !== "0";

/** $application->source of the public GitHub source (id 0), which every org has; null for any other. */
function publicGitSource(build: Pick<DeployDeploymentBuildRow, "source_id" | "source_type">): ResolvedSource | null {
  if (build.source_type !== GIT_SOURCE_MORPH_CLASS.github || build.source_id === null || String(build.source_id) !== String(PUBLIC_GITHUB_SOURCE.id)) return null;
  return { kind: "github", id: "0", name: PUBLIC_GITHUB_SOURCE.name, htmlUrl: PUBLIC_GITHUB_SOURCE.htmlUrl, isPublic: true, account: null, customUser: "git", customPort: 22 };
}

/** DP-176: an application's GitLab or Gitea App (DeploymentContext.oauthApp). */
export interface OauthGitApp {
  kind: "gitlab" | "gitea";
  source: ResolvedSource;
  /** The decrypted credentials the token refresh reads. */
  credentials: OauthCredentials;
  /** gitlabAppPrivateKey() / giteaAppPrivateKey(): the App's own SSH key, decrypted, or null. */
  privateKey: string | null;
}

/** isConnected(): an access token and a refresh token. */
export const oauthAppConnected = (app: OauthGitApp): boolean => isOauthConnected({ access_token: app.credentials.access_token, refresh_token: app.credentials.refresh_token });

/** The morph classes of the GitLab and Gitea Apps. */
const OAUTH_SOURCE_TYPES: Record<string, { kind: "gitlab" | "gitea"; name: string }> = {
  [GIT_SOURCE_MORPH_CLASS.gitlab]: { kind: "gitlab", name: "GitLab App" },
  [GIT_SOURCE_MORPH_CLASS.gitea]: { kind: "gitea", name: "Gitea App" },
};

/**
 * DP-176, ensureGitSourceExists(): a GitLab or Gitea App that is gone (deploymentType() then reads 'other') is refused
 * before any git command, as Coolify refuses it.
 */
function ensureOauthSourceExists(build: Pick<DeployDeploymentBuildRow, "source_id" | "source_type" | "private_key_id">, app: OauthGitApp | null | undefined): void {
  const known = build.source_type === null ? undefined : OAUTH_SOURCE_TYPES[build.source_type];
  if (known === undefined || build.source_id === null || app || deploymentType(build.private_key_id, null) !== "other") return;
  throw runtimeException(`The Git source of this application (${known.name} with ID ${build.source_id}) does not exist. Select a Git source on the Source page of the application, then deploy again.`);
}

/**
 * DP-176, generateGitImportCommands() of a connected GitLab or Gitea App: `oauth2:<token>@` in the URL (the host with
 * its port, the instance's sub-path), and the token's `-c url.….insteadOf` options. The token is rawurlencoded.
 */
export function oauthCloneUrl(app: OauthGitApp, token: string, repository: string): { fullRepoUrl: string; gitConfigOptions: string } {
  const encoded = rawurlencode(token);
  const url = parseUrl(app.source.htmlUrl) ?? {};
  const scheme = url.scheme ?? "";
  const host = `${url.host ?? ""}${url.port !== undefined ? `:${url.port}` : ""}`;
  const prefix = phpRtrim(url.path ?? "", "/");
  const gitConfigOptions = gitTokenUrlRewriteOptions(`${scheme}://oauth2:${encoded}@${host}${prefix}/`, `${scheme}://${host}${prefix}/`, url.host ?? "", app.source.customUser);
  return { fullRepoUrl: `${scheme}://oauth2:${encoded}@${host}${prefix}/${repository}.git`, gitConfigOptions };
}

/**
 * Why the engine cannot deploy an application's build yet, or null: Railpack, a build server, "Preserve repository",
 * and what a Docker Compose application does not have yet (composeUnavailableReason). A Docker image, a Dockerfile,
 * Nixpacks (Coolify's default build pack, DP-61; deployed through the Workflow, DP-139), a static site and Docker
 * Compose are deployed, from a public repository, with a deploy key, through a GitHub App, with HTTPS credentials
 * (DP-175) or through a GitLab or Gitea App (DP-176). Asked before a deployment is queued, and again before one runs anything on the
 * server.
 */
export function buildUnavailableReason(
  application: Pick<DeployDeploymentApplicationRow, "build_pack" | "has_dockerfile">,
  build: Pick<DeployDeploymentBuildRow, "is_build_server_enabled" | "is_preserve_repository_enabled" | "private_key_id" | "source_id" | "source_type" | "server_role"> & ComposeBuildColumns,
  restartOnly: boolean,
  /** DP-157: a preview, which clones the repository whatever the build pack (deploy_pull_request()). */
  pullRequest = false,
): string | null {
  if (application.build_pack === "dockercompose") return composeUnavailableReason(build);
  if (!BUILD_PACKS.includes(application.build_pack)) return `Deploying the ${application.build_pack} build pack is not available yet.`;
  if (application.build_pack === "dockerimage") return null;
  // DP-156: a build server ("Use a Build Server", or a server for deployments only) builds it: selectBuildServer().
  // DP-203: "Preserve Repository During Deployment" is deployed (write_deployment_configurations()).
  // A pasted Dockerfile needs no repository, unless a restart reads its commit or a preview clones it (DP-157).
  if (application.has_dockerfile && !pullRequest && !(restartOnly && !RESTART_REBUILDS.includes(application.build_pack))) return null;
  // DP-72: a deploy key and a GitHub App are deployed; DP-176: a GitLab or Gitea App too.
  return null;
}

/** The columns only a Docker Compose application's deployment reads (DP-136). */
type ComposeBuildColumns = Partial<Pick<DeployDeploymentBuildRow, "git_repository" | "docker_compose_custom_build_command" | "docker_compose_custom_start_command" | "is_raw_compose_deployment_enabled">>;

/**
 * DP-136: why a Docker Compose application cannot be deployed yet, or null. Its file is read from the repository on
 * the server, which Freeploy does for a public repository only (the public GitHub source, or an http(s) URL).
 */
function composeUnavailableReason(
  build: Pick<DeployDeploymentBuildRow, "is_build_server_enabled" | "is_preserve_repository_enabled" | "private_key_id" | "source_id" | "source_type" | "server_role"> & ComposeBuildColumns,
): string | null {
  // DP-156: Compose does not use build servers (supportsBuildServer()): the setting and a deployments-only server do not count.
  // DP-203: "Preserve Repository" is deployed (its services start from the application's folder on the server).
  // DP-204: "Raw Compose Deployment" is deployed (the file as written, oldRawParser()).
  // DP-205: custom Docker Compose build and start commands are deployed (validateShellSafeCommand() when the job starts).
  // DP-138: a deploy key (which wins over the source) and a GitHub App are read on the server as the other build packs
  // clone, and so are HTTPS credentials (DP-175) and a GitLab or Gitea App (DP-176).
  if (build.private_key_id !== null) return null;
  const hasSource = filled(build.source_type) && build.source_id !== null;
  // A repository without a source or a key is read over HTTPS; one over SSH would need the server's own key.
  if (!hasSource && !/^https?:\/\//i.test(build.git_repository ?? "")) {
    return "Deploying a Docker Compose application from a Git repository over SSH without a deploy key is not available yet: add a deploy key, or use the repository's HTTPS URL.";
  }
  return null;
}

/** What the Compose parser of an application reads of its server, and the names its labels are made of (DP-136). */
export function composeParserContextOf(app: DeployDeploymentApplicationRow, now: Date): ApplicationComposeContext {
  const proxy = app.server_proxy !== null && typeof app.server_proxy === "object" ? (app.server_proxy as Record<string, unknown>) : null;
  return {
    server: {
      ip: app.server_ip ?? "",
      wildcardDomain: app.server_wildcard_domain ?? null,
      proxyType: typeof proxy?.type === "string" ? proxy.type : null,
      generateExactLabels: app.server_generate_exact_labels === true,
      traefikCertificateResolver: app.server_traefik_certificate_resolver ?? null,
      isTrafficAnalyticsEnabled: app.server_is_traffic_analytics_enabled === true,
      caddySupportsLogAppend: false,
      logDrainConfiguration: null,
    },
    destinationNetwork: app.destination_network ?? "",
    projectName: app.project_name,
    environmentName: app.environment_name,
    now,
  };
}

/** The URL a Compose application's repository is read from on the server: under the public source's address, or its own. */
export function composeRepositoryUrl(build: Pick<DeployDeploymentBuildRow, "git_repository" | "source_id" | "source_type" | "private_key_id">): string {
  const source = publicGitSource(build);
  const { repository } = convertGitUrl(build.git_repository, deploymentType(build.private_key_id, source), source);
  return source !== null ? `${source.htmlUrl}/${repository}` : repository;
}

/**
 * DP-138: how git on the server reaches a Compose application's repository (generateGitLsRemoteCommands and
 * generateGitImportCommands with exec_in_docker: false): a GitHub App's URL with its installation token (rawurlencoded,
 * without `.git`) and its `-c url.….insteadOf` options; a deploy key with the repository's SSH port and the saved host
 * keys; else composeRepositoryUrl(). The token and the key exist only in what this answers, for the step that runs it.
 * A token GitHub refuses, or a deploy key whose row is gone, is getGitRemoteStatus()'s "Failed to read Git source.".
 */
export async function composeServerGit(
  build: Pick<DeployDeploymentBuildRow, "git_repository" | "source_id" | "source_type" | "private_key_id">,
  knownHosts: string | null,
  privateSource: Pick<DeploymentContext, "githubApp" | "deployKey" | "gitHttpsCredential" | "oauthApp">,
  token: (credentials: GithubAppCredentials) => Promise<string>,
  /** DP-176: a connected GitLab or Gitea App's clone token (EngineDeps.oauthCloneToken). */
  oauthToken?: (app: OauthGitApp) => Promise<string>,
): Promise<Pick<ServerCheckoutInput, "repositoryUrl" | "gitConfigOptions" | "httpsCredentialOption" | "deployKey">> {
  const unreadable = (message: string): ComposeReadError => new ComposeReadError(`Failed to read Git source. Please verify repository access and try again.${gitFailureReason(message)}`.replace(/<br>/g, "\n"));
  const github = publicGitSource(build) === null ? (privateSource.githubApp ?? null) : null;
  const oauth = publicGitSource(build) === null && github === null ? (privateSource.oauthApp ?? null) : null;
  const source = publicGitSource(build) ?? github?.source ?? oauth?.source ?? null;
  const type = deploymentType(build.private_key_id, source);
  if (type === "other") {
    try {
      ensureOauthSourceExists(build, oauth);
    } catch (e) {
      throw unreadable(e instanceof Error ? e.message : String(e));
    }
  }
  if (type === "source" && oauth) {
    const { repository } = convertGitUrl(build.git_repository, type, source);
    // DP-176, a connected App: generateGitLsRemoteCommands() and generateGitImportCommands() with the token's URL (with
    // `.git`), the token's options on the clone and the later git commands (serverCheckout()'s `git`).
    if (oauthAppConnected(oauth)) {
      let clone: { fullRepoUrl: string; gitConfigOptions: string };
      try {
        if (!oauthToken) throw new Error(`Failed to get the ${oauth.kind === "gitea" ? "Gitea" : "GitLab"} token: the Git host is not reachable from this deployment.`);
        clone = oauthCloneUrl(oauth, await oauthToken(oauth), repository);
      } catch (e) {
        throw unreadable(e instanceof Error ? e.message : String(e));
      }
      return { repositoryUrl: clone.fullRepoUrl, gitConfigOptions: clone.gitConfigOptions };
    }
    // An App that is not connected, with its own key: as a deploy key, on the App's SSH port.
    if (oauth.privateKey !== null) return { repositoryUrl: repository, deployKey: { privateKey: oauth.privateKey, port: oauth.source.customPort, knownHosts } };
    return { repositoryUrl: repository };
  }
  if (type === "deploy_key") {
    const { repository, port } = convertGitUrl(build.git_repository, type, source);
    if (privateSource.deployKey === null || privateSource.deployKey === undefined) throw unreadable("Private key not found. Please add a private key to the application and try again.");
    return { repositoryUrl: repository, deployKey: { privateKey: privateSource.deployKey, port, knownHosts } };
  }
  if (type === "source" && github) {
    const { repository } = convertGitUrl(build.git_repository, type, source);
    let encoded: string;
    try {
      encoded = rawurlencode(await token(github.credentials));
    } catch (e) {
      throw unreadable(e instanceof Error ? e.message : String(e));
    }
    const url = parseUrl(github.source.htmlUrl) ?? {};
    const scheme = url.scheme ?? "";
    const host = url.host ?? "";
    return { repositoryUrl: `${scheme}://x-access-token:${encoded}@${host}/${repository}`, gitConfigOptions: gitTokenUrlRewriteOptions(`${scheme}://x-access-token:${encoded}@${host}/`, `${scheme}://${host}/`, host, github.source.customUser) };
  }
  // DP-175: an HTTPS credential's Basic auth header, for the ls-remote and the clone.
  const credentialOption = gitHttpsCredentialConfigOption(build.git_repository, type, privateSource.gitHttpsCredential);
  if (credentialOption !== null) return { repositoryUrl: composeRepositoryUrl(build), httpsCredentialOption: credentialOption };
  return { repositoryUrl: composeRepositoryUrl(build) };
}

/** html_entity_decode($text, ENT_QUOTES | ENT_HTML5) of what Laravel's e() escapes. */
function decodeHtml(text: string): string {
  return text.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** One command of execute_remote_command(). */
interface Command {
  command: string;
  hidden?: boolean;
  /** The type of its log entries, whatever stream the output came on. */
  type?: string;
  ignoreErrors?: boolean;
  /** false: the saved output is the last piece, trimmed; otherwise the pieces are joined. */
  append?: boolean;
  save?: string;
  /** Content for the command's stdin. */
  input?: string;
  /** The command embeds secrets: it is never logged, and its payloads are redacted from its output. */
  skipCommandLog?: boolean;
  /** command_hidden: the command is logged once as a hidden "[CMD]: …" line, and its output without the command. */
  commandHidden?: boolean;
  /** A cleanup command that must also run after a cancel. */
  skipCancellationCheck?: boolean;
}

/**
 * DP-219, DeploymentImageScan::pinCompose(): Yaml::parse() of the job's Compose file, the image of the application's
 * service set, and Yaml::dump($compose, 10); null when the file has no such service.
 */
function withServiceImage(yaml: string, container: string, image: string): string | null {
  let compose: PhpValue;
  try {
    compose = parseYaml(yaml);
  } catch {
    return null;
  }
  const services = compose instanceof PhpArray ? compose.get("services") : undefined;
  const service = services instanceof PhpArray ? services.get(container) : undefined;
  if (!(services instanceof PhpArray) || service === undefined || service === null) return null;
  const changed = service instanceof PhpArray ? service : new PhpArray();
  changed.set("image", image);
  services.set(container, changed);
  return dumpYaml(compose, 10, 4);
}

// ── The job ─────────────────────────────────────────────────────────────────────────────────────────────

class Job {
  private readonly config: EngineConfig;
  private secrets: LogRedactionSecrets;
  private composed: ComposeResult | null = null;
  /** $this->build_args and $this->build_secrets: made and used inside the build step. */
  private buildArgs: string[] = [];
  private buildSecrets = "";

  constructor(
    private readonly deps: EngineDeps,
    private readonly ctx: DeploymentContext,
    readonly state: EngineState,
  ) {
    this.config = deps.config ?? DEFAULT_ENGINE_CONFIG;
    // A preview's log hides the values of the production and of the preview variables.
    this.secrets = logRedactionSecretsFor(this.pr !== 0 ? [...ctx.variables, ...(ctx.previewVariables ?? [])] : ctx.variables, ctx.application.redact_all_env_values_in_logs !== false);
    // DP-175, logRedactionSecretsFor(): the HTTPS credential's password and its Basic auth value come first.
    const credential = ctx.gitHttpsCredential;
    if (credential && credential.password.trim() !== "") this.secrets.locked.unshift(credential.password, gitHttpsCredentialBasicToken(credential));
  }

  /** DP-175: gitHttpsCredentialConfigOption() — the `-c` option that sends the HTTPS credential, or null. */
  private get httpsCredentialOption(): string | null {
    return gitHttpsCredentialConfigOption(this.build.git_repository, this.gitDeploymentType, this.ctx.gitHttpsCredential);
  }

  /** $this->pull_request_id: 0 for a deployment that is no preview (DP-143). */
  private get pr(): number {
    return Number(this.ctx.deployment.pull_request_id) || 0;
  }

  /** previewUsesProductionValues(): a public preview gets no production value, unless it kept them from before. */
  private get previewUsesProductionValues(): boolean {
    return !this.ctx.preview?.public_enabled || Boolean(this.ctx.preview?.keeps_production_values);
  }

  /** previewVariableIdsWithProductionValues(): the preview variables that still have the production variable's value. */
  private get previewIdsWithProductionValues(): Set<number | undefined> {
    if (this.pr === 0 || this.previewUsesProductionValues) return new Set();
    const production = new Map(this.ctx.variables.map((v) => [v.key, v.value]));
    return new Set((this.ctx.previewVariables ?? []).filter((v) => production.has(v.key) && production.get(v.key) === v.value).map((v) => v.id));
  }

  /** The variables the job reads: the production ones, or a preview's (deployedPreviewVariables()). */
  private get ownVariables(): RuntimeVariable[] {
    if (this.pr === 0) return this.ctx.variables;
    const skipped = this.previewIdsWithProductionValues;
    return (this.ctx.previewVariables ?? []).filter((v) => !skipped.has(v.id));
  }

  /** Every variable of the deployment's kind: a preview's too when they have production values (the key checks read them all). */
  private get allVariables(): RuntimeVariable[] {
    return this.pr === 0 ? this.variables : (this.ctx.previewVariables ?? []);
  }

  /** The application as the variables of the deployment see it: a preview's domains and its "pull/<id>/head" branch. */
  private get envApplication(): DeployDeploymentApplicationRow {
    return this.pr === 0 ? this.app : { ...this.app, fqdn: this.state.preview?.fqdn ?? null, git_branch: `pull/${this.pr}/head` };
  }

  /**
   * The application's variables as the job reads them: the rows, and the ones it created since (Laravel's two
   * Nixpacks variables), which stand where a new variable stands on the page — at the end, or by name.
   */
  private get variables(): RuntimeVariable[] {
    const own = this.ownVariables;
    const created = this.state.createdVariables.filter((made) => !own.some((v) => v.key === made.key));
    if (created.length === 0) return own;
    const lastId = Math.max(0, ...own.map((v) => v.id ?? 0));
    const all = [
      ...own,
      ...created.map((made, index): RuntimeVariable => ({ id: lastId + index + 1, key: made.key, value: made.value, realValue: made.value, is_literal: false, is_multiline: false, is_runtime: true, is_buildtime: true, is_shown_once: false, referencesLockedSharedVariable: false })),
    ];
    return this.ctx.application.is_env_sorting_enabled ? all.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) : all;
  }

  /** The application as the job holds it: the row, with what the job changed on it since. */
  private get app(): DeployDeploymentApplicationRow {
    return { ...this.ctx.application, ...this.state.applicationChanges };
  }
  private get build(): DeployDeploymentBuildRow {
    return this.ctx.build;
  }
  private get pack(): string {
    return this.ctx.application.build_pack;
  }
  /** "$this->application->dockerfile": a pasted Dockerfile, whatever the build pack says. */
  private get simple(): boolean {
    return this.pack !== "dockerimage" && Boolean(this.ctx.application.has_dockerfile);
  }
  /**
   * DP-157: deploy_simple_dockerfile() — the pasted Dockerfile is the source. A preview of the same application goes
   * through deploy_pull_request(), which clones the pull request and builds the repository's Dockerfile as the
   * Dockerfile build pack does; only the image names and build_image()'s pure-Dockerfile build still read `simple`.
   */
  private get pastedDockerfile(): boolean {
    return this.simple && this.pr === 0;
  }
  /** $this->basedir: where the repository is cloned to in the helper container. */
  private get basedir(): string {
    return `/artifacts/${this.uuid}`;
  }
  /** $this->dockerfile_location: the Dockerfile build pack's own, "/Dockerfile" for every other build. */
  private get dockerfileLocation(): string {
    const location = this.build.dockerfile_location;
    return !this.pastedDockerfile && this.pack === "dockerfile" && truthy(location) ? location : "/Dockerfile";
  }
  /** $application->source: the public GitHub source, the application's GitHub App (DP-72), or none (a repository by its URL). */
  private get gitSource(): ResolvedSource | null {
    return publicGitSource(this.build) ?? this.ctx.githubApp?.source ?? this.oauthApp?.source ?? null;
  }
  /** DP-176: the application's GitLab or Gitea App, when that is its source. */
  private get oauthApp(): OauthGitApp | null {
    return publicGitSource(this.build) === null && !this.ctx.githubApp ? (this.ctx.oauthApp ?? null) : null;
  }
  /** DP-176: the GitLab or Gitea App the repository is cloned through (not with a deploy key), or null. */
  private get sourceOauthApp(): OauthGitApp | null {
    return this.gitDeploymentType === "source" ? this.oauthApp : null;
  }
  /** DP-176: the clone token of a connected App, asked once per step (the refresh rotates the refresh token). */
  private oauthToken: string | null = null;

  /** generateGitImportCommands() of a connected GitLab or Gitea App: its token URL and options (oauthCloneUrl()). */
  private async oauthImport(app: OauthGitApp, repository: string): Promise<{ fullRepoUrl: string; gitConfigOptions: string }> {
    return oauthCloneUrl(app, await this.oauthCloneToken(app), repository);
  }

  /** generateGitlabCloneToken() / generateGiteaCloneToken(); its refusal is Coolify's RuntimeException. */
  private async oauthCloneToken(app: OauthGitApp): Promise<string> {
    if (this.oauthToken === null) {
      if (!this.deps.oauthCloneToken) throw runtimeException(`Failed to get the ${app.kind === "gitea" ? "Gitea" : "GitLab"} token: the Git host is not reachable from this deployment.`);
      try {
        this.oauthToken = await this.deps.oauthCloneToken(app);
      } catch (e) {
        throw runtimeException(e instanceof Error ? e.message : String(e));
      }
    }
    return this.oauthToken;
  }
  /** deploymentType(): a deploy key, a source, or neither. */
  private get gitDeploymentType(): "deploy_key" | "source" | "other" {
    return deploymentType(this.build.private_key_id, this.gitSource);
  }
  /** The private GitHub App the repository is cloned through, or null (a public source, a deploy key, none). */
  private get privateGithubApp(): { source: ResolvedSource; credentials: GithubAppCredentials } | null {
    return this.gitDeploymentType === "source" && this.ctx.githubApp && publicGitSource(this.build) === null ? this.ctx.githubApp : null;
  }
  private get deployKeyLocation(): string {
    return `/root/.ssh/id_rsa_coolify_${this.uuid}`;
  }

  /** An installation token of the application's GitHub App (generateGithubInstallationToken). */
  private async githubToken(credentials: GithubAppCredentials): Promise<string> {
    if (!this.deps.github) throw runtimeException("Failed to get installation token: GitHub is not reachable from this deployment.");
    try {
      return await this.deps.github.tokens.token(credentials);
    } catch (e) {
      throw runtimeException(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * generateGitImportCommands() for the URL git clones: a GitHub App's has the installation token (rawurlencoded) in
   * it, with the `-c url.….insteadOf` options that send the token to submodules on the same host as well.
   */
  private async githubAppImport(app: { source: ResolvedSource; credentials: GithubAppCredentials }, repository: string): Promise<{ fullRepoUrl: string; gitConfigOptions: string }> {
    const token = rawurlencode(await this.githubToken(app.credentials));
    const url = parseUrl(app.source.htmlUrl) ?? {};
    const scheme = url.scheme ?? "";
    const host = url.host ?? "";
    const gitConfigOptions = gitTokenUrlRewriteOptions(`${scheme}://x-access-token:${token}@${host}/`, `${scheme}://${host}/`, host, app.source.customUser);
    return { fullRepoUrl: `${scheme}://x-access-token:${token}@${host}/${repository}.git`, gitConfigOptions };
  }

  /** gitSshKeySetupCommands() in the helper: the deploy key (or a GitLab or Gitea App's key) written (never logged) and made private. */
  private deployKeyCommands(hidden: boolean, privateKey: string | null | undefined = this.ctx.deployKey): Command[] {
    const key = base64Encode(privateKey ?? "");
    return [
      { command: executeInDocker(this.uuid, "mkdir -p /root/.ssh"), ...(hidden ? { hidden: true } : {}) },
      { command: executeInDocker(this.uuid, `echo '${key}' | base64 -d | tee ${this.deployKeyLocation} > /dev/null`), hidden: true, skipCommandLog: true },
      { command: executeInDocker(this.uuid, `chmod 600 ${this.deployKeyLocation}`), ...(hidden ? { hidden: true } : {}) },
    ];
  }

  /** The deploy key, or Coolify's RuntimeException when its row is gone. */
  private requireDeployKey(): void {
    if (this.ctx.deployKey === null || this.ctx.deployKey === undefined) throw runtimeException("Private key not found. Please add a private key to the application and try again.");
  }

  /**
   * update_repository_project_id(): a GitHub App's repository is asked of GitHub for its id, which the App's
   * webhooks find the application by; a new id is stored.
   */
  private async updateRepositoryProjectId(app: { source: ResolvedSource; credentials: GithubAppCredentials }): Promise<void> {
    if (!this.deps.github) throw runtimeException("Failed to get installation token: GitHub is not reachable from this deployment.");
    const slug = gitRepositorySlug(this.repository.name);
    let data: unknown;
    try {
      data = (await githubApi(this.deps.github.http, this.deps.github.tokens, app.credentials, `repos/${slug}`)).data;
    } catch (e) {
      // The token's refusal is generateGithubToken()'s RuntimeException, the API's githubApi()'s Exception.
      if (e instanceof GithubSourceError && e.message.startsWith("GitHub API call failed:")) throw new PhpException({ phpClass: "Exception", message: e.message, code: 0 });
      throw runtimeException(e instanceof Error ? e.message : String(e));
    }
    const id = data !== null && typeof data === "object" ? (data as { id?: unknown }).id : undefined;
    if (typeof id === "number" && id !== this.ctx.repositoryProjectId) await this.deps.store.setRepositoryProjectId?.(this.app.id, id);
  }
  /** customRepository(), and the URL git clones: under the public source's address, or the repository's own. */
  private get repository(): { name: string; port: string | number; url: string } {
    const source = this.gitSource;
    const type = deploymentType(this.build.private_key_id, source);
    const { repository, port } = convertGitUrl(this.build.git_repository, type, source);
    // The public source clones from its own address; a deploy key and a repository without a source from the
    // repository itself. A GitHub App's URL carries its token: githubAppImport().
    return { name: repository, port, url: type === "source" && source?.isPublic ? `${source.htmlUrl}/${repository}` : repository };
  }
  private get buildInput(): BuildInput {
    return { application: this.envApplication, includeSourceCommit: Boolean(this.build.include_source_commit_in_build), commit: this.state.commit, variables: this.variables };
  }
  private get hashKey(): string {
    return this.config.secretsHashKey ?? "";
  }
  private get id(): string | number {
    return this.ctx.deployment.id;
  }
  private get uuid(): string {
    return this.ctx.deployment.deployment_uuid;
  }
  /** $this->workdir: the application's base directory in the clone. */
  private get workdir(): string {
    return `${this.basedir}${phpRtrim(this.build.base_directory ?? "", "/")}`;
  }
  /** deploymentWorkdir(): a preview's folder has the `-pr-<id>` suffix. */
  private get configurationDir(): string {
    return `${APPLICATION_CONFIGURATION_DIR}/${this.app.uuid}${this.pr !== 0 ? `-pr-${this.pr}` : ""}`;
  }
  /** DP-203, $this->preserveRepository: the checkout is kept in the application's folder on the server. */
  private get preserveRepository(): boolean {
    return Boolean(this.build.is_preserve_repository_enabled);
  }
  /** Application::workdir(): the application's own folder on the server, a preview's too. */
  private get applicationWorkdir(): string {
    return `${APPLICATION_CONFIGURATION_DIR}/${this.app.uuid}`;
  }
  /** composeProjectName(): a preview is a Docker Compose project of its own. */
  private get composeProject(): string {
    return `${this.app.uuid}${this.pr !== 0 ? `-pr-${this.pr}` : ""}`;
  }
  /** isGithubAppSource(): the application's source is a GitHub App (the public one too). */
  private get githubAppSource(): boolean {
    return this.build.source_type === GIT_SOURCE_MORPH_CLASS.github && this.build.source_id !== null;
  }
  /** ApplicationPullRequestUpdateJob::dispatch() of a GitHub source's preview. */
  private async pullRequestUpdate(status: "in_progress" | "finished" | "error"): Promise<void> {
    if (this.pr === 0 || !this.githubAppSource) return;
    await this.deps.effect({ type: "job", job: "ApplicationPullRequestUpdateJob", serverId: this.app.server_id, status, deploymentUuid: this.uuid, pullRequestId: this.pr });
  }
  private get network(): string {
    return this.app.destination_network ?? "";
  }
  /** DP-207: $this->application->destination->network — the application's own network, whatever server it deploys to. */
  private get primaryNetwork(): string {
    return this.ctx.primary ? (this.ctx.primary.network ?? "") : this.network;
  }
  /** DP-207: $this->is_this_additional_server */
  private get isThisAdditionalServer(): boolean {
    return this.ctx.isThisAdditionalServer === true;
  }
  /** DP-207: $this->application->additional_networks */
  private get additionalDestinations(): AdditionalDestination[] {
    return this.ctx.additionalDestinations ?? [];
  }
  /** DP-207: Server::canBuildApplications() of the deployment's server: its effective role is not "deployment". */
  private get serverCanBuild(): boolean {
    return (this.build.server_role ?? "both") !== "deployment";
  }
  /** DP-182: $this->server->isSwarm() of the deployment's server — a Swarm manager or worker. */
  private get swarm(): boolean {
    return this.app.server_is_swarm_manager === true || this.app.server_is_swarm_worker === true;
  }
  /** $this->dockerImagePreviewTag: the deployment's tag, or a Docker image preview's own. */
  private get previewTag(): string | null {
    const own = this.ctx.deployment.docker_registry_image_tag;
    if (own !== null && own !== "") return own;
    return this.pack === "dockerimage" ? (this.ctx.preview?.docker_registry_image_tag ?? null) : own;
  }
  private get imageTag(): string {
    // resolveDockerImageTag(): a preview's tag comes first.
    const tag = this.previewTag;
    if (this.pr !== 0 && tag !== null && tag !== "") return tag;
    return resolveDockerImageTag(this.app, this.ctx.deployment);
  }
  /** generate_image_names(): $this->production_image_name */
  private get image(): string {
    if (this.pack === "dockerimage") return productionImageName(this.app.docker_registry_image_name, this.imageTag);
    const name = truthy(this.app.docker_registry_image_name) ? this.app.docker_registry_image_name : this.app.uuid;
    // A preview's image is named when deploy_pull_request() starts: after the deployment's commit, before the head is read.
    if (this.pr !== 0 && !this.simple) return `${name}:${previewImageTag(this.pr, this.ctx.deployment.commit ?? "HEAD", this.uuid)}`;
    return this.simple ? `${name}:latest` : `${name}:${this.state.commit.slice(0, 128)}`;
  }
  /** generate_image_names(): $this->build_image_name — what a static site is built in. */
  private get buildImageName(): string {
    const name = truthy(this.app.docker_registry_image_name) ? this.app.docker_registry_image_name : this.app.uuid;
    if (this.pr !== 0 && !this.simple) return `${name}:${previewImageTag(this.pr, this.ctx.deployment.commit ?? "HEAD", this.uuid, true)}`;
    return this.simple ? `${name}:build` : `${name}:${this.state.commit.slice(0, 128)}-build`;
  }
  /** DP-156: $this->use_build_server — a build server was picked (and just_restart() has not turned it off for now). */
  private get useBuildServer(): boolean {
    return this.state.buildServer != null && !this.restartWithoutBuildServer;
  }
  /** DP-156: just_restart() prepares its helper on the deployment server, with use_build_server off until should_skip_build(). */
  private restartWithoutBuildServer = false;
  /** DP-156: $this->server is the build server. */
  private get onBuildServer(): boolean {
    return this.state.buildServer != null && this.state.onBuildServer === true;
  }
  /** DP-156: $this->server: its id, name and SSH user — the build server's, or the deployment server's. */
  private get server(): { id: string | number | null; name: string; user: string | null } {
    const build = this.state.buildServer;
    return this.onBuildServer && build ? { id: build.id, name: build.name, user: build.user } : { id: this.app.server_id, name: this.app.server_name ?? "", user: this.app.server_user };
  }
  /** DP-156: the Docker version `docker stop` is written for: the one of $this->server. */
  private get serverDockerVersion(): string | null {
    return this.onBuildServer ? (this.state.buildServer?.dockerVersion ?? null) : this.state.dockerVersion;
  }
  /** DP-156: the build server's executor, made once a step. */
  private buildServerExecutor: Promise<DeploymentExecutor> | null = null;
  /** DP-156: the executor of $this->server. */
  private get executor(): DeploymentExecutor {
    const build = this.state.buildServer;
    if (!this.onBuildServer || !build) return this.deps.executor;
    const resolve = (): Promise<DeploymentExecutor> =>
      (this.buildServerExecutor ??= this.deps.buildExecutor ? this.deps.buildExecutor(build) : Promise.resolve({ run: async () => ({ exitCode: 255, stdout: "", stderr: "The build server cannot be reached.\n" }) }));
    return { run: async (process, onOutput) => (await resolve()).run(process, onOutput) };
  }
  /** DP-155: the SSH user when it is not root (Server::isNonRoot()): every command runs with sudo. DP-156: $this->server's. */
  private get sudoUser(): string | null {
    const user = this.server.user;
    return isNonRootUser(user) ? user : null;
  }
  /** DP-155: the executor for instant_remote_process() outside the engine (content files), with the SSH user's sudo. */
  private get instantExecutor(): DeploymentExecutor {
    const user = this.sudoUser;
    const executor = this.executor;
    return user === null ? executor : { run: (process, onOutput) => executor.run(process, onOutput), nonRootUser: user };
  }
  private get consistentName(): boolean {
    return Boolean(this.app.is_consistent_container_name_enabled) || Boolean(this.state.previewConsistent);
  }

  // The log.

  private async log(message: string, type = "stdout", hidden = false, command: string | null = null, batch = 1): Promise<void> {
    const built = buildLogEntry({ message, type, hidden, command, batch }, this.secrets, this.deps.now(), this.state.hintAdded);
    if (built.hint) this.state.hintAdded = true;
    await this.deps.store.appendLog(this.id, built.entry, built.hint);
  }

  private async logAll(entries: EnvLogEntry[]): Promise<void> {
    for (const entry of entries) await this.log(entry.message, entry.type);
  }

  /** redact_sensitive_info() */
  private redact(text: string): string {
    return redactLogText(text, this.secrets);
  }

  // Remote commands.

  private async cancelled(): Promise<boolean> {
    return (await this.deps.store.status(this.id)) === DEPLOYMENT_STATUS.cancelledByUser;
  }

  /** checkForCancellation() */
  private async checkForCancellation(): Promise<void> {
    if (await this.cancelled()) {
      await this.log("Deployment cancelled by user, stopping execution.");
      throw deploymentException("Deployment cancelled by user", CANCELLED);
    }
  }

  /**
   * instant_remote_process(): the batch's trimmed output, null for "null". A failure throws the error text
   * (or its exit code), unless `throwError` is false: then null.
   */
  private async instant(commands: string[], throwError = true): Promise<string | null> {
    // DP-155: Server::isNonRoot(): parseCommandsByLineForSudo().
    const script = (this.sudoUser !== null ? parseCommandsByLineForSudo(commands, this.sudoUser) : commands).join("\n");
    const result = await this.executor.run({ script });
    if (result.exitCode !== 0) {
      if (!throwError) return null;
      // excludeCertainErrors()
      throw runtimeException(phpTrim(result.stderr) || `SSH command failed with exit code: ${result.exitCode}`, result.exitCode);
    }
    const output = phpTrim(result.stdout);
    return output === "null" ? null : sanitize_utf8_text(output);
  }

  /**
   * DP-207: instant_remote_process() on the application's own server, for a deployment that runs on an additional one
   * (EngineDeps.primaryExecutor). Without it, every command fails as a closed connection does.
   */
  private async instantOnPrimary(commands: string[], throwError = true): Promise<string | null> {
    const user = this.ctx.primary?.application.server_user ?? null;
    const sudoUser = isNonRootUser(user) ? user : null;
    const script = (sudoUser !== null ? parseCommandsByLineForSudo(commands, sudoUser) : commands).join("\n");
    const executor = this.deps.primaryExecutor ? await this.deps.primaryExecutor() : { run: async () => ({ exitCode: 255, stdout: "", stderr: "The application's server cannot be reached.\n" }) };
    const result = await executor.run({ script });
    if (result.exitCode !== 0) {
      if (!throwError) return null;
      throw runtimeException(phpTrim(result.stderr) || `SSH command failed with exit code: ${result.exitCode}`, result.exitCode);
    }
    const output = phpTrim(result.stdout);
    return output === "null" ? null : sanitize_utf8_text(output);
  }

  /** execute_remote_command(): each command its own process, with its log entries and saved output. */
  private async exec(...commands: Command[]): Promise<void> {
    this.state.batch++;
    const batch = this.state.batch;
    for (const given of commands) {
      // DP-155: a non-root SSH user runs the command as root — what is logged and reported is the command with sudo.
      const c = this.sudoUser !== null ? { ...given, command: executeRemoteCommandForSudo(given.command, this.sudoUser) } : given;
      // Check for cancellation before executing commands. Cleanup commands must also run after a cancel.
      if (!c.skipCancellationCheck && (await this.cancelled())) throw runtimeException("Deployment cancelled by user", CANCELLED);

      if (c.commandHidden && !c.skipCommandLog) await this.log(`[CMD]: ${this.redact(c.command)}`, "stdout", true);
      const addLogEntry = async (stream: "out" | "err", output: string): Promise<void> => {
        const text = phpTrim(sanitize_utf8_text(output));
        await this.log(c.skipCommandLog ? redactSensitiveCommandPayloads(text, c.command) : text, c.type ?? (stream === "err" ? "stderr" : "stdout"), c.hidden ?? false, c.skipCommandLog || c.commandHidden ? null : c.command, batch);
      };
      // Output is logged per complete line, so a secret split across two output chunks is still redacted.
      const pending = new Map<"out" | "err", string>();
      const onOutput = async (stream: "out" | "err", chunk: string): Promise<void> => {
        const waiting = (pending.get(stream) ?? "") + chunk;
        const end = Math.max(waiting.lastIndexOf("\n"), waiting.lastIndexOf("\r"));
        const { taken, rest } = takeLines(waiting, end);
        pending.set(stream, rest);
        if (taken !== "") await addLogEntry(stream, taken);
        // saveCommandOutput()
        if (c.save) {
          const piece = sanitize_utf8_text(chunk);
          this.state.saved[c.save] = c.append === false ? phpTrim(piece) : (this.state.saved[c.save] ?? "") + piece;
        }
      };
      const result = await this.executor.run(c.input === undefined ? { script: c.command } : { script: c.command, input: c.input }, onOutput);
      // What is left when the process ends, in the order the streams first spoke.
      for (const [stream, waiting] of pending) {
        const remaining = waiting.replace(UNFINISHED_PRIVATE_KEY, REDACTED);
        if (remaining !== "") await addLogEntry(stream, remaining);
      }
      if (result.exitCode !== 0 && !c.ignoreErrors) {
        // Check if deployment was cancelled while command was running
        if (await this.cancelled()) throw runtimeException("Deployment cancelled by user", CANCELLED);
        // empty(): "" and "0".
        let error = result.stderr;
        if (error === "" || error === "0") error = result.stdout !== "" && result.stdout !== "0" ? result.stdout : "Command failed with no error output";
        throw deploymentException(this.commandFailureMessage(c.command, result.exitCode, error, Boolean(c.skipCommandLog)), result.exitCode);
      }
    }
  }

  /** commandFailureMessage(): the command and its error, redacted, and what usually helps. */
  private commandFailureMessage(command: string, exitCode: number, error: string, sensitive: boolean): string {
    const redact = (text: string): string => (this.failureSecrets ? redactLogText(text, this.failureSecrets) : this.redact(text));
    const commandText = sensitive ? SENSITIVE_COMMAND_PLACEHOLDER : redact(command);
    const redacted = redact(sensitive ? redactSensitiveCommandPayloads(error, command) : error);
    let hints = "";
    if (/ParseAddr\("[0-9A-Fa-f:.]+\/\d+"\)/.test(redacted)) {
      hints += "\nDocker Engine on this server reports a Docker network gateway with a prefix length, which is a Docker Engine bug fixed in 28.0.1. Run 'systemctl restart docker' on the server (this restarts all containers) or upgrade Docker Engine, then deploy again.";
    }
    if (/pull access denied|requested access to the resource is denied|no basic auth credentials|unauthorized: authentication required|\/v2\/[^"\s]*": (?:unauthorized|denied)/i.test(redacted)) {
      hints += `\nThe registry refused access to the image. Deployments use the Docker registry logins of the SSH user (${this.server.user ?? "root"}) on the server ${this.server.name}. Log in to the registry on the Registries page of this server, then deploy again. If a 'docker pull' of the image on the server also fails, the token cannot read the image: check its scopes.`;
    }
    if (exitCode === 255) {
      hints += "\nExit code 255 usually means that the SSH connection to the server closed before the command finished. Check the network between Freeploy and the server, and the sshd logs and memory usage of the server, then deploy again.";
    }
    return `Command execution failed (exit code ${exitCode}): ${commandText}\nError: ${redacted}${hints}`;
  }

  /** getCurrentApplicationContainerStatus(): the application's containers that are no preview's, or the preview's (DP-143). */
  private async containers(): Promise<Container[]> {
    // DP-182: on a Swarm server getCurrentApplicationContainerStatus() answers no containers, and asks the server nothing.
    if (this.swarm) return [];
    const output = await this.instant(dockerPsByOwnerCommands("application", this.app.uuid));
    const seen = new Set<unknown>();
    const owned = parseContainers(output).filter((c) => Object.keys(c).length > 0 && !seen.has(c.ID) && seen.add(c.ID));
    return owned.filter((container) => {
      const labels = typeof container.Labels === "string" ? container.Labels : "";
      const pullRequest = /coolify\.pullRequestId=(\d+)/.exec(labels);
      // A missing label or pullRequestId=0 is the base deployment.
      const base = !labels.includes("coolify.pullRequestId=") || Number(pullRequest?.[1] ?? 0) === 0;
      return this.pr === 0 ? base : !base && Number(pullRequest?.[1] ?? 0) === this.pr;
    });
  }

  /** generate_compose_file()'s result, generated once a step. */
  private compose(): ComposeResult {
    if (this.composed) return this.composed;
    const input: ComposeInput = {
      application: this.app,
      settings: this.app,
      containerName: this.state.containerName,
      productionImageName: this.image,
      network: this.network,
      // DP-207: an additional server's network has its own name: Caddy's labels point there.
      primaryNetwork: this.primaryNetwork,
      projectName: this.app.project_name,
      environmentName: this.app.environment_name,
      logDrain: this.app,
      persistentStorages: this.ctx.persistentStorages,
      fileStorages: this.ctx.fileStorages,
      generateLabels: () => this.ctx.generateLabels(null),
      // DP-182: data_get($this->application, 'swarm_replicas', 1), swarm_placement_constraints and settings.is_swarm_only_worker_nodes.
      swarm: this.swarm
        ? {
            replicas: this.app.swarm_replicas ?? 1,
            placementConstraints: this.app.swarm_placement_constraints ?? null,
            onlyWorkerNodes: this.app.is_swarm_only_worker_nodes ?? true,
          }
        : null,
      ...(this.pr !== 0
        ? { preview: { pullRequestId: this.pr, labels: (custom: string | null) => [...this.ctx.generateLabels({ pullRequestId: this.pr, fqdn: this.state.preview?.fqdn ?? null, domainPortOverrides: this.state.preview?.domainPortOverrides ?? null }), ...previewCustomLabels(custom)] } }
        : {}),
    };
    try {
      this.composed = generateComposeFile(input);
    } catch (e) {
      if (e instanceof ComposeError) throw deploymentException(e.message);
      throw e;
    }
    // DP-219: the image the gate pinned stands in the application's service from then on ($this->docker_compose).
    const pinned = this.state.imageScan?.pinnedImage ?? null;
    if (pinned !== null) this.composed = { ...this.composed, yaml: withServiceImage(this.composed.yaml, this.state.containerName, pinned) ?? this.composed.yaml };
    return this.composed;
  }

  // ── DP-219: image scanning in the deployment (DeploymentImageScan) ──

  private imageScanSteps: DeploymentImageScan | null | undefined;

  /** $this->imageScan(): the image scan steps, made on first use; null without EngineDeps.imageScan. */
  private get imageScan(): DeploymentImageScan | null {
    if (this.imageScanSteps !== undefined) return this.imageScanSteps;
    const deps = this.deps.imageScan;
    if (!deps) return (this.imageScanSteps = null);
    this.state.imageScan ??= initialImageScanState();
    this.imageScanSteps = new DeploymentImageScan(deps, this.imageScanJob(), this.state.imageScan);
    return this.imageScanSteps;
  }

  /** What DeploymentImageScan reads of the job when a step needs it (its `read`, `write`, `run` and checkForCancellation). */
  private imageScanJob(): GateJob {
    const created = this.ctx.deployment.created_at ? new Date(`${String(this.ctx.deployment.created_at).replace(" ", "T").replace(/Z?$/, "Z")}`) : null;
    return {
      deploymentId: Number(this.id),
      deploymentUuid: this.uuid,
      pullRequestId: this.pr,
      commit: this.state.commit,
      rollback: Boolean(this.ctx.deployment.rollback),
      skipBuild: () => this.state.skipBuild,
      isThisAdditionalServer: this.isThisAdditionalServer,
      server: () => ({ id: Number(this.server.id), name: this.server.name, user: this.server.user ?? "root" }),
      mainServer: { id: Number(this.app.server_id), name: this.app.server_name ?? "", isSwarm: this.swarm },
      useBuildServer: () => this.useBuildServer,
      buildServer: () => (this.state.buildServer ? { id: Number(this.state.buildServer.id), name: this.state.buildServer.name } : null),
      productionImageName: () => this.image,
      containerName: this.state.containerName,
      customStartCommand: this.pack === "dockercompose" ? this.customStartCommand : null,
      customBuildCommand: this.pack === "dockercompose" ? this.customBuildCommand : null,
      dockerfile: this.build.dockerfile,
      dockerfileTarget: this.app.dockerfile_target_build,
      saved: (name) => this.state.saved[name],
      startedAt: created !== null && !Number.isNaN(created.getTime()) ? created : null,
      now: () => this.deps.now(),
      run: (...commands) => this.exec(...commands),
      instant: (commands) => this.instant(commands, false),
      log: (message, type) => this.log(message, type ?? "stdout"),
      checkForCancellation: () => this.checkForCancellation(),
      isDeploymentException: (e) => e instanceof PhpException && e.failure.phpClass === DEPLOYMENT_EXCEPTION,
      blocked: (message) => deploymentException(message, 0, undefined, true),
      // pinCompose(): only when the job's Compose file has the application's service.
      pinCompose: async (image) => {
        if (withServiceImage(this.compose().yaml, this.state.containerName, image) === null) return false;
        this.composed = null;
        return true;
      },
    };
  }

  // ── handle(), before its try ──

  async start(): Promise<void> {
    const s = this.state;
    // DP-143: the job's constructor — a preview's domains (generate_preview_fqdn(keepExistingDomains: true)) and the
    // pull request's "in progress" update. A preview that is gone cannot be deployed (findPreviewByApplicationAndPullId()).
    if (this.pr !== 0) {
      if (!this.ctx.preview) {
        s.failure = { phpClass: DEPLOYMENT_EXCEPTION, message: `The preview of pull request #${this.pr} no longer exists.`, code: 0 };
        s.cleanupAfterFailure = false;
        s.thrown = s.failure;
        s.next = "failed";
        return;
      }
      if (this.pack === "dockercompose") {
        // DP-149: generate_preview_fqdn_compose(keepExistingDomains: true), whose pull request parse can throw.
        try {
          s.preview = await this.generatePreviewFqdnCompose(this.ctx.preview);
          // Its pull request parse can add variables, which handle() reads next.
          if (this.deps.store.deploymentVariables) {
            this.ctx.variables = await this.deps.store.deploymentVariables(this.app);
            this.ctx.previewVariables = await this.deps.store.deploymentVariables(this.app, true);
          }
        } catch (e) {
          s.failure = failureOf(e);
          s.cleanupAfterFailure = false;
          s.thrown = s.failure;
          s.next = "failed";
          return;
        }
      } else s.preview = await this.generatePreviewFqdn(this.ctx.preview);
      await this.pullRequestUpdate("in_progress");
    }
    // Check if deployment was cancelled before we even started
    if (await this.cancelled()) {
      await this.log("Deployment was cancelled before starting.");
      await this.handleCancelledDeployment();
      s.next = "done";
      return;
    }
    try {
      try {
        // Only a Docker image deployment never builds: the others can pass build-time variables to a build.
        if (this.pack === "dockerimage") await this.logAll(validateDeploymentEnvironmentVariableKeys(this.allVariables));
        else await this.validateKeys(false);
        await this.warnAboutPreviewVariablesNotPassed();
        // DP-207
        this.ensureRegistryImageForMultipleServers();
        // DP-230
        this.ensureRegistryImageIsNotShared();
        await this.warnAboutVolumesOnMultipleServers();
        await this.warnAboutMixedProxiesOnMultipleServers();
      } catch (e) {
        if (e instanceof RuntimeEnvError) {
          await this.logAll((e as RuntimeEnvError & { logs?: EnvLogEntry[] }).logs ?? []);
          throw deploymentException(e.message, 0, INVALID_KEY, true);
        }
        throw e;
      }
      this.refuseWhatIsNotPorted();
    } catch (e) {
      // "$this->fail($e); throw $e;": failed() runs, and nothing of handle()'s finally.
      s.failure = failureOf(e);
      s.cleanupAfterFailure = false;
      s.thrown = s.failure;
      s.next = "failed";
      return;
    }
    // A conditional update, so a cancel that came after the check above is not overwritten.
    if ((await this.deps.store.markInProgress(this.id, this.config.worker)) === DEPLOYMENT_STATUS.cancelledByUser) {
      await this.log("Deployment was cancelled before starting.");
      await this.handleCancelledDeployment();
      s.next = "done";
      return;
    }
    if (!serverIsFunctional(this.app)) {
      await this.log("Server is not functional.");
      // $this->fail('Server is not functional.'): failed() with a ManuallyFailedException, then handle() returns.
      s.failure = { phpClass: "Illuminate\\Queue\\ManuallyFailedException", message: "Server is not functional.", code: 0 };
      s.cleanupAfterFailure = false;
      s.next = "failed";
      return;
    }
    s.next = "detect";
  }

  /**
   * ApplicationPreview::generate_preview_fqdn(keepExistingDomains: true): a preview keeps the domains it has (normalized),
   * and one without gets the first domain of the application through the preview URL template; saved when it changes.
   */
  private async generatePreviewFqdn(preview: DeploymentPreview): Promise<{ fqdn: string | null; domainPortOverrides: Record<string, number> | null }> {
    let next: { fqdn: string | null; domainPortOverrides: Record<string, number> | null };
    if (preview.fqdn !== null && preview.fqdn !== "") {
      const normalized = normalizeDomainPortOverrides(preview.fqdn, preview.domain_port_overrides);
      next = { fqdn: normalized.fqdn, domainPortOverrides: normalized.overrides };
    } else {
      const fqdn = this.app.fqdn;
      if (fqdn === null || fqdn === "" || fqdn === "0") return { fqdn: preview.fqdn === "" ? null : preview.fqdn, domainPortOverrides: preview.domain_port_overrides };
      const source = fqdn.includes(",") ? fqdn.split(",")[0]! : fqdn;
      const overrides = this.app.domain_port_overrides !== null && typeof this.app.domain_port_overrides === "object" ? (this.app.domain_port_overrides as Record<string, number>) : null;
      const generated = generatedPreviewDomain(source, preview.url_template, preview.pull_request_id, overrides, newPublicId());
      const normalized = normalizeDomainPortOverrides(generated.url, generated.port !== null ? { [generated.url]: generated.port } : null);
      next = { fqdn: normalized.fqdn, domainPortOverrides: normalized.overrides };
    }
    if (next.fqdn !== preview.fqdn || JSON.stringify(next.domainPortOverrides) !== JSON.stringify(preview.domain_port_overrides)) {
      await this.deps.store.updatePreview?.(preview.id, { fqdn: next.fqdn, domain_port_overrides: next.domainPortOverrides });
    }
    return next;
  }

  /** The preview as a Compose parse reads it: its domains, as this deployment holds them. */
  private composePreview(preview: DeploymentPreview): ApplicationComposePreview {
    return {
      pull_request_id: preview.pull_request_id,
      fqdn: this.state.preview?.fqdn ?? preview.fqdn,
      docker_compose_domains: this.state.preview ? (this.state.preview.dockerComposeDomains ?? null) : (preview.docker_compose_domains ?? null),
      domain_port_overrides: this.state.preview ? this.state.preview.domainPortOverrides : preview.domain_port_overrides,
      keeps_production_values: preview.keeps_production_values,
    };
  }

  /**
   * DP-149: ApplicationPreview::generate_preview_fqdn_compose(keepExistingDomains: true) of a Docker Compose application's
   * preview: each service keeps the preview domain it has, the others get the application's through the template.
   */
  private async generatePreviewFqdnCompose(preview: DeploymentPreview): Promise<NonNullable<EngineState["preview"]>> {
    const domains = await this.composeRows((store) =>
      generatePreviewFqdnCompose(store, this.composeParserContext(), this.composePreview(preview), {
        publicPullRequests: preview.public_enabled,
        previewUrlTemplate: preview.url_template,
        newPublicId,
        keepExistingDomains: true,
      }),
    );
    await this.deps.store.updatePreview?.(preview.id, { docker_compose_domains: domains.docker_compose_domains, fqdn: domains.fqdn, domain_port_overrides: domains.domain_port_overrides });
    return { fqdn: domains.fqdn, domainPortOverrides: domains.domain_port_overrides, dockerComposeDomains: domains.docker_compose_domains };
  }

  /** previewGetsProductionRuntimeFallback(): the preview may have production values, and has a runtime preview variable. */
  private get previewGetsProductionRuntimeFallback(): boolean {
    return this.pr !== 0 && this.previewUsesProductionValues && (this.ctx.previewVariables ?? []).some((v) => isRuntimeScoped(v.key) && v.is_runtime);
  }

  /** The production runtime variables that have no preview variable, which a preview gets when it falls back on them. */
  private productionRuntimeFallback(): RuntimeVariable[] {
    if (!this.previewGetsProductionRuntimeFallback) return [];
    const previewKeys = new Set((this.ctx.previewVariables ?? []).map((v) => v.key));
    return this.ctx.variables.filter((v) => isRuntimeScoped(v.key) && v.is_runtime && !previewKeys.has(v.key));
  }

  /**
   * DP-207: warnAboutVolumesOnMultipleServers() — Coolify blocks new volumes on multi-server applications, but older
   * applications can have both; the deployment continues and only warns.
   */
  private async warnAboutVolumesOnMultipleServers(): Promise<void> {
    if (this.pr !== 0) return;
    if (this.additionalDestinations.length === 0 || this.ctx.persistentStorages.length === 0) return;
    await this.log("Warning: This application uses multiple servers and has persistent storage. Volumes are not shared between servers, so each server has its own data.", "stderr");
  }

  /** DP-207: warnAboutMixedProxiesOnMultipleServers() — servers added before the proxy check can use another proxy. */
  private async warnAboutMixedProxiesOnMultipleServers(): Promise<void> {
    if (this.pr !== 0) return;
    const primaryProxy = (this.ctx.primary?.application ?? this.ctx.application).server_proxy;
    for (const destination of this.additionalDestinations) {
      const reason = proxyMismatchReason(primaryProxy, destination.serverName, destination.serverProxy);
      if (reason) await this.log(`Warning: ${reason} The domains of this application will not work through the proxy on ${destination.serverName}.`, "stderr");
    }
  }

  /**
   * DP-207: ensureRegistryImageForMultipleServers() — additional servers pull the image that the main server pushes;
   * without a registry image each server would build its own, so the servers could run different code.
   */
  private ensureRegistryImageForMultipleServers(): void {
    if (this.pr !== 0 || this.pack === "dockercompose") return;
    if (this.additionalDestinations.length === 0) return;
    if (filled(this.app.docker_registry_image_name)) return;
    throw deploymentException("Before deploying to multiple servers, you must set a Docker image in the General tab. More information: https://coolify.io/docs/knowledge-base/server/multiple-servers");
  }

  /**
   * DP-230: ensureRegistryImageIsNotShared() — two applications that build the same Docker image name overwrite each
   * other's image tags. A restart and an additional server's deployment build nothing. otherApplicationBuildingSameImage():
   * none for an application without an image name, or one that builds no image it pushes (a Docker image, Compose).
   */
  private ensureRegistryImageIsNotShared(): void {
    if (this.state.restartOnly || this.isThisAdditionalServer) return;
    const own = this.ctx.primary?.application ?? this.ctx.application;
    if (!filled(own.docker_registry_image_name) || own.build_pack === "dockerimage" || own.build_pack === "dockercompose") return;
    const other = this.ctx.otherApplicationBuildingSameImage ?? null;
    if (other === null) return;
    // Application::sharedImageNameMessage(), "Coolify" reading "Freeploy".
    throw deploymentException(
      `The application ${other.name} also builds the Docker image ${own.docker_registry_image_name}. ` +
        "Freeploy tags each build with the commit SHA (latest for a Dockerfile set in Freeploy, pr-<id>-<commit> for previews) and pushes the Docker image tag only in addition. " +
        "A different Docker image tag does not keep the images apart, so one application can run the image of the other. " +
        `Set a different Docker image name for each application in the General settings, for example ${own.docker_registry_image_name}-staging.`,
    );
  }

  /** warnAboutPreviewVariablesNotPassed(): what a preview deployment does not get, so users know what to add. */
  private async warnAboutPreviewVariablesNotPassed(): Promise<void> {
    if (this.pr === 0) return;
    const preview = this.ctx.previewVariables ?? [];
    const skippedIds = this.previewIdsWithProductionValues;
    const skipped = preview.filter((v) => skippedIds.has(v.id)).map((v) => v.key);
    if (skipped.length > 0) {
      await this.log(`⚠️ Public PR deployments are on, so this preview does not get the preview variables that still have the production value: ${skipped.join(", ")}`, "stderr");
      await this.log("   To use them, give them a preview value in Environment Variables > Preview Deployments.", "info");
    }
    const fallback = this.previewGetsProductionRuntimeFallback;
    const passesBuildtime = this.pack !== "dockerimage";
    // environment_variables()->get(): in the order they were created.
    const production = [...this.ctx.variables].sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    const missing = production
      .filter((v) => !preview.some((p) => p.key === v.key))
      .map((v) => {
        const missingAtRuntime = v.is_runtime && !fallback;
        const missingAtBuildtime = v.is_buildtime && passesBuildtime;
        if (!missingAtRuntime && !missingAtBuildtime) return null;
        return v.is_runtime && !missingAtRuntime ? `${v.key} (at build time)` : v.key;
      })
      .filter((key): key is string => key !== null);
    if (missing.length > 0) {
      await this.log(`⚠️ These production variables have no preview variable, so this preview does not get them: ${missing.join(", ")}`, "stderr");
      await this.log("   To use them, add them in Environment Variables > Preview Deployments.", "info");
    }
  }

  /** What this engine does not deploy: said before anything runs on the server. */
  private refuseWhatIsNotPorted(): void {
    const app = this.app;
    const build = this.build;
    const reason = buildUnavailableReason(app, build, this.state.restartOnly, this.pr !== 0);
    if (reason !== null) throw deploymentException(reason);
    // The job's constructor: a base directory that is no safe path never starts a deployment.
    if (app.build_pack !== "dockerimage" && truthy(build.base_directory) && build.base_directory !== "/") {
      try {
        validatePathField(build.base_directory, "base_directory");
      } catch (e) {
        throw e instanceof BuildError ? runtimeException(e.message) : e;
      }
    }
    // DP-149: a Docker Compose application's preview is deployed (its bind mounts get the "-pr-<id>" suffix). DP-154: the
    // file storages of the other build packs' previews are (previewFileStoragePullRequestId() is 0 for them: a preview
    // mounts the application's own files). DP-157: so is a pasted Dockerfile's (deploy_pull_request() builds the
    // repository's Dockerfile).
    // DP-182: a Swarm server is deployed to (generate_compose_file()'s deploy block, rolling_update()'s `docker stack
    // deploy`); DP-319: also from a build server (deploy()).
    // DP-155: a non-root SSH user deploys with sudo (sudoUser).
  }

  /**
   * DP-154: write_missing_content_files() — `docker compose up` creates a missing bind source as an empty directory, so
   * each content file that is missing on the server is written first (EnsureContentFilesOnServer, over
   * instant_remote_process). Its log lines never carry file content.
   */
  private async writeMissingContentFiles(files: ContentFile[] = this.ctx.contentFiles ?? []): Promise<void> {
    // DP-203: a preserved repository's deployment writes its file storages in write_deployment_configurations().
    if (this.preserveRepository || files.length === 0) return;
    const ensured = await ensureContentFilesOnServer(this.instantExecutor, files, `${APPLICATION_CONFIGURATION_DIR}/${this.app.uuid}`);
    for (const entry of ensured.log) await this.log(entry.message, entry.type);
    for (let i = 0; i < ensured.replacedEmptyDirectories; i++) await this.deps.effect({ type: "job", job: "FileStorageChanged", serverId: this.app.server_id });
  }

  /** DP-203: LocalFileVolume::saveStorageOnServer($this->mainServer); an empty directory it replaced is FileStorageChanged. */
  private async saveFileStorage(file: ContentFile): Promise<void> {
    if ((await saveStorageOnServer(this.instantExecutor, file, this.applicationWorkdir)).replacedEmptyDirectory) {
      await this.deps.effect({ type: "job", job: "FileStorageChanged", serverId: this.app.server_id });
    }
  }

  /**
   * DP-203, copyRepositoryFilesToPreviewMounts(): a Compose preview mounts its own `-pr-<id>` copies of the file storages
   * in the application's folder; with the repository preserved, each copy is the preview's checkout of that file. A
   * symbolic link, or a path that leaves the checkout, is not copied.
   */
  private async copyRepositoryFilesToPreviewMounts(files: ContentFile[]): Promise<void> {
    if (this.pr === 0) return;
    const workdir = this.applicationWorkdir;
    for (const file of files) {
      const applicationPath = resolvedFsPath(file.fs_path, workdir);
      if (file.is_host_file || !file.previewPullRequestId || !applicationPath.startsWith(`${workdir}/`)) continue;
      const source = `${this.configurationDir}${applicationPath.slice(workdir.length)}`;
      const destination = `${applicationPath}-pr-${file.previewPullRequestId}`;
      await this.exec({ command: `sh -c ${escapeshellarg(PREVIEW_REPOSITORY_FILE_COPY_SCRIPT)} sh ${escapeshellarg(this.configurationDir)} ${escapeshellarg(source)} ${escapeshellarg(destination)}`, hidden: true });
    }
  }

  /**
   * DP-203, syncPreservedStorageTypesWithRepository(): a file storage that is a directory in the checkout becomes a
   * directory storage, and a directory storage that is a file there a file of the repository. A preview changes only its
   * own copy on the server and never saves the row; a preview storage without its own path is skipped.
   */
  private async syncPreservedStorageTypesWithRepository(): Promise<void> {
    if (!this.preserveRepository) return;
    const isPreview = this.pr !== 0;
    const workdir = this.applicationWorkdir;
    for (const storage of await this.composeContentFiles()) {
      if (isPreview && !storage.previewPullRequestId) continue;
      const save = `file_stat_${storage.id}`;
      const realPathInGit = storage.fs_path.split(workdir).join(this.workdir);
      delete this.state.saved[save];
      await this.exec({ command: executeInDocker(this.uuid, `stat -c '%F' ${escapeshellarg(realPathInGit)}`), hidden: true, ignoreErrors: true, save });
      if (this.state.saved[save] === undefined) continue;
      const fileStat = phpTrim(this.state.saved[save]);
      delete this.state.saved[save];
      let changed: ContentFile;
      if (fileStat === "directory" && !storage.is_directory) changed = { ...storage, is_directory: true, content: null };
      else if (fileStat === "regular file" && storage.is_directory) changed = { ...storage, is_directory: false, is_based_on_git: true };
      else continue;
      if (!isPreview) {
        await this.composeRows((store) => {
          const row = store.fileVolumes().find((r) => r.id === storage.id);
          if (!row) return;
          row.is_directory = changed.is_directory;
          row.content = changed.content;
          row.is_based_on_git = changed.is_based_on_git;
        });
      }
      await deleteStorageOnServer(this.instantExecutor, changed, workdir);
      await this.saveFileStorage(changed);
    }
  }

  /**
   * DP-154: a Docker Compose application's fileStorages()->get()->map->forPullRequest(previewFileStoragePullRequestId()):
   * the rows as the parses left them, a preview's at its `-pr-<id>` path (parser version 3 and the storage's suffix on).
   * The chown, chmod and Git columns, which the parse never sets, are the rows' as the step read them.
   */
  private async composeContentFiles(): Promise<Array<ContentFile & { id: number }>> {
    const workdir = this.applicationWorkdir;
    const previewId = Math.trunc(Number(this.app.compose_parsing_version ?? 0)) >= 3 ? this.pr : 0;
    const read = this.ctx.contentFiles ?? [];
    const { rows, raw } = await this.composeRows((store) => ({ rows: store.fileVolumes().map((row) => ({ ...row })), raw: store.application.docker_compose_raw }));
    return rows
      .filter((row): row is typeof row & { fs_path: string } => row.fs_path !== null)
      .map((row) => {
        const known = read.find((file) => file.fs_path === row.fs_path && file.mount_path === row.mount_path);
        return {
          id: row.id,
          fs_path: row.fs_path,
          mount_path: row.mount_path,
          content: row.content,
          is_directory: row.is_directory,
          is_host_file: row.is_host_file,
          // DP-203: syncPreservedStorageTypesWithRepository() sets it on the row.
          is_based_on_git: row.is_based_on_git ?? known?.is_based_on_git ?? false,
          chown: known?.chown ?? null,
          chmod: known?.chmod ?? null,
          previewPullRequestId: previewId !== 0 && row.is_preview_suffix_enabled ? previewId : 0,
          adminControlled: isAdminControlledComposeMount(raw, { fs_path: row.fs_path, mount_path: row.mount_path }, workdir),
        };
      });
  }

  // ── handle(), its try ──

  /** networkHostFlags() and detectBuildKitCapabilities(). */
  async detect(): Promise<void> {
    const app = this.app;
    if (app.dockerfile_target_build !== null && app.dockerfile_target_build !== "" && app.dockerfile_target_build !== "0" && !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(app.dockerfile_target_build)) {
      throw runtimeException("Invalid dockerfile_target_build: contains forbidden characters.");
    }
    // DP-156: selectBuildServer()
    await this.selectBuildServer();
    // networkHostFlags(): the --add-host flags of a build, from the containers on the destination network. A build
    // server gets none: the addresses are on the network of the deployment server.
    this.state.addHosts = "";
    if (!this.useBuildServer && app.include_network_hosts_in_build !== false) {
      const all = await this.instant([`docker network inspect ${escapeshellarg(this.network)} -f '{{json .Containers}}' `]);
      const containers = all === null ? [] : parseContainers(all);
      if (containers.length > 0) {
        const names = Object.values(containers[0]!)
          .map((c) => (c !== null && typeof c === "object" ? (c as Container).Name : null))
          .filter((name): name is string => typeof name === "string" && name !== "");
        const helpers = names.length > 0 ? await this.deps.store.deploymentUuidsAmong(names) : [];
        this.state.addHosts = addHostFlags(containers[0], (name) => helpers.includes(name));
      }
    }
    this.state.next = this.state.restartOnly ? "restart" : "prepare";
    await this.detectBuildKitCapabilities();
  }

  /**
   * DP-156: selectBuildServer() — the build server a deployment builds on: the one admission reserved, or the least
   * busy one. A server for deployments only must have one, and a name to pull the built image by.
   */
  private async selectBuildServer(): Promise<void> {
    const app = this.app;
    // DP-207: an additional server of a multi-server application does not build: it pulls the image the main server pushed.
    if (this.isThisAdditionalServer && filled(app.docker_registry_image_name)) {
      // The main deployment already built the image (also for a forced rebuild or disabled build cache).
      // A forced rebuild would skip the registry pull. Compose applications build on each server that can build.
      if (this.pack !== "dockercompose" || !this.serverCanBuild) this.state.forceRebuild = false;
      await this.log("Additional server: pulls the image from the registry, no build server needed.");
      return;
    }
    const need = { build_pack: app.build_pack, server_role: this.build.server_role ?? "both", is_build_server_enabled: Boolean(this.build.is_build_server_enabled) };
    const mustBuildElsewhere = mustBuildOnBuildServer(need);
    if (!mustBuildElsewhere && !isBuildServerEnabled(need)) return;
    const restartOnly = this.state.restartOnly;
    if (mustBuildElsewhere && !restartOnly && !filled(app.docker_registry_image_name)) {
      throw deploymentException(`The deployment server (${this.server.name}) is set to deployments only, so this application is built on a build server. Set a Docker image name in the application's General settings so the deployment server can pull the built image.`);
    }
    const candidates = (await this.deps.store.buildServerCandidates?.(app.id, app.server_id)) ?? [];
    if (candidates.length === 0) {
      // A restart only rebuilds when the image is missing, so it may still run on the deployment server.
      if (mustBuildElsewhere && !restartOnly) {
        throw deploymentException(`The deployment server (${this.server.name}) is set to deployments only, and no usable build server was found. Add a build server or change the server role.`);
      }
      // A restart that has to rebuild selects again in should_skip_build().
      if (!((await this.deps.store.buildServerFallback?.()) ?? true) && !restartOnly) {
        throw deploymentException("No available dedicated build server was found. Enable a usable build server for this team or allow fallback to the deployment server in the team settings.");
      }
      await this.log("No suitable build server found. Using the deployment server.");
      return;
    }
    // Admission reserved a build server with a free build slot. A forced start reserved none, and the reserved server
    // can become unusable before the job runs.
    const reserved = this.ctx.deployment.build_server_id;
    const random = this.deps.random ?? Math.random;
    const picked = (reserved === null || reserved === undefined ? undefined : candidates.find((c) => String(c.id) === String(reserved))) ?? leastBusyBuildServer(candidates, true, random) ?? leastBusyBuildServer(candidates, false, random)!;
    // Saved now: the cancel action looks for the helper container on this server.
    await this.deps.store.setBuildServer?.(this.id, picked.id);
    await this.log(`Found a suitable build server (${picked.name}).`);
    this.state.buildServer = { id: picked.id, uuid: picked.uuid, name: picked.name, user: picked.user, dockerVersion: picked.docker_version };
    this.buildServerExecutor = null;
  }

  /** detectBuildKitCapabilities(): on the build server when there is one, else on the deployment server. */
  private async detectBuildKitCapabilities(): Promise<void> {
    const app = this.app;
    this.state.buildkit = false;
    this.state.buildx = false;
    this.state.secretsSupported = false;
    // The check runs on $serverToCheck, while $this->server stays what it is.
    const wasOnBuildServer = this.state.onBuildServer === true;
    this.state.onBuildServer = this.useBuildServer;
    try {
      await this.detectOnServer(app);
    } finally {
      this.state.onBuildServer = wasOnBuildServer;
    }
  }

  private async detectOnServer(app: DeployDeploymentApplicationRow): Promise<void> {
    const serverName = this.useBuildServer ? `build server (${this.server.name})` : `deployment server (${this.server.name})`;
    try {
      const dockerVersion = await this.instant(["docker version --format '{{.Server.Version}}'"]);
      const remembered = parseDockerEngineVersion(dockerVersion);
      await this.deps.store.rememberDockerVersion(this.server.id ?? 0, remembered);
      if (this.onBuildServer && this.state.buildServer) this.state.buildServer = { ...this.state.buildServer, dockerVersion: remembered };
      else this.state.dockerVersion = remembered;
      const parts = (dockerVersion ?? "").split(".");
      const major = parseInt(parts[0] ?? "", 10) || 0;
      const minor = parseInt(parts[1] ?? "", 10) || 0;
      if (major < 18 || (major === 18 && minor < 9)) {
        await this.log(`Docker ${dockerVersion ?? ""} on ${serverName} does not support BuildKit (requires 18.09+).`);
        return;
      }
      let buildkit = false;
      const supports = (): void => {
        buildkit = true;
        this.state.buildkit = true;
      };
      // Check buildx availability
      const buildx = await this.instant(["docker buildx version >/dev/null 2>&1 && echo 'available' || echo 'not-available'"]);
      if (phpTrim(buildx ?? "") === "available") {
        supports();
        this.state.buildx = true;
        await this.log(`Docker ${dockerVersion ?? ""} with BuildKit and Buildx detected on ${serverName}.`);
      } else {
        // Fallback: test DOCKER_BUILDKIT=1 support via --progress flag
        const test = await this.instant(["DOCKER_BUILDKIT=1 docker build --help 2>&1 | grep -q '\\-\\-progress' && echo 'supported' || echo 'not-supported'"]);
        if (phpTrim(test ?? "") === "supported") {
          supports();
          await this.log(`Docker ${dockerVersion ?? ""} with BuildKit support detected on ${serverName}.`);
        } else {
          await this.log(`Docker ${dockerVersion ?? ""} on ${serverName} does not support BuildKit. Build output progress will be limited.`);
        }
      }
      if (app.use_build_secrets && buildkit) {
        const secrets = await this.instant(["docker build --help 2>&1 | grep -q 'secret' && echo 'supported' || echo 'not-supported'"]);
        if (phpTrim(secrets ?? "") === "supported") {
          this.state.secretsSupported = true;
          await this.log("Build secrets are enabled and will be used for enhanced security.");
        } else await this.log(`Docker on ${serverName} does not support build secrets. Using traditional build arguments.`);
      }
    } catch (e) {
      this.state.buildkit = false;
      this.state.buildx = false;
      this.state.secretsSupported = false;
      await this.log(`Could not detect BuildKit capabilities on ${serverName}: ${failureOf(e).message}`);
    }
  }

  /** The start of every build pack's deployment: its first log line and the helper container. */
  async prepare(): Promise<void> {
    const app = this.app;
    if (this.pack === "dockerimage") {
      const tag = this.imageTag;
      const display = tag.startsWith("sha256-") ? `${app.docker_registry_image_name ?? ""}@sha256:${tag.slice("sha256-".length)}` : `${app.docker_registry_image_name ?? ""}:${tag}`;
      await this.log(`Starting deployment of ${display} to ${app.server_name ?? ""}.`);
      await this.prepareBuilderImage(true);
      this.state.next = "configure";
      return;
    }
    if (this.pack === "dockercompose") {
      // deploy_docker_compose_buildpack(): the Compose file's location is part of shell commands.
      if (truthy(this.build.docker_compose_location)) await this.guard(() => validatePathField(this.build.docker_compose_location!, "docker_compose_location"));
      // DP-205: validateShellSafeCommand() of the custom start and build commands.
      for (const field of ["docker_compose_custom_start_command", "docker_compose_custom_build_command"] as const) {
        const command = this.build[field];
        const error = truthy(command) ? shellSafeCommandError(command, field) : null;
        if (error !== null) throw runtimeException(error);
      }
      if (this.pr === 0) await this.log(`Starting deployment of ${app.name} to ${app.server_name ?? ""}.`);
      else await this.log(`Starting pull request (#${this.pr}) deployment of ${this.repository.name}:${app.git_branch} to ${app.server_name ?? ""}.`);
    } else if (this.pr !== 0) {
      // deploy_pull_request(): the new version counts as healthy, and the Dockerfile's location was checked by the constructor.
      if (this.pack === "dockerfile" && truthy(this.build.dockerfile_location)) await this.guard(() => validatePathField(this.build.dockerfile_location!, "dockerfile_location"));
      // DP-156: "if ($this->use_build_server) $this->server = $this->build_server;" — the build runs there.
      if (this.useBuildServer) this.state.onBuildServer = true;
      this.state.newVersionHealthy = true;
      await this.log(`Starting pull request (#${this.pr}) deployment of ${this.repository.name}:${app.git_branch}.`);
    } else if (this.simple) {
      if (this.useBuildServer) this.state.onBuildServer = true;
      await this.log(`Starting deployment of ${app.name} to ${this.server.name}.`);
    } else {
      // A Dockerfile's first line names the deployment server; Nixpacks and a static site switch to the build server first.
      if (this.useBuildServer && this.pack !== "dockerfile") this.state.onBuildServer = true;
      await this.log(`Starting deployment of ${this.repository.name}:${app.git_branch} to ${this.server.name}.`);
      if (this.useBuildServer) this.state.onBuildServer = true;
      if (this.pack === "dockerfile" && truthy(this.build.dockerfile_location)) await this.guard(() => validatePathField(this.build.dockerfile_location!, "dockerfile_location"));
    }
    await this.prepareBuilderImage(true);
    this.state.phase = 0;
    this.state.next = "source";
  }

  /** A failure build.ts explains, as the PHP exception Coolify throws for it — after the log lines that explain it. */
  private async guard<T>(fn: () => T | Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof BuildError)) throw e;
      await this.logAll(e.logs);
      if (e.phpClass === "RuntimeException") throw runtimeException(e.message);
      throw deploymentException(e.message, 0, e.alreadyLogged ? INVALID_KEY : undefined, e.alreadyLogged);
    }
  }

  /** validateDeploymentEnvironmentVariableKeys() of a deployment that can build. */
  private async validateKeys(buildsImage: boolean): Promise<void> {
    await this.logAll(await this.guard(() => validateBuildEnvironmentVariableKeys(this.allVariables, buildsImage)));
  }

  /** withRawBuildSecretValues(): a build secret gets the raw value of its variable, not the form a shell unescapes. */
  private withRawBuildSecretValues<T>(variables: Array<[string, T]>): Array<[string, T | string]> {
    const raw = new Map<string, string>();
    for (const variable of this.variables) if (variable.is_buildtime && variables.some(([key]) => key === variable.key)) raw.set(variable.key, rawValue(variable));
    return variables.map(([key, value]) => [key, raw.has(key) ? raw.get(key)! : value]);
  }

  /** generate_docker_env_flags_for_secrets(): the build-time variables in the helper's environment, for --secret. */
  private async helperSecretEnvFlags(): Promise<string> {
    // DP-206: the names of the values the helper holds, unset before a Compose command that pulls or starts services.
    this.state.helperSecretKeys = [];
    if (!this.app.use_build_secrets || this.pack === "dockerimage") return "";
    // DP-206: a Docker Compose application's build arguments read the Compose columns as they are now.
    if (this.pack === "dockercompose") await this.composeRows(() => undefined);
    return this.guard(() => {
      // Invalid names stay out of the helper container: a build fails on them before it starts.
      // DP-177: a Railpack build keeps the Docker client's own variables out of the helper.
      const given = this.pack === "dockercompose" ? this.buildVariables() : [...generateEnvVariables(this.buildInput)];
      const variables = given.filter(([key]) => isValidEnvironmentVariableKey(key) && !(this.pack === "railpack" && isReservedDockerClientEnvKey(key)));
      const flags = this.withRawBuildSecretValues(variables).map(([key, value]) => [validatedBuildtimeKey(key, "the build secret environment"), value] as const);
      this.state.helperSecretKeys = flags.map(([key]) => key);
      return flags.map(([key, value]) => `-e ${escapeshellarg(`${key}=${String(value)}`)}`).join(" ");
    });
  }

  /** DP-206, withoutHelperBuildSecretEnvironment(): Compose prefers the process environment over --env-file. */
  private withoutHelperSecrets(command: string): string {
    const keys = this.state.helperSecretKeys ?? [];
    return keys.length === 0 ? command : `unset ${keys.join(" ")}; ${command}`;
  }

  /** prepare_builder_image(), with the pre-deployment command. */
  private async prepareBuilderImage(firstTry: boolean): Promise<void> {
    const app = this.app;
    await this.checkForCancellation();
    const helperImage = `${this.config.helperImage}:${this.config.helperVersion}`;
    // Get user home directory
    this.state.home = (await this.instant(["echo $HOME"])) ?? "";
    const home = this.state.home;
    await this.instant([`mkdir -p ${home}/.docker/buildx`]);
    // dockerConfigPath(): the config of the SSH user, then — for a non-root user (DP-155) — root's.
    this.state.dockerConfigPath = null;
    for (const configPath of [`${home}/.docker/config.json`, ...(this.sudoUser !== null ? ["/root/.docker/config.json"] : [])]) {
      if ((await this.instant([`test -f ${configPath} && echo 'OK' || echo 'NOK'`])) === "OK") {
        this.state.dockerConfigPath = configPath;
        break;
      }
    }
    // Build secrets put user variables such as HOME or DOCKER_CONFIG into the helper environment. DOCKER_CONFIG
    // comes after them, so the Docker CLI keeps its plugins. Without build secrets the helper environment stays empty.
    const secretEnvFlags = await this.helperSecretEnvFlags();
    const envFlags = phpTrim(secretEnvFlags) !== "" ? `${secretEnvFlags} -e DOCKER_CONFIG=${HELPER_DOCKER_CONFIG}` : "";
    const buildxMetadataVolume = `-v ${home}/.docker/buildx:/root/.docker/buildx`;
    // hostCaBundleMount(): the helper trusts the same registries as the Docker daemon.
    const bundle = await this.instant([`for f in ${HOST_CA_BUNDLE_PATHS.join(" ")}; do if [ -f "$f" ]; then echo "$f"; break; fi; done`], false);
    // Unlike -v, --mount does not create a missing source as a directory on the server.
    const hostCaBundleVolume = bundle !== null && HOST_CA_BUNDLE_PATHS.includes(bundle) ? ` --mount type=bind,source=${bundle},target=${HELPER_HOST_CA_BUNDLE_PATH},readonly` : "";
    let runCommand: string;
    if (this.useBuildServer) {
      // DP-156: a build server pushes the image with the registry logins of its SSH user, outside any Docker network.
      if (this.state.dockerConfigPath === null) {
        throw deploymentException(`Docker config file (~/.docker/config.json) of the SSH user (${this.server.user ?? ""}) not found on the build server (${this.server.name}). Log in to your registry under Server → Docker Registries on the build server.`);
      }
      runCommand = `docker run -d --name ${this.uuid} ${envFlags} --rm -v ${this.state.dockerConfigPath}:/root/.docker/config.json:ro ${buildxMetadataVolume}${hostCaBundleVolume} -v /var/run/docker.sock:/var/run/docker.sock ${helperImage}`;
    } else {
      // docker compose runs in this helper and reads seccomp profile files from the custom Docker options
      const seccompMounts = this.pr === 0 ? seccompProfileMountFlags(app.custom_docker_run_options) : "";
      const safeNetwork = escapeshellarg(this.network);
      runCommand =
        this.state.dockerConfigPath !== null
          ? `docker run -d --network ${safeNetwork} --name ${this.uuid} ${envFlags} --rm -v ${this.state.dockerConfigPath}:/root/.docker/config.json:ro ${buildxMetadataVolume}${hostCaBundleVolume} -v /var/run/docker.sock:/var/run/docker.sock ${seccompMounts} ${helperImage}`
          : `docker run -d --network ${safeNetwork} --name ${this.uuid} ${envFlags} --rm ${buildxMetadataVolume}${hostCaBundleVolume} -v /var/run/docker.sock:/var/run/docker.sock ${seccompMounts} ${helperImage}`;
    }
    if (firstTry) await this.log(`Preparing container with helper image: ${helperImage}`);
    else await this.log("Preparing container with helper image with updated envs.");

    // "docker stop" returns before the --rm auto-removal frees the name, so the "docker run" below can conflict with it.
    await this.removeContainerWithTimeout(this.uuid);
    const commands: Command[] = [{ command: runCommand, hidden: true, ...(phpTrim(secretEnvFlags) !== "" ? { skipCommandLog: true } : {}) }];
    // git and curl use OpenSSL, which reads only the helper bundle
    if (hostCaBundleVolume !== "") commands.push({ command: executeInDocker(this.uuid, `cat ${HELPER_HOST_CA_BUNDLE_PATH} >> ${HELPER_CA_BUNDLE_PATH}`), hidden: true });
    commands.push({ command: executeInDocker(this.uuid, `mkdir -p ${this.basedir}`) });
    commands.push({ command: executeInDocker(this.uuid, gitSshSetupCommand(this.uuid, app.git_ssh_known_hosts)), hidden: true });
    await this.exec(...commands);
    await this.runPreDeploymentCommand();
  }

  /** removeContainerWithTimeout() */
  private async removeContainerWithTimeout(containerName: string): Promise<void> {
    const key = `container_remove_${containerName}`;
    await this.exec({ command: dockerRemoveCommandWithTimeout(containerName), hidden: true, ignoreErrors: true, save: key, append: false });
    if (!(this.state.saved[key] ?? "").includes(CONTAINER_REMOVE_TIMEOUT_MARKER)) return;
    await this.log(`Warning: Removing container ${containerName} timed out after 60 seconds. The deployment will continue and cleanup will be retried in 5 minutes.`, "stderr");
    await this.deps.effect({ type: "job", job: "RemoveContainerJob", serverId: this.server.id, container: containerName, delayMinutes: 5 });
  }

  /** resolveCommandContainer(): the one container, or the one named for an application with several. */
  private async resolveCommandContainer(containers: Container[], specified: string | null, commandType: string): Promise<Container | null> {
    if (containers.length === 0) return null;
    if (containers.length === 1) return containers[0]!;
    const available = containers.map((c) => (typeof c.Names === "string" ? c.Names : "")).join(", ");
    // Multi-container: require a container name to be specified
    if (specified === null || specified === "" || specified === "0") {
      await this.log(`${commandType} command: Multiple containers found but no container name specified. Available: ${available}`);
      return null;
    }
    // Multi-container: match by specified name prefix
    const prefix = `${specified}-${this.app.uuid}`;
    const match = containers.find((c) => typeof c.Names === "string" && c.Names.startsWith(prefix));
    if (match) return match;
    await this.log(`${commandType} command: Container '${specified}' not found. Available: ${available}`);
    return null;
  }

  /**
   * The command inside the container: the user's command is arbitrary shell input by design; the single quote
   * escaping keeps it inside `sh -c`, and line breaks become spaces.
   */
  private commandInContainer(containerName: string | null, command: string): string {
    if (containerName !== null && !CONTAINER_NAME_PATTERN.test(containerName)) throw runtimeException("Invalid container name: contains forbidden characters.");
    return `docker exec ${containerName ?? ""} sh -c '${command.replace(/\r\n|\r|\n/g, " ").split("'").join("'\\''")}'`;
  }

  /** run_pre_deployment_command() */
  private async runPreDeploymentCommand(): Promise<void> {
    const command = this.app.pre_deployment_command;
    if (command === null || command === "" || command === "0") return;
    const containers = await this.containers();
    if (containers.length === 0) {
      await this.log("Pre-deployment command: No running containers found. Skipping.");
      return;
    }
    await this.log("Executing pre-deployment command (see debug log for output/errors).");
    const container = await this.resolveCommandContainer(containers, this.app.pre_deployment_command_container, "Pre-deployment");
    if (container === null) throw deploymentException("Pre-deployment command: Could not find a valid container. Is the container name correct?");
    await this.exec({ command: this.commandInContainer(nameOf(container), command), hidden: true });
  }

  /** run_post_deployment_command() */
  private async runPostDeploymentCommand(): Promise<void> {
    const command = this.app.post_deployment_command;
    if (command === null || command === "" || command === "0") return;
    await this.log("----------------------------------------");
    await this.log("Executing post-deployment command (see debug log for output).");
    const containers = await this.containers();
    if (containers.length === 0) {
      await this.log("Post-deployment command: No running containers found. Skipping.");
      return;
    }
    const container = await this.resolveCommandContainer(containers, this.app.post_deployment_command_container, "Post-deployment");
    if (container === null) throw deploymentException("Post-deployment command: Could not find a valid container. Is the container name correct?");
    const exec = this.commandInContainer(nameOf(container), command);
    try {
      await this.exec({ command: exec, hidden: true, save: "post-deployment-command-output" });
    } catch {
      const output = this.state.saved["post-deployment-command-output"];
      if (output !== undefined && output !== "" && output !== "0") {
        await this.log("Post-deployment command failed.");
        await this.log(output, "stderr");
      }
    }
  }

  /** generate_compose_file(); a Docker image deployment, which builds nothing, writes its .env file right after. */
  async configure(): Promise<void> {
    if (this.pack === "dockercompose") {
      await this.composeDeploy();
      this.state.next = "post";
      return;
    }
    await this.generateComposeFile();
    if (this.pack === "dockerimage") {
      await this.saveRuntimeEnvironmentVariables();
      this.state.next = "deploy";
      return;
    }
    this.state.next = this.state.skipBuild ? "env" : "build";
  }


  // ── deploy_docker_compose_buildpack() (DP-136) ──

  /** The Compose columns as the job holds them: what the last parse left. */
  private composeColumns: { fqdn: string | null; docker_compose_raw: string | null; docker_compose: string | null; docker_compose_domains: string | null } = { fqdn: null, docker_compose_raw: null, docker_compose: null, docker_compose_domains: null };

  /**
   * DP-156: $this->docker_compose_location of a built image's deployment once write_deployment_configurations() wrote
   * the compose file to the application's folder: a preview's file has its pull request in its name.
   */
  private get deploymentComposeLocation(): string {
    return this.pr !== 0 ? `/docker-compose-pr-${this.pr}.yaml` : "/docker-compose.yaml";
  }

  /** $this->docker_compose_location */
  private get composeLocation(): string {
    return truthy(this.build.docker_compose_location) ? this.build.docker_compose_location : "/docker-compose.yaml";
  }

  private composeVariablesInput(columns: typeof this.composeColumns, variables: RuntimeVariable[]): ComposeVariablesInput {
    const app = this.app;
    return {
      uuid: app.uuid,
      name: app.name,
      // A preview's own domains.
      fqdn: this.pr !== 0 ? (this.state.preview?.fqdn ?? null) : columns.fqdn,
      docker_compose_raw: this.pullRequestCompose ?? columns.docker_compose_raw,
      docker_compose: columns.docker_compose,
      docker_compose_domains: this.pr !== 0 ? (this.state.preview?.dockerComposeDomains ?? null) : columns.docker_compose_domains,
      includeSourceCommit: Boolean(this.build.include_source_commit_in_build),
      includeCoolifyDefaultVariables: app.include_coolify_default_variables,
      commit: this.state.commit,
      projectName: app.project_name,
      environmentName: app.environment_name,
      serverIp: app.server_ip,
      variables,
    };
  }

  /** What the parser reads of the server and the names its labels are made of. */
  private composeParserContext(): ApplicationComposeContext {
    // DP-207: the parser reads the application's own server and network ($resource->destination), wherever it deploys.
    return { ...composeParserContextOf(this.ctx.primary?.application ?? this.app, this.deps.now()), ...(this.deps.composeMagicValue ? { magicValue: this.deps.composeMagicValue } : {}) };
  }

  /** Runs the parser over the application's rows; its exceptions as Coolify's. */
  private async composeRows<T>(fn: (store: ApplicationComposeStore) => T): Promise<T> {
    if (!this.deps.store.composeRows) throw deploymentException("Deploying a Docker Compose application is not available yet.");
    try {
      // DP-154: LocalFileVolume's created hook queues ServerStorageSaveJob for each mount a parse adds inside the
      // application's directory (not a host file).
      const workdir = `${APPLICATION_CONFIGURATION_DIR}/${this.app.uuid}`;
      let savedStorages = 0;
      const result = await this.deps.store.composeRows(this.app.id, (store) => {
        const before = new Set(store.fileVolumes().map((row) => row.id));
        const value = fn(store);
        savedStorages = store.fileVolumes().filter((row) => !before.has(row.id) && !row.is_host_file && row.fs_path !== null && !isOutsideResourceDirectory(row.fs_path, workdir)).length;
        this.composeColumns = { fqdn: store.application.fqdn, docker_compose_raw: store.application.docker_compose_raw, docker_compose: store.application.docker_compose, docker_compose_domains: store.application.docker_compose_domains };
        return value;
      });
      if (result === null) throw deploymentException("The application is gone.");
      // ServerStorageSaveJob: asked for; nothing receives it — the deployment writes each missing content file itself
      // before `docker compose up` (write_missing_content_files()), and Docker creates a missing directory.
      for (let i = 0; i < savedStorages; i++) await this.deps.effect({ type: "job", job: "ServerStorageSaveJob", serverId: this.app.server_id });
      return result.value;
    } catch (e) {
      if (e instanceof ApplicationComposeError) throw new PhpException({ phpClass: e.phpClass, message: e.message, code: 0 });
      if (e instanceof ComposeParserError) throw new PhpException({ phpClass: "Exception", message: e.message, code: 0 });
      if (e instanceof EnvFormatError) throw new PhpException({ phpClass: "InvalidArgumentException", message: e.message, code: 0 });
      throw e;
    }
  }

  /** The variables after the parse: read again, as each of Coolify's queries reads the rows (a preview's: deployedPreviewVariables()). */
  private async composeVariables(): Promise<RuntimeVariable[]> {
    if (this.pr === 0) return this.deps.store.deploymentVariables ? await this.deps.store.deploymentVariables(this.app) : this.variables;
    const preview = this.deps.store.deploymentVariables ? await this.deps.store.deploymentVariables(this.app, true) : (this.ctx.previewVariables ?? []);
    this.composeProductionVariables = this.deps.store.deploymentVariables ? await this.deps.store.deploymentVariables(this.app) : this.ctx.variables;
    this.composePreviewKeys = preview.map((v) => v.key);
    this.composeAllVariables = [...this.composeProductionVariables, ...preview];
    // A failed command's message hides the values of the variables the parses created (redact_sensitive_info() reads them).
    this.failureSecrets = logRedactionSecretsFor(this.composeAllVariables, this.ctx.application.redact_all_env_values_in_logs !== false);
    if (this.previewUsesProductionValues) return preview;
    const production = new Map(this.composeProductionVariables.map((v) => [v.key, v.value]));
    return preview.filter((v) => !(production.has(v.key) && production.get(v.key) === v.value));
  }
  /** DP-149: what a failed command's message of a Compose preview is redacted with. */
  private failureSecrets: LogRedactionSecrets | null = null;
  /** DP-149: a preview's production and preview variables after its parse. */
  private composeAllVariables: RuntimeVariable[] = [];
  /** DP-149: a preview's variables as generate_build_env_variables() reads them. */
  private composeBuildVariables: RuntimeVariable[] | null = null;
  /** DP-149: a preview's production variables and preview keys, read with its variables. */
  private composeProductionVariables: RuntimeVariable[] = [];
  private composePreviewKeys: string[] = [];

  /** DP-149: what a preview's Compose variables read besides its own: its service names, the stored keys, the production fallback. */
  private async previewComposeVariablesInput(variables: RuntimeVariable[], serviceNames: Array<[string, string]>): Promise<ComposeVariablesInput> {
    const production = this.composeProductionVariables;
    const fallback = this.previewUsesProductionValues && this.composePreviewKeys.length > 0 && variables.some((v) => isRuntimeScoped(v.key) && v.is_runtime);
    const previewKeys = new Set(this.composePreviewKeys);
    return {
      ...this.composeVariablesInput(this.composeColumns, variables),
      preview: {
        serviceNames,
        storedKeys: production.map((v) => v.key),
        fallback: fallback ? production.filter((v) => isRuntimeScoped(v.key) && v.is_runtime && !previewKeys.has(v.key) && !isGeneratedComposeVariable(v.key)) : [],
      },
    };
  }

  /**
   * Application::loadComposeFile(isInit: false), as loadComposeFileForDeployment() runs it: the repository read on the
   * server, its Compose file stored and parsed.
   */
  private async loadComposeFileForDeployment(): Promise<void> {
    if (this.usesPullRequestComposeFile) {
      await this.loadPullRequestComposeFile();
      return;
    }
    if (this.pr !== 0) {
      const reason = this.rawCompose
        ? "raw Compose deployments are on"
        : this.ctx.preview?.public_enabled
        ?"public PR deployments are on, and a pull request from a fork could add host mounts to it"
        : "Freeploy does not know that the branch of the pull request is in this repository. A pull request from a fork could add host mounts to it";
      await this.log(`This preview uses the Docker Compose file of the ${this.app.git_branch ?? ""} branch, because ${reason}.`);
    }
    const uuid = (this.deps.newUuid ?? newPublicId)();
    const branch = this.app.git_branch;
    let content: string;
    try {
      // DP-138: a GitHub App's token (asked of GitHub now, in this step) or the deploy key, for git on the server.
      const git = await composeServerGit(this.build, this.app.git_ssh_known_hosts, { ...this.ctx, oauthApp: this.oauthApp }, (credentials) => this.githubToken(credentials), (app) => this.oauthCloneToken(app));
      // DP-207: Application::loadComposeFile() reads on the application's own server ($this->destination->server), also
      // for a deployment on an additional server.
      content = await readComposeFile((commands, throwError) => (this.ctx.primary ? this.instantOnPrimary(commands, throwError) : this.instant(commands, throwError)), {
        uuid,
        ...git,
        branch,
        commit: this.build.git_commit_sha,
        baseDirectory: this.build.base_directory ?? "",
        dockerComposeLocation: this.composeLocation,
        isShallowCloneEnabled: Boolean(this.build.is_git_shallow_clone_enabled),
        isSubmodulesEnabled: Boolean(this.build.is_git_submodules_enabled),
      });
    } catch (e) {
      if (e instanceof ComposeReadError) throw runtimeException(e.message);
      throw e;
    }
    try {
      await this.composeRows((store) => loadApplicationComposeFile(store, this.composeParserContext(), content));
    } catch (e) {
      if (!(e instanceof PhpException) || e.failure.phpClass !== DEPLOYMENT_EXCEPTION) throw e;
      // stopComposeDeployment(): the log reads the message without the escaping an error toast needs.
      const reason = decodeHtml(e.failure.message);
      const message = `Deployment stopped: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;
      await this.log(message, "stderr");
      throw deploymentException(message, 0, e.failure, true);
    }
  }

  /**
   * DP-149, usesPullRequestComposeFile(): the branch of a pull request in the repository itself is as trusted as the base
   * branch, so its Compose file deploys. A fork, a public preview, or a preview added by hand use the base branch's.
   */
  private get usesPullRequestComposeFile(): boolean {
    return this.pr !== 0 && this.ctx.preview?.is_same_repository === true && !this.ctx.preview.public_enabled && !this.build.is_raw_compose_deployment_enabled;
  }

  /** The Compose file of the pull request's checkout, for this deployment only (loadPullRequestComposeFile()). */
  private pullRequestCompose: string | null = null;

  /** stopComposeDeployment() */
  private async stopComposeDeployment(reason: string): Promise<never> {
    const message = `Deployment stopped: ${reason}`;
    await this.log(message, "stderr");
    throw deploymentException(message, 0, undefined, true);
  }

  /** loadPullRequestComposeFile(): the file read from the checkout in the helper, checked, and kept for this deployment. */
  private async loadPullRequestComposeFile(): Promise<void> {
    const displayPath = `${phpRtrim(this.build.base_directory ?? "", "/")}${this.composeLocation}`;
    delete this.state.saved.pull_request_compose_file;
    await this.exec({ command: executeInDocker(this.uuid, pullRequestComposeFileReadCommand(`${this.workdir}${this.composeLocation}`, this.basedir)), hidden: true, save: "pull_request_compose_file" });
    const compose = phpTrim(this.state.saved.pull_request_compose_file ?? "");
    let problem: string | null =
      compose === ""
        ? "is empty. Check that the file in the pull request has content."
        : compose === "__COOLIFY_COMPOSE_NOT_FOUND__"
          ? "does not exist. Check if you used the right extension (.yaml or .yml) in the compose file name."
          : compose === "__COOLIFY_COMPOSE_SYMLINK__"
            ? "is a symbolic link. Freeploy reads only regular files from the repository. Commit the file itself instead of a link to it."
            : compose === COMPOSE_TOO_LARGE_MARKER
              ? "exceeds the 5 MiB size limit."
              : null;
    if (problem === null) {
      try {
        validateDockerComposeForInjection(compose);
      } catch (e) {
        problem = `is not safe to use, so Freeploy did not load it. ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (problem !== null) await this.stopComposeDeployment(`the Docker Compose file at ${displayPath} (pull request #${this.pr}) ${problem}`);
    this.pullRequestCompose = compose;
    await this.log(`Using the Docker Compose file at ${displayPath} of pull request #${this.pr}.`);
  }

  /**
   * $this->application->parse(pull_request_id, preview_id, commit): a preview's parse, with the pull request's Compose
   * file in place of the application's while it runs (Coolify sets it on the model and does not save it).
   */
  private previewParse(store: ApplicationComposeStore): ReturnType<typeof parseApplicationCompose> & { preview: ApplicationComposePreview } {
    const preview = this.composePreview(this.ctx.preview!);
    const raw = store.application.docker_compose_raw;
    if (this.pullRequestCompose !== null) store.application.docker_compose_raw = this.pullRequestCompose;
    try {
      const result = parseApplicationCompose(store, this.composeParserContext(), {
        commit: this.state.commit,
        pullRequestId: this.pr,
        preview,
        publicPullRequests: Boolean(this.ctx.preview?.public_enabled),
        usesPullRequestComposeFile: this.pullRequestCompose !== null,
        previewUrlTemplate: this.ctx.preview?.url_template ?? null,
        newPublicId,
      });
      return { ...result, preview };
    } finally {
      store.application.docker_compose_raw = raw;
    }
  }

  /** deploy_docker_compose_buildpack(), from generate_build_env_variables() to the started services. */
  private async composeDeploy(): Promise<void> {
    const app = this.app;
    // generate_build_env_variables() reads the Compose columns as they are before this deployment reads the file again.
    await this.composeRows(() => undefined);
    // DP-149: a preview reads its preview variables as they are now (the constructor's pull request parse adds some).
    if (this.pr !== 0) this.composeBuildVariables = await this.composeVariables();
    await this.generateBuildEnvVariables();
    await this.loadComposeFileForDeployment();
    // DP-219: imageScan()->forgetStaleComposeImageOverrides(): the file from Git decides which security updates still apply.
    await this.imageScan?.forgetStaleComposeImageOverrides();
    const { yaml: generated, composeFile, buildEnvironment, input, fingerprint } = this.rawCompose ? await this.rawComposeFile() : await this.parsedComposeFile();
    // $this->generated_docker_compose: the gate may write it again (DP-219).
    let yaml = generated;
    await this.syncPreservedStorageTypesWithRepository();
    this.state.composeGenerated = true;
    await this.exec(
      { command: `docker exec ${this.uuid} rm -f ${this.workdir}${this.composeLocation}`, hidden: true },
      { command: `docker exec -i ${this.uuid} tee ${this.workdir}${this.composeLocation} > /dev/null`, input: yaml, hidden: true },
    );

    if (composeFile !== null && (await this.canReuseComposeImages(composeFile, fingerprint))) {
      this.state.skipBuild = true;
    } else {
      // A restart keeps the cache on to reuse the images, so set it again for the build.
      this.state.forceRebuild = this.state.forceRebuild || Boolean(this.build.disable_build_cache);
      await this.buildComposeImages(composeFile, buildEnvironment, input, yaml);
    }
    // DP-149: from here on a preview's log also hides the values of the variables its parses created.
    if (this.pr !== 0) this.secrets = logRedactionSecretsFor(this.composeAllVariables, this.ctx.application.redact_all_env_values_in_logs !== false);
    // save_runtime_environment_variables(): after the build, with every runtime variable.
    await this.saveComposeRuntimeEnvironmentVariables(input);
    await this.pullComposeImages(yaml);
    // DP-219: imageScan()->applyComposeStartPins(), then checkComposeGate() — every image gated before the running
    // containers stop; the file it may write again (pull_policy never for the checked images) is the one that starts.
    const gate = this.imageScan;
    if (gate !== null) {
      await gate.applyComposeStartPins();
      gate.composePath = `${this.workdir}${this.composeLocation}`;
      yaml = await gate.checkComposeGate(yaml);
    }

    // startDeployPhase()
    await this.deps.store.markDeployStarted(this.id);
    await this.checkForCancellation();
    await this.stopRunningContainer(true);
    await this.log("Starting new application.");
    const networkId = this.pr !== 0 ? `${app.uuid}-${this.pr}` : app.uuid;
    // DP-182: on a Swarm server Coolify leaves the network step out (its `// TODO`) and starts the services as they are.
    if (!this.swarm) {
      await this.exec(
        { command: `docker network inspect '${networkId}' >/dev/null 2>&1 || docker network create --attachable '${networkId}' >/dev/null || true`, hidden: true, ignoreErrors: true },
        { command: `docker network connect ${networkId} coolify-proxy >/dev/null 2>&1 || true`, hidden: true, ignoreErrors: true },
      );
    }
    await this.startComposeServices(yaml);
    await this.log("New container started.");
  }

  /** DP-204, is_raw_compose_deployment_enabled: the Compose file is deployed as written. */
  private get rawCompose(): boolean {
    return Boolean(this.build.is_raw_compose_deployment_enabled);
  }

  /** DP-206: $this->dockerSecretsSupported && ! empty($this->build_secrets). */
  private get hasComposeBuildSecrets(): boolean {
    return this.state.secretsSupported && this.buildSecrets !== "" && this.buildSecrets !== "0";
  }

  /**
   * DP-206, add_build_secrets_to_compose(): each built service's build gets every build-time variable as a secret and
   * the secrets' hash as a build argument (Docker ignores secret values for the build cache); the file's top-level
   * secrets take them from the environment.
   */
  private async addBuildSecretsToCompose(composeFile: PhpArray): Promise<{ compose: PhpArray; secrets: { keys: string[]; hash: string } | null }> {
    const variables = await this.guard(() => this.buildVariables());
    if (variables.length === 0) return { compose: composeFile, secrets: null };
    const keys = await this.guard(() => variables.map(([key]) => validatedBuildtimeKey(key, "the Compose build secret environment")));
    const hash = await secretsHash(this.hashKey, await this.guard(() => this.withRawBuildSecretValues(variables)));
    const compose = this.withComposeBuildSecrets(composeFile, keys, hash);
    await this.log("Added build secrets configuration to docker-compose file (using environment variables).");
    return { compose, secrets: { keys, hash } };
  }

  /** DP-206: the Compose file of add_build_secrets_to_compose(), for the secrets' names and hash. */
  private withComposeBuildSecrets(composeFile: PhpArray, keys: string[], hash: string): PhpArray {
    const out = deepClone(composeFile) as PhpArray;
    const services = out.get("services");
    for (const [, service] of services instanceof PhpArray ? services.entries() : []) {
      const given = service instanceof PhpArray ? service.get("build") : undefined;
      if (!(service instanceof PhpArray) || given === undefined || given === null) continue;
      const build = typeof given === "string" ? PhpArray.from<PhpValue>([["context", given]]) : given;
      if (!(build instanceof PhpArray)) continue;
      const current = build.get("secrets");
      const secrets = current instanceof PhpArray ? current : new PhpArray();
      for (const key of keys) if (!secrets.values().some((secret) => secret === key)) secrets.push(key);
      build.set("secrets", secrets);
      const args = build.get("args");
      if (args instanceof PhpArray && args.size > 0 && args.isList()) args.push(`COOLIFY_BUILD_SECRETS_HASH=${hash}`);
      else {
        const map = args instanceof PhpArray ? args : new PhpArray();
        map.set("COOLIFY_BUILD_SECRETS_HASH", hash);
        build.set("args", map);
      }
      service.set("build", build);
    }
    const existing = out.get("secrets");
    const topLevel = existing instanceof PhpArray ? existing : new PhpArray();
    for (const key of keys) topLevel.set(key, PhpArray.from<PhpValue>([["environment", key]]));
    out.set("secrets", topLevel);
    return out;
  }

  /** DP-205, $this->docker_compose_custom_start_command: with the project directory (the application's folder when preserved). */
  private get customStartCommand(): string | null {
    const command = this.build.docker_compose_custom_start_command;
    return truthy(command) ? withProjectDirectory(command, this.preserveRepository ? this.configurationDir : this.workdir) : null;
  }

  /** DP-205, $this->docker_compose_custom_build_command: with the project directory of the checkout. */
  private get customBuildCommand(): string | null {
    const command = this.build.docker_compose_custom_build_command;
    return truthy(command) ? withProjectDirectory(command, this.workdir) : null;
  }

  /**
   * DP-204: Application::oldRawParser() of the stored file — Coolify's labels added; on the server (`serverCommands`), the
   * directory of each bind mount made, with instant_remote_process($commands, $server, false), also when there is none.
   */
  private async oldRawParser(serverCommands: boolean): Promise<string> {
    const raw = await this.composeRows((store) => store.application.docker_compose_raw);
    let parsed: { yaml: string; commands: string[] };
    try {
      parsed = oldRawParser(raw, this.applicationWorkdir, this.app.uuid);
    } catch (e) {
      if (e instanceof RawComposeError) throw new PhpException({ phpClass: e.phpClass, message: e.message, code: 0 });
      if (e instanceof ComposeParserError) throw new PhpException({ phpClass: "Exception", message: e.message, code: 0 });
      throw e;
    }
    // DP-207: on $this->destination->server — the application's own server, also for a deployment on an additional one.
    if (serverCommands) await (this.ctx.primary ? this.instantOnPrimary(parsed.commands, false) : this.instant(parsed.commands, false));
    return parsed.yaml;
  }

  /** DP-204: deploy_docker_compose_buildpack()'s raw branch — the file as written; no parse, env files or fingerprint. */
  private async rawComposeFile(): Promise<{ yaml: string; composeFile: PhpArray | null; buildEnvironment: string[] | null; input: ComposeVariablesInput; fingerprint: string }> {
    const yaml = await this.oldRawParser(true);
    // DP-206: Freeploy does not add the secrets to a file it deploys as written.
    if (this.hasComposeBuildSecrets) await this.log("Build secrets are configured. Ensure your docker-compose file includes build.secrets configuration for services that need them.");
    const variables = await this.composeVariables();
    const serviceNames = this.pr === 0 ? [] : await this.composeRows((store) => previewComposeServiceNameVariables({ ...store.application, docker_compose_raw: yaml }, store.settings, this.pr));
    const input = this.pr === 0 ? this.composeVariablesInput(this.composeColumns, variables) : await this.previewComposeVariablesInput(variables, serviceNames);
    this.state.compose = { envFiles: [], fingerprint: "", raw: true };
    // The SERVICE_NAME_* variables come from the raw file (the application's docker_compose_raw, as the parser left it).
    return { yaml, composeFile: null, buildEnvironment: null, input: { ...input, docker_compose_raw: yaml, docker_compose: yaml }, fingerprint: "" };
  }

  /** parseComposeFileForDeployment(), withRepositoryEnvFiles() and the build fingerprint: the Compose file Freeploy writes. */
  private async parsedComposeFile(): Promise<{ yaml: string; composeFile: PhpArray | null; buildEnvironment: string[] | null; input: ComposeVariablesInput; fingerprint: string }> {
    const app = this.app;
    // parseComposeFileForDeployment()
    const parsed = await this.composeRows((store) => {
      if (this.pr !== 0) {
        // DP-149: the preview's parse; the preview's warnings read its Compose file and its preview variables.
        const result = this.previewParse(store);
        const raw = this.pullRequestCompose ?? store.application.docker_compose_raw;
        const sharedNetworkWarnings = previewSharedNetworkHostnameWarnings({ ...store.application, docker_compose_raw: raw }, store.settings, store.environmentVariables().filter((row) => row.is_preview));
        const serviceNames = previewComposeServiceNameVariables({ ...store.application, docker_compose_raw: raw }, store.settings, this.pr);
        return { compose: result.compose, warnings: result.warnings, preview: result.preview, sharedNetworkWarnings, serviceNames };
      }
      const result = parseApplicationCompose(store, this.composeParserContext(), { commit: this.state.commit });
      return { compose: result.compose, warnings: result.warnings, preview: null, sharedNetworkWarnings: [] as string[], serviceNames: null };
    });
    const services = parsed.compose.get("services");
    if (!(services instanceof PhpArray) || services.size === 0) {
      throw deploymentException(`The Docker Compose file has no services, or Freeploy could not parse it. Check that ${this.build.docker_compose_location ?? ""} is valid YAML and has a services section.`);
    }
    // ServerFilesFromServerJob: asked for; nothing receives it yet (the file storages are not read back from the server).
    if (this.pr === 0) await this.deps.effect({ type: "job", job: "ServerFilesFromServerJob", serverId: app.server_id });
    for (const warning of parsed.warnings) await this.log(`Warning: ${warning}`, "stderr");
    for (const warning of parsed.sharedNetworkWarnings) await this.log(`Warning: ${warning}`, "stderr");
    if (parsed.preview && this.ctx.preview && (parsed.preview.fqdn !== this.state.preview?.fqdn || JSON.stringify(parsed.preview.domain_port_overrides) !== JSON.stringify(this.state.preview?.domainPortOverrides ?? null))) {
      // The parse generated the domains of a preview that had none: the preview's save.
      this.state.preview = { fqdn: parsed.preview.fqdn, domainPortOverrides: parsed.preview.domain_port_overrides, dockerComposeDomains: parsed.preview.docker_compose_domains };
      await this.deps.store.updatePreview?.(this.ctx.preview.id, { fqdn: parsed.preview.fqdn, domain_port_overrides: parsed.preview.domain_port_overrides });
    }
    const variables = await this.composeVariables();
    const input = this.pr === 0 ? this.composeVariablesInput(this.composeColumns, variables) : await this.previewComposeVariablesInput(variables, parsed.serviceNames ?? []);

    // withRepositoryEnvFiles()
    const composeDirectory = composeDirectoryOf(this.composeLocation);
    const candidates = repositoryEnvFileCandidates(parsed.compose, composeDirectory);
    let existing: string[] = [];
    if (candidates.length > 0) {
      delete this.state.saved.repository_env_files;
      await this.exec({ command: executeInDocker(this.uuid, existingRepositoryFilesCommand(this.workdir, candidates)), hidden: true, ignoreErrors: true, save: "repository_env_files" });
      existing = phpTrim(this.state.saved.repository_env_files ?? "")
        .split("\n")
        .map((line) => phpTrim(line))
        .filter((line) => line !== "" && line !== "0");
    }
    const withEnvFiles = withRepositoryEnvFiles(parsed.compose, composeDirectory, existing);
    for (const warning of withEnvFiles.warnings) await this.log(warning, "stderr");
    // DP-206: add_build_secrets_to_compose(), with BuildKit's secrets.
    let secrets: { keys: string[]; hash: string } | null = null;
    if (this.hasComposeBuildSecrets) ({ compose: withEnvFiles.compose, secrets } = await this.addBuildSecretsToCompose(withEnvFiles.compose));

    const buildEnvironment = await this.guard(() => composeBuildtimeEnvironmentVariables(input));
    const fingerprint = await composeBuildFingerprint(this.buildFingerprintSettings(), buildEnvironment, this.state.coolifyVariables);
    const composeFile = withBuildFingerprint(withEnvFiles.compose, fingerprint);
    const yaml = dumpYaml(composeFile, 10, 4);
    this.state.compose = { envFiles: existing, fingerprint, ...(this.pr !== 0 ? { pullRequestCompose: this.pullRequestCompose } : {}), ...(secrets ? { secrets } : {}) };
    return { yaml, composeFile, buildEnvironment, input, fingerprint };
  }

  /** The build columns the fingerprint covers: a change of any of them builds the images again. */
  private buildFingerprintSettings(): Record<string, unknown> {
    const b = this.build;
    return {
      git_repository: b.git_repository,
      git_branch: this.app.git_branch,
      git_commit_sha: b.git_commit_sha,
      source_id: b.source_id,
      source_type: b.source_type,
      private_key_id: b.private_key_id,
      build_pack: this.app.build_pack,
      base_directory: b.base_directory,
      docker_compose_location: b.docker_compose_location ?? null,
      docker_compose_raw: this.composeColumns.docker_compose_raw,
      docker_compose_custom_build_command: b.docker_compose_custom_build_command ?? null,
      is_git_submodules_enabled: b.is_git_submodules_enabled,
      is_git_lfs_enabled: b.is_git_lfs_enabled,
      is_git_shallow_clone_enabled: b.is_git_shallow_clone_enabled,
      is_env_sorting_enabled: this.app.is_env_sorting_enabled,
      use_build_secrets: this.app.use_build_secrets,
      inject_build_args_to_dockerfile: b.inject_build_args_to_dockerfile,
      include_source_commit_in_build: b.include_source_commit_in_build,
      include_network_hosts_in_build: this.app.include_network_hosts_in_build,
      disable_build_cache: b.disable_build_cache,
    };
  }

  /** can_reuse_docker_compose_images() */
  private async canReuseComposeImages(composeFile: PhpArray, fingerprint: string): Promise<boolean> {
    const commit = this.state.commit;
    if (this.state.forceRebuild || this.pr !== 0 || this.customBuildCommand !== null || fingerprint === "" || phpTrim(commit) === "" || commit === "HEAD") return false;
    const images = reusableComposeImages(composeFile, this.app.uuid, commit);
    if (images === null) return false;
    const format = escapeshellarg('{{ index .Config.Labels "coolify.build-fingerprint" }}');
    delete this.state.saved.compose_image_fingerprints;
    await this.exec({ command: `docker image inspect --format ${format} ${images.map((image) => escapeshellarg(image)).join(" ")} 2>/dev/null`, hidden: true, ignoreErrors: true, save: "compose_image_fingerprints" });
    const fingerprints = phpTrim(this.state.saved.compose_image_fingerprints ?? "")
      .split("\n")
      .map((line) => phpTrim(line));
    if (fingerprints.length !== images.length || fingerprints.some((found) => found !== fingerprint)) return false;
    await this.log("Images found with the same Git Commit SHA and build inputs. Build step skipped.");
    return true;
  }

  /** build_docker_compose_images() */
  private async buildComposeImages(composeFile: PhpArray | null, given: string[] | null, input: ComposeVariablesInput, yaml: string): Promise<void> {
    // DP-204: a raw Compose file is a string to Coolify's job here: no services to check or Dockerfiles to change, and
    // the build-time variables made now; only the interpolation parses it.
    const services = composeFile ?? PhpArray.from<PhpValue>([["services", new PhpArray()]]);
    // A custom build command with its own project directory resolves the contexts from there.
    const outside = (this.build.docker_compose_custom_build_command ?? "").includes("--project-directory") ? null : composeBuildContextOutsideMessage(services, this.build.base_directory, this.composeLocation);
    if (outside !== null) throw deploymentException(outside);
    await this.modifyDockerfilesForCompose(services, input);
    await this.log("Pulling & building required images.");
    const buildEnvironment = given ?? (await this.guard(() => composeBuildtimeEnvironmentVariables(input)));
    const interpolated = composeFile ?? this.parsedYaml(yaml);
    const interpolation = await this.guard(() => composeBuildInterpolationLines(interpolated, buildEnvironment, () => composeRuntimeEnvironmentVariables(input)));
    await this.saveComposeBuildtimeEnvironmentVariables([...buildEnvironment, ...interpolation]);
    const custom = this.customBuildCommand;
    if (custom !== null) {
      // DP-205: the application's build command, with -f and --env-file unless it has them, run in the checkout.
      let build = injectDockerComposeFlags(custom, `${this.workdir}${this.composeLocation}`, BUILD_TIME_ENV_PATH);
      if (this.state.buildkit) build = `DOCKER_BUILDKIT=1 ${build}`;
      if (!this.app.use_build_secrets && this.buildArgs.length > 0) {
        const original = build;
        build = injectDockerComposeBuildArgs(build, this.buildArgs.join(" "));
        if (build !== original) await this.log("Adding build arguments to custom Docker Compose build command.");
      }
      if (this.state.forceRebuild && !/(?:^|\s)--no-cache(?=[\s=]|$)/.test(build)) build = injectDockerComposeBuildArgs(build, "--no-cache");
      await this.exec({ command: executeInDocker(this.uuid, `cd ${this.basedir} && ${build}`), hidden: true });
      return;
    }
    let command = `${this.state.coolifyVariables ?? ""} docker compose`;
    if (this.state.buildkit) command = `DOCKER_BUILDKIT=1 ${command}`;
    // The build-time .env file from /artifacts, outside the Docker context, so it never ends up in an image.
    command += ` --env-file ${BUILD_TIME_ENV_PATH}`;
    command += ` --project-name ${this.composeProject} --project-directory ${this.workdir} -f ${this.workdir}${this.composeLocation} build --pull${this.state.forceRebuild ? " --no-cache" : ""}`;
    if (!this.app.use_build_secrets && this.buildArgs.length > 0) {
      command += ` ${this.buildArgs.join(" ")}`;
      await this.log("Adding build arguments to Docker Compose build command.");
    }
    await this.exec({ command: executeInDocker(this.uuid, command), hidden: true });
  }

  /** save_buildtime_environment_variables() with the lines a Compose build reads. */
  private async saveComposeBuildtimeEnvironmentVariables(lines: string[]): Promise<void> {
    const { launcher, files } = buildtimeEnvironmentFiles(lines);
    this.state.useLauncher = launcher;
    const write = (path: string, contents: string): Command => ({ command: executeInDocker(this.uuid, `echo '${base64Encode(contents)}' | base64 -d | tee ${path} > /dev/null`), skipCommandLog: true });
    if (!launcher) {
      if (lines.length > 0) {
        await this.log("Creating build-time .env file in /artifacts (outside Docker context).", "stdout", true);
        await this.exec(write(BUILD_TIME_ENV_PATH, lines.join("\n")));
      } else {
        await this.log("Creating empty build-time .env file in /artifacts (no build-time variables defined).", "stdout", true);
        await this.exec({ command: executeInDocker(this.uuid, `touch ${BUILD_TIME_ENV_PATH}`) });
      }
      return;
    }
    await this.log("Creating build-time environment files in /artifacts (outside Docker context).", "stdout", true);
    for (const [path, contents] of files) await this.exec(write(path, contents));
    await this.exec({ command: executeInDocker(this.uuid, `chmod 700 ${BUILD_TIME_ENV_LAUNCHER_PATH}`) });
  }

  /** modify_dockerfiles_for_compose(): an ARG for every build argument after each FROM of each service's Dockerfile. */
  private async modifyDockerfilesForCompose(composeFile: PhpArray, input: ComposeVariablesInput): Promise<void> {
    if (this.build.inject_build_args_to_dockerfile === false) {
      await this.log("Skipping Docker Compose Dockerfile ARG injection (disabled in settings).", "stdout", true);
      return;
    }
    const variables = await this.guard(() => composeEnvArgs(input));
    if (variables.length === 0) {
      await this.log("No build-time variables to add to Dockerfiles.");
      return;
    }
    for (const [serviceName, service] of (composeFile.get("services") as PhpArray).entries()) {
      if (!(service instanceof PhpArray) || !service.has("build")) continue;
      const build = service.get("build") ?? null;
      const dockerfilePath = resolveComposeDockerfilePath(build);
      if (dockerfilePath === null) {
        await this.log(composeArgInjectionSkippedMessage(String(serviceName), build, variables.map(([key]) => key)));
        continue;
      }
      // Compose resolves relative paths from the project directory (the workdir).
      const fullPath = escapeshellarg(dockerfilePath.startsWith("/") ? dockerfilePath : `${this.workdir}/${dockerfilePath}`);
      const checkKey = `dockerfile_check_${String(serviceName)}`;
      delete this.state.saved[checkKey];
      await this.exec({ command: executeInDocker(this.uuid, `resolved_path=$(realpath ${fullPath} 2>/dev/null) && test -f "$resolved_path" && printf '%s' "$resolved_path" || true`), hidden: true, save: checkKey });
      const resolved = phpTrim(this.state.saved[checkKey] ?? "");
      if (!resolved.startsWith(`${this.basedir}/`)) {
        await this.log(`Dockerfile not found for service ${String(serviceName)} at ${dockerfilePath}, skipping ARG injection.`);
        continue;
      }
      const resolvedPath = escapeshellarg(resolved);
      const contentKey = `dockerfile_content_${String(serviceName)}`;
      delete this.state.saved[contentKey];
      await this.exec({ command: executeInDocker(this.uuid, `cat ${resolvedPath}`), hidden: true, save: contentKey });
      const content = this.state.saved[contentKey];
      if (content === undefined || content === "" || content === "0") continue;
      const lines = phpTrim(content).split("\n");
      const fromIndices = dockerfileInstructions(lines)
        .filter((instruction) => instruction.keyword === "FROM")
        .map((instruction) => instruction.end);
      if (fromIndices.length === 0) {
        await this.log(`No FROM instruction found in Dockerfile for service ${String(serviceName)}, skipping.`);
        continue;
      }
      const args = await this.guard(() => variables.map(([key]) => `ARG ${validatedBuildtimeKey(key, "the generated Dockerfile")}`));
      let totalAdded = 0;
      let offset = 0;
      fromIndices.forEach((fromIndex, stageIndex) => {
        const adjusted = fromIndex + offset;
        const stageStart = adjusted + 1;
        const next = fromIndices[stageIndex + 1];
        const stageEnd = next !== undefined ? next + offset : lines.length;
        const existingArgs: string[] = [];
        for (let i = stageStart; i < stageEnd; i++) {
          const line = lines[i];
          if (line === undefined || line === "" || line === "0" || !phpTrim(line).startsWith("ARG")) break;
          const parts = phpTrim(line).split(" ");
          if (parts.length >= 2) existingArgs.push((parts.slice(1).join(" ").split("=", 1)[0]) ?? "");
        }
        const toAdd = args.filter((arg) => !existingArgs.includes(phpTrim(arg.slice("ARG ".length))));
        if (toAdd.length > 0) {
          lines.splice(adjusted + 1, 0, ...toAdd);
          totalAdded += toAdd.length;
          offset += toAdd.length;
        }
      });
      if (totalAdded > 0) {
        await this.exec({ command: executeInDocker(this.uuid, `echo '${base64Encode(lines.join("\n"))}' | base64 -d | tee ${resolvedPath} > /dev/null`), hidden: true });
        const stageInfo = fromIndices.length > 1 ? ` (multi-stage build, added to ${fromIndices.length} stages)` : "";
        await this.log(`Added ${totalAdded} ARG declarations to Dockerfile for service ${String(serviceName)}${stageInfo}.`);
      } else {
        await this.log(`Service ${String(serviceName)}: All required ARG declarations already exist.`);
      }
      // DP-206: the secret mounts on the RUN lines of the service's Dockerfile.
      if (this.hasComposeBuildSecrets) {
        await this.modifyDockerfileForSecrets(resolvedPath);
        await this.log(`Modified Dockerfile for service ${String(serviceName)} to use build secrets.`);
      }
    }
  }

  /** save_runtime_environment_variables() of a Compose application: the .env file in the workdir and in the application's folder. */
  private async saveComposeRuntimeEnvironmentVariables(input: ComposeVariablesInput): Promise<void> {
    let lines: string[];
    try {
      lines = composeRuntimeEnvironmentVariables(input);
    } catch (e) {
      if (e instanceof RuntimeEnvError) throw deploymentException(e.message, 0, undefined, e.alreadyLogged);
      throw e;
    }
    if (lines.length === 0) {
      await this.log("Creating empty .env file (no environment variables defined).");
      await this.exec({ command: executeInDocker(this.uuid, `rm -f ${this.workdir}/.env && touch ${this.workdir}/.env`) });
      await this.exec({ command: `rm -f ${this.configurationDir}/.env`, hidden: true }, { command: `touch ${this.configurationDir}/.env` });
      return;
    }
    const encoded = base64Encode(lines.join("\n"));
    await this.log("Creating .env file with runtime variables for container.", "stdout", true);
    await this.exec({ command: executeInDocker(this.uuid, `rm -f ${this.workdir}/.env && echo '${encoded}' | base64 -d | tee ${this.workdir}/.env > /dev/null`), skipCommandLog: true });
    await this.exec({ command: `rm -f ${this.configurationDir}/.env`, hidden: true }, { command: `echo '${encoded}' | base64 -d | tee ${this.configurationDir}/.env > /dev/null`, skipCommandLog: true });
  }

  /** parseDockerComposeYaml() of a written file; one that does not parse is an empty one. */
  private parsedYaml(yaml: string): PhpArray {
    try {
      const parsed = parseDockerComposeYaml(yaml);
      return parsed instanceof PhpArray ? parsed : new PhpArray();
    } catch {
      return new PhpArray();
    }
  }

  /** pull_docker_compose_images(): the registry images, before the running services stop. */
  private async pullComposeImages(yaml: string): Promise<void> {
    // DP-205: a Docker Compose application never builds on a build server (supportsBuildServer()).
    if (this.customBuildCommand !== null) {
      await this.log("Skipping the image pull before stopping the current deployment, because the custom build command can build images outside of Docker Compose.");
      return;
    }
    let compose: unknown = null;
    try {
      compose = parseDockerComposeYaml(yaml);
    } catch {
      compose = null;
    }
    const services = registryImageComposeServices(compose instanceof PhpArray ? compose : new PhpArray());
    if (services.length === 0) return;
    await this.log("Pulling image-based services before stopping the current deployment.");
    const quoted = services.map((service) => escapeshellarg(service)).join(" ");
    const workdir = this.workdir;
    await this.exec({ command: executeInDocker(this.uuid, this.withoutHelperSecrets(`${this.state.coolifyVariables ?? ""} docker compose --env-file ${workdir}/.env --project-name ${this.composeProject} --project-directory ${workdir} -f ${workdir}${this.composeLocation} pull --ignore-buildable ${quoted}`)), hidden: true });
  }

  /** start_docker_compose_services(): the containers that would keep a deleted volume removed, then `up -d`. */
  private async startComposeServices(yaml: string): Promise<void> {
    // DP-154: write_missing_content_files(), with the file storages the parses left (a `content:` mount makes one).
    await this.writeMissingContentFiles(await this.composeContentFiles());
    // remove_containers_with_removed_volumes()
    delete this.state.saved.compose_project_mounts;
    await this.exec({ command: composeProjectMountsCommand(this.app.uuid), hidden: true, ignoreErrors: true, save: "compose_project_mounts", append: false });
    let services: unknown = null;
    try {
      services = parseDockerComposeYaml(yaml) instanceof PhpArray ? (parseDockerComposeYaml(yaml) as PhpArray).get("services") : null;
    } catch {
      services = null;
    }
    const storageNames = this.ctx.persistentStorages.map((storage) => storage.name);
    for (const [containerName, volumeName] of composeContainersWithRemovedVolumes(this.state.saved.compose_project_mounts ?? "", services instanceof PhpArray ? services : new PhpArray(), this.app.uuid, storageNames)) {
      await this.log(`Removing container ${containerName}, so that it does not keep the deleted volume ${volumeName}.`);
      // Without --time, Docker waits the stop_grace_period of the Compose file, as Compose does.
      await this.exec({ command: `docker stop ${escapeshellarg(containerName)}`, hidden: true, ignoreErrors: true });
      await this.removeContainerWithTimeout(containerName);
    }
    const dir = this.configurationDir;
    const customStart = this.customStartCommand;
    if (customStart !== null) {
      // DP-205: the application's start command, with -f and --env-file unless it has them. A raw Compose file and the
      // checkout start in the helper; a preserved repository on the server from the application's folder.
      const onServer = this.preserveRepository && !this.rawCompose;
      const path = this.rawCompose || this.preserveRepository ? dir : this.workdir;
      const start = injectDockerComposeFlags(customStart, `${path}${this.composeLocation}`, `${path}/.env`);
      await this.writeDeploymentConfigurations(yaml);
      if (onServer) {
        // A non-root SSH user cannot cd into the application's folder: as one `sh -c` script, sudo runs the cd and the command.
        const inFolder = `cd ${dir} && ${start}`;
        await this.exec({ command: this.sudoUser !== null ? `sh -c ${escapeshellarg(inFolder)}` : inFolder, hidden: false, type: "stdout", commandHidden: true });
      } else {
        await this.exec({ command: executeInDocker(this.uuid, this.withoutHelperSecrets(`cd ${this.rawCompose ? this.workdir : this.basedir} && ${start}`)), hidden: false, type: "stdout", commandHidden: true });
      }
      return;
    }
    if (this.rawCompose) {
      // DP-204: the file written to the application's folder, then `up` there on the server (the job's location is
      // /docker-compose.yaml from here on, also for a preview, whose file has its pull request in its name).
      await this.writeDeploymentConfigurations(yaml);
      const command = `${this.state.coolifyVariables ?? ""} docker compose --env-file ${dir}/.env --project-directory ${dir} -f ${dir}/docker-compose.yaml up -d`;
      await this.exec({ command, hidden: false, type: "stdout", commandHidden: true });
      return;
    }
    if (this.preserveRepository) {
      // DP-203: the services start on the server from the application's folder, after the checkout is copied there.
      const dir = this.configurationDir;
      const command = `${this.state.coolifyVariables ?? ""} docker compose --env-file ${dir}/.env --project-name ${this.composeProject} --project-directory ${dir} -f ${dir}${this.composeLocation} up -d`;
      await this.writeDeploymentConfigurations(this.pr !== 0 ? yaml : undefined);
      await this.exec({ command, hidden: false, type: "stdout", commandHidden: true });
      return;
    }
    const workdir = this.workdir;
    const command = `${this.state.coolifyVariables ?? ""} docker compose --env-file ${workdir}/.env --project-name ${this.composeProject} --project-directory ${workdir} -f ${workdir}${this.composeLocation} up -d`;
    await this.exec({ command: executeInDocker(this.uuid, this.withoutHelperSecrets(command)), hidden: false, type: "stdout", commandHidden: true });
    await this.writeDeploymentConfigurations(this.pr !== 0 ? yaml : undefined);
  }

  /**
   * The Compose file this deployment wrote, made again in a later step from the stored docker_compose (the parse with
   * the deployment's commit), the env files it kept and its fingerprint.
   */
  private async storedComposeYaml(): Promise<string> {
    const kept = this.state.compose;
    // DP-204: the raw file with Coolify's labels, made again from the stored file (no command on the server).
    if (kept?.raw) return this.oldRawParser(false);
    // DP-149: a preview's file is not stored: its pull request parse runs again (with the pull request's file, if it had one).
    if (this.pr !== 0) this.pullRequestCompose = kept?.pullRequestCompose ?? null;
    const stored = this.pr !== 0 ? dumpYaml(await this.composeRows((store) => this.previewParse(store).compose), 10, 2) : await this.composeRows((store) => store.application.docker_compose);
    let compose: unknown = null;
    try {
      compose = parseDockerComposeYaml(stored ?? "");
    } catch {
      compose = null;
    }
    const parsed = compose instanceof PhpArray ? compose : new PhpArray();
    const withEnvFiles = withRepositoryEnvFiles(parsed, composeDirectoryOf(this.composeLocation), kept?.envFiles ?? []).compose;
    const withSecrets = kept?.secrets ? this.withComposeBuildSecrets(withEnvFiles, kept.secrets.keys, kept.secrets.hash) : withEnvFiles;
    const yaml = dumpYaml(withBuildFingerprint(withSecrets, kept?.fingerprint ?? ""), 10, 4);
    // DP-219: the file as checkComposeGate() wrote it again ($this->generated_docker_compose).
    const scan = this.state.imageScan;
    return scan?.pullPolicyNever ? withPullPolicyNever(yaml, scan.checkedImages) : yaml;
  }

  /** create_workdir() */
  private async createWorkdir(): Promise<void> {
    if (this.useBuildServer) {
      // DP-156: the application's folder on the deployment server too, where its compose file goes.
      await this.onMainServer(() => this.exec({ command: `mkdir -p ${this.configurationDir}` }));
    }
    await this.exec({ command: executeInDocker(this.uuid, `mkdir -p ${this.workdir}`) }, { command: `mkdir -p ${this.configurationDir}` });
  }

  /** DP-156: "$this->server = $this->mainServer; …": what runs on the deployment server; $this->server is the build server after it. */
  private async onMainServer(fn: () => Promise<void>): Promise<void> {
    this.state.onBuildServer = false;
    await fn();
    this.state.onBuildServer = true;
  }

  /** generate_compose_file() */
  private async generateComposeFile(): Promise<void> {
    await this.checkForCancellation();
    await this.createWorkdir();
    let compose = this.compose();
    if (compose.customLabels !== undefined) await this.deps.store.updateApplication(this.app.id, { custom_labels: compose.customLabels });
    // Check for custom HEALTHCHECK
    if (this.pack === "dockerfile" || this.simple) {
      await this.exec({ command: executeInDocker(this.uuid, `cat ${this.workdir}${this.dockerfileLocation}`), hidden: true, save: "dockerfile_from_repo", ignoreErrors: true });
      await this.parseHealthcheckFromDockerfile(this.state.saved.dockerfile_from_repo ?? null);
      // The health check the file declares is the one the compose file is written with.
      this.composed = null;
      compose = this.compose();
    }
    await this.logAll(compose.logs);
    this.state.composeGenerated = true;
    this.state.fullHealthcheckUrl = compose.fullHealthcheckUrl;
  }

  /**
   * Application::parseHealthcheckFromDockerfile(): a HEALTHCHECK in the file gives its timings to an application
   * whose own health check is off; one that was removed from the file resets them.
   */
  private async parseHealthcheckFromDockerfile(dockerfile: string | null): Promise<void> {
    const app = this.app;
    const instruction = dockerfileHealthcheckInstruction(dockerfile, app.dockerfile_target_build);
    let changes: ApplicationHealthcheckChanges | null = null;
    if (instruction === null) {
      if (!app.custom_healthcheck_found) return;
      changes = { custom_healthcheck_found: false, health_check_interval: 5, health_check_timeout: 5, health_check_retries: 10, health_check_start_period: 5 };
    } else if (app.health_check_enabled === false) {
      const options = dockerfileHealthcheckOptions(instruction);
      changes = {
        health_check_interval: options.interval ?? app.health_check_interval,
        health_check_timeout: options.timeout ?? app.health_check_timeout,
        health_check_start_period: options.startPeriod ?? app.health_check_start_period,
        health_check_retries: options.retries ?? app.health_check_retries,
        custom_healthcheck_found: true,
      };
    }
    if (changes === null) return;
    this.state.applicationChanges = { ...this.state.applicationChanges, ...changes };
    await this.deps.store.updateHealthcheck(app.id, changes);
  }

  /** save_runtime_environment_variables(): the .env file with all runtime variables, after any build. */
  private async saveRuntimeEnvironmentVariables(): Promise<void> {
    let env;
    try {
      env = generateRuntimeEnvironmentVariables({
        application: this.envApplication,
        settings: this.app,
        commit: this.state.commit,
        containerName: this.state.containerName,
        projectName: this.app.project_name,
        environmentName: this.app.environment_name,
        serverIp: this.app.server_ip,
        variables: this.variables,
        preview: this.pr !== 0 ? { productionFallback: this.productionRuntimeFallback() } : null,
      });
    } catch (e) {
      if (e instanceof RuntimeEnvError) throw e.phpClass !== null ? new PhpException({ phpClass: e.phpClass, message: e.message, code: 0 }) : deploymentException(e.message, 0, undefined, e.alreadyLogged);
      throw e;
    }
    await this.logAll(env.logs);
    // Each .env write first removes the file: Coolify writes a regular file, never through a link.
    if (env.lines.length === 0) {
      if (this.pack !== "dockerimage") {
        // A built image's compose file is started without an .env file: an earlier one is removed. DP-156: on both servers.
        const remove: Command = { command: `rm -f ${this.configurationDir}/.env`, hidden: true, ignoreErrors: true };
        if (this.useBuildServer) await this.onMainServer(() => this.exec(remove));
        await this.exec(remove);
        return;
      }
      // The compose file always references .env, so an empty one is created.
      await this.log("Creating empty .env file (no environment variables defined).");
      await this.exec({ command: executeInDocker(this.uuid, `rm -f ${this.workdir}/.env && touch ${this.workdir}/.env`) });
      await this.exec({ command: `rm -f ${this.configurationDir}/.env`, hidden: true }, { command: `touch ${this.configurationDir}/.env` });
      return;
    }
    const encoded = base64Encode(env.lines.join("\n"));
    await this.log("Creating .env file with runtime variables for container.", "stdout", true);
    await this.exec({ command: executeInDocker(this.uuid, `rm -f ${this.workdir}/.env && echo '${encoded}' | base64 -d | tee ${this.workdir}/.env > /dev/null`), skipCommandLog: true });
    const write = (): Promise<void> => this.exec({ command: `rm -f ${this.configurationDir}/.env`, hidden: true }, { command: `echo '${encoded}' | base64 -d | tee ${this.configurationDir}/.env > /dev/null`, skipCommandLog: true });
    // DP-156: the .env file goes into the application's folder on the deployment server.
    if (this.useBuildServer) await this.onMainServer(write);
    else await write();
  }

  // ── A build: the repository ──

  /** just_restart(): a restart starts the image of the commit when it is there, and deploys in full when it is not. */
  async restart(): Promise<void> {
    const s = this.state;
    await this.log(`Restarting ${this.repository.name}:${this.app.git_branch} on ${this.server.name}.`);
    // DP-156: a restart does not need the build server, so the helper is made on the deployment server.
    this.restartWithoutBuildServer = true;
    try {
      await this.prepareBuilderImage(true);
      await this.checkGit();
      await this.checkImageLocallyOrRemotely();
    } finally {
      this.restartWithoutBuildServer = false;
    }
    if (await this.shouldSkipBuild()) {
      s.restartSkipsPost = true;
      s.next = "configure";
      return;
    }
    // The image is missing, or its build changed: the build pack's own deployment, from its start.
    s.restartOnly = false;
    if (!this.useBuildServer) {
      // The restart skipped build server selection.
      await this.selectBuildServer();
      if (this.useBuildServer) await this.detectBuildKitCapabilities();
    }
    s.next = "prepare";
  }

  /**
   * What each build pack does between the helper container and its compose file: read the branch's head, clone,
   * look for the image of the commit. In parts, so the wait before a clone is tried again is the caller's.
   */
  async source(): Promise<void> {
    const s = this.state;
    if (this.pastedDockerfile) {
      // deploy_simple_dockerfile(): the pasted Dockerfile is the whole source.
      await this.exec({ command: executeInDocker(this.uuid, `echo '${base64Encode(this.build.dockerfile ?? "")}' | base64 -d | tee ${this.workdir}${this.dockerfileLocation} > /dev/null`) });
      s.next = "configure";
      return;
    }
    type Part = () => Promise<"next" | "again" | "skip">;
    const then = async (run: Promise<void>): Promise<"next"> => {
      await run;
      return "next";
    };
    const checkGit: Part = () => then(this.checkGit());
    const clone: Part = () => this.cloneRepository();
    const image: Part = async () => {
      if (s.forceRebuild) return "next";
      await this.checkImageLocallyOrRemotely();
      return (await this.shouldSkipBuild()) ? "skip" : "next";
    };
    const validate: Part = () => then(this.validateKeys(true));
    // cleanup_git()
    const cleanup: Part = () => then(this.exec({ command: executeInDocker(this.uuid, `rm -fr ${this.basedir}/.git`) }));
    const confs: Part = () => then(this.generateNixpacksConfs());
    // A Dockerfile is cloned before the image is looked for; Nixpacks and a static site only clone to build.
    // A Compose application: check_git_if_build_needed, clone_repository, generate_image_names, cleanup_git, then the keys.
    // deploy_pull_request(): check_git_if_build_needed, clone_repository, cleanup_git, the keys, then Nixpacks' plan.
    const pullRequestParts = this.pack === "nixpacks" ? [checkGit, clone, cleanup, validate, confs] : [checkGit, clone, cleanup, validate];
    const parts = this.pr !== 0 ? pullRequestParts : this.pack === "dockercompose" ? [checkGit, clone, cleanup, validate] : this.pack === "dockerfile" ? [checkGit, clone, image, validate, cleanup] : this.pack === "nixpacks" ? [checkGit, image, validate, clone, cleanup, confs] : [checkGit, image, validate, clone, cleanup];
    while (s.phase < parts.length) {
      const result = await parts[s.phase]!();
      if (result === "again") return;
      if (result === "skip") break;
      s.phase++;
    }
    s.phase = 0;
    s.next = "configure";
  }

  /** withGitHints(): what usually helps when git fails on the host key, or cannot reach the Git host. */
  private async logGitHint(message: string): Promise<void> {
    if (message.includes("Host key verification failed")) {
      await this.log(GIT_HOST_KEY_CHANGED_HINT, "stderr");
    } else if (/ssh: connect to host \S+ port \d+: |ssh: Could not resolve hostname |Could not resolve host: |Failed to connect to \S+ port \d+/.test(message)) {
      // DP-156: gitHostUnreachableHint() — a build server's helper is in no Docker network of the deployment.
      const where = this.useBuildServer ? `on the build server ${this.server.name}` : `in the Docker network ${this.network} on the server ${this.server.name}`;
      await this.log(
        `The deployment helper container ${where} cannot connect to the Git host. The helper container can reach different hosts than the server itself, so a Docker Compose file can load (Freeploy reads it on the server) while the clone fails. Check that the firewall of the server and of the Git host accept connections from Docker networks to the Git host and port, and that the Git host name resolves to an address that the container can reach (Docker containers do not use the /etc/hosts file of the server).`,
        "stderr",
      );
    }
  }

  /** check_git_if_build_needed(): the commit the branch's head is at, and Coolify's variables of the build. */
  private async checkGit(): Promise<void> {
    const s = this.state;
    const { port, url, name } = this.repository;
    const app = this.privateGithubApp;
    if (app) await this.updateRepositoryProjectId(app);
    await this.resolveBitbucketPullRequestCommit();
    // generate_git_import_commands() before the ls-remote: a GitHub App's URL with its token; a deploy key's row;
    // DP-176: a GitLab or Gitea App that is gone, or a connected one's URL with its token (refreshed first).
    ensureOauthSourceExists(this.build, this.oauthApp);
    const oauth = this.sourceOauthApp;
    const fullRepoUrl = app ? (await this.githubAppImport(app, name)).fullRepoUrl : oauth && oauthAppConnected(oauth) ? (await this.oauthImport(oauth, name)).fullRepoUrl : url;
    const deployKey = this.gitDeploymentType === "deploy_key";
    if (deployKey) this.requireDeployKey();
    // An exact refspec, so a similarly named branch (changeset-release/main) does not match. A pull request's head is
    // the provider's ref; an unknown provider's is "pull/<id>/head".
    const gitType = this.ctx.deployment.git_type;
    const ref =
      this.pr === 0 ? `refs/heads/${this.app.git_branch}` : gitType === "github" || gitType === "gitea" ? `refs/pull/${this.pr}/head` : gitType === "gitlab" ? `refs/merge-requests/${this.pr}/head` : `pull/${this.pr}/head`;
    try {
      if (deployKey) {
        await this.exec(...this.deployKeyCommands(false), { command: executeInDocker(this.uuid, gitLsRemoteCommand(this.uuid, port, fullRepoUrl, ref, this.deployKeyLocation)), hidden: true, save: "git_commit_sha" });
      } else {
        await this.exec({ command: executeInDocker(this.uuid, gitLsRemoteCommand(this.uuid, port, fullRepoUrl, ref, null, this.httpsCredentialOption)), hidden: true, save: "git_commit_sha" });
      }
    } catch (e) {
      await this.logGitHint(failureOf(e).message);
      throw e;
    }
    await this.saveGitSshKnownHosts();
    const resolvesHead = (): boolean => phpTrim(s.commit) === "" || phpTrim(s.commit) === "HEAD";
    const answer = s.saved.git_commit_sha;
    if (answer !== undefined && !this.ctx.deployment.rollback && resolvesHead()) {
      // The line with the tab is ls-remote's result; warnings can stand before it, even on its line.
      const commit = commitFromLsRemote(answer);
      if (commit !== null) {
        s.commit = commit;
        await this.deps.store.setCommit(this.id, commit);
      }
    }
    // reuse_commit_message(): a pinned commit can have its message from an earlier deployment.
    if (!resolvesHead()) await this.deps.store.reuseCommitMessage(this.id, this.app.id, s.commit);
    s.coolifyVariables = coolifyVariables(this.buildInput);
    // Restart helper container with actual SOURCE_COMMIT value
    if (this.app.use_build_secrets && s.commit !== "HEAD") {
      await this.log("Restarting helper container with actual SOURCE_COMMIT value.");
      await this.prepareBuilderImage(false);
    }
  }

  /**
   * DP-153: resolve_bitbucket_pull_request_commit(). Bitbucket Cloud has no pull request refs over git, so a preview
   * deployment without a webhook commit (a manual redeploy) builds the commit of the latest earlier deployment of the
   * pull request; without one the deployment fails.
   */
  private async resolveBitbucketPullRequestCommit(): Promise<void> {
    const s = this.state;
    if (this.pr === 0 || this.ctx.deployment.git_type !== "bitbucket" || !(phpTrim(s.commit) === "" || phpTrim(s.commit) === "HEAD")) return;
    const commit = (await this.deps.store.pullRequestCommit?.(this.app.id, this.pr, this.id)) ?? null;
    if (commit === null || phpTrim(commit) === "") {
      throw deploymentException(
        `Freeploy cannot find the commit of Bitbucket pull request #${this.pr}, because Bitbucket Cloud has no pull request refs over git. Push a commit to the pull request to deploy it with the webhook, or deploy the preview with a commit SHA through the API.`,
      );
    }
    s.commit = commit;
    await this.deps.store.setCommit(this.id, commit);
    await this.log(`Using commit ${commit} of the latest deployment of Bitbucket pull request #${this.pr}.`);
  }

  /** save_git_ssh_known_hosts(): the host keys SSH accepted on first use, so later deployments reject a changed key. */
  private async saveGitSshKnownHosts(): Promise<void> {
    const s = this.state;
    delete s.saved.git_ssh_known_hosts;
    await this.exec({ command: executeInDocker(this.uuid, `cat ${gitKnownHostsFile(this.uuid)}`), hidden: true, ignoreErrors: true, save: "git_ssh_known_hosts" });
    // Two first deployments can accept different keys at the same time; the key that was saved first is kept.
    const hostAndKeyType = (line: string): string => line.split(" ").slice(0, 2).join(" ");
    const savedTypes = gitKnownHostsLines(this.app.git_ssh_known_hosts).map(hostAndKeyType);
    // The file also has the built-in keys; they are not saved for the application.
    const newLines = gitKnownHostsLines(s.saved.git_ssh_known_hosts ?? "").filter((line) => !GIT_PINNED_HOST_KEYS.includes(line) && !savedTypes.includes(hostAndKeyType(line)));
    if (newLines.length === 0) return;
    const merged = await this.deps.store.mergeGitSshKnownHosts(this.app.id, (stored) => {
      const currentLines = gitKnownHostsLines(stored);
      const currentTypes = currentLines.map(hostAndKeyType);
      const added: string[] = [];
      const conflicting: string[] = [];
      for (const line of newLines.filter((l) => !currentLines.includes(l))) (currentTypes.includes(hostAndKeyType(line)) ? conflicting : added).push(line);
      return { knownHosts: [...currentLines, ...added].join("\n"), changed: added.length > 0, added, conflicting };
    });
    if (merged === null) return;
    s.applicationChanges = { ...s.applicationChanges, git_ssh_known_hosts: merged.knownHosts };
    for (const line of merged.added) {
      const [host, keyType] = line.split(" ");
      await this.log(`Saved the SSH host key of ${host} (${keyType}). Later deployments accept only this key. You can see or remove it under Source.`);
    }
    for (const line of merged.conflicting) {
      const [host, keyType] = line.split(" ");
      await this.log(`Freeploy did not save the SSH host key of ${host} (${keyType}). Another deployment saved a different key of this type at the same time. Later deployments accept only the saved key.`, "stderr");
    }
  }

  /**
   * clone_repository() with import_repository(): SSH exits with 255 when the connection drops, which can happen
   * during a long clone, so only that is tried again — after a wait, and after the interrupted clone is stopped
   * and its partial checkout removed.
   */
  private async cloneRepository(): Promise<"next" | "again"> {
    const s = this.state;
    const repository = this.repository;
    if (s.cloneAttempt === 0) {
      await this.log("\n----------------------------------------");
      await this.log(`Importing ${repository.name}:${this.app.git_branch} (commit sha ${s.commit}) to ${this.basedir}.`);
      if (this.pr !== 0) await this.log(`Checking out tag pull/${this.pr}/head.`);
      s.cloneAttempt = 1;
    }
    if (s.cloneCleanup) {
      s.cloneCleanup = false;
      try {
        await this.exec({ command: executeInDocker(this.uuid, `pkill git; rm -rf ${escapeshellarg(this.basedir)}`), hidden: true, ignoreErrors: true });
      } catch (e) {
        await this.logGitHint(failureOf(e).message);
        throw e;
      }
    }
    const git = {
      deploymentUuid: this.uuid,
      fullRepoUrl: repository.url,
      branch: this.app.git_branch,
      commit: s.commit,
      isShallowCloneEnabled: Boolean(this.build.is_git_shallow_clone_enabled),
      isSubmodulesEnabled: Boolean(this.build.is_git_submodules_enabled),
      isLfsEnabled: Boolean(this.build.is_git_lfs_enabled),
      // DP-143: the pull request's head, fetched after the clone.
      pullRequest: this.pr !== 0 ? { id: this.pr, gitType: this.ctx.deployment.git_type, via: this.gitDeploymentType, port: repository.port } : null,
    };
    const app = this.privateGithubApp;
    const oauth = this.sourceOauthApp;
    ensureOauthSourceExists(this.build, this.oauthApp);
    let commands: Command[];
    if (oauth && oauthAppConnected(oauth)) {
      // DP-176, a connected GitLab or Gitea App: the token in the URL and in the -c options (public: false); a pull or
      // merge request's ref fetched in the same command, after its "Checking out" echo.
      const auth = await this.oauthImport(oauth, repository.name);
      const pullRequest = git.pullRequest ? { ...git.pullRequest, via: "oauth" as const, gitType: oauth.kind } : null;
      commands = [{ command: gitImportCommand({ ...git, pullRequest, fullRepoUrl: auth.fullRepoUrl, isPublic: false, gitConfigOptions: auth.gitConfigOptions }), hidden: true }];
    } else if (oauth && oauth.privateKey !== null) {
      // DP-176, an App that is not connected, with its own SSH key: cloned as with a deploy key, on the App's port.
      const port = oauth.source.customPort;
      const echo: Command[] = this.pr !== 0 ? [{ command: gitPullRequestEchoCommand(this.uuid, this.pr, oauth.kind, this.app.git_branch), hidden: true }] : [];
      const pullRequest = git.pullRequest ? { ...git.pullRequest, via: "deploy_key" as const, gitType: oauth.kind, port } : null;
      commands = [...this.deployKeyCommands(true, oauth.privateKey), ...echo, { command: gitImportCommand({ ...git, pullRequest, isPublic: false, sshCommand: gitSshCommand(this.uuid, port, this.deployKeyLocation) }), hidden: true }];
    } else if (oauth) {
      // DP-176, an App with neither: a public repository, and no pull request ref is fetched.
      commands = [{ command: gitImportCommand({ ...git, pullRequest: null }), hidden: true }];
    } else if (app) {
      // A GitHub App: the token in the URL and in the -c options; submodule URLs are not rewritten (public: false).
      const auth = await this.githubAppImport(app, repository.name);
      commands = [{ command: gitImportCommand({ ...git, fullRepoUrl: auth.fullRepoUrl, isPublic: false, gitConfigOptions: auth.gitConfigOptions }), hidden: true }];
    } else if (this.gitDeploymentType === "deploy_key") {
      // A deploy key: written into the helper, then given to ssh by GIT_SSH_COMMAND.
      this.requireDeployKey();
      // A pull request of a deploy key's repository says what it checks out first, in a command of its own.
      const echo: Command[] =
        this.pr !== 0 && fetchesPullRequestRef(this.ctx.deployment.git_type) ? [{ command: gitPullRequestEchoCommand(this.uuid, this.pr, this.ctx.deployment.git_type, this.app.git_branch), hidden: true }] : [];
      commands = [...this.deployKeyCommands(true), ...echo, { command: gitImportCommand({ ...git, isPublic: false, sshCommand: gitSshCommand(this.uuid, repository.port, this.deployKeyLocation) }), hidden: true }];
    } else {
      // DP-175: an HTTPS credential's `-c` option on every git command; submodule URLs are rewritten (public: true).
      commands = [{ command: gitImportCommand({ ...git, gitConfigOptions: this.httpsCredentialOption }), hidden: true }];
    }
    try {
      await this.exec(...commands);
    } catch (e) {
      const failure = failureOf(e);
      if (failure.phpClass === DEPLOYMENT_EXCEPTION && failure.code === 255 && s.cloneAttempt < CLONE_MAX_ATTEMPTS) {
        const delay = cloneRetryDelay(s.cloneAttempt - 1);
        await this.log(`Lost the SSH connection while importing the repository. Retrying in ${delay}s (attempt ${s.cloneAttempt + 1}/${CLONE_MAX_ATTEMPTS}).`, "stderr");
        s.cloneAttempt++;
        s.cloneCleanup = true;
        s.wait = { seconds: delay, ticks: false };
        return "again";
      }
      await this.logGitHint(failure.message);
      throw e;
    }
    await this.saveGitSshKnownHosts();
    await this.createWorkdir();
    // The commit belongs to the root repository, which is not the base directory when it is a submodule.
    await this.exec({ command: executeInDocker(this.uuid, `cd ${this.basedir} && git log -1 ${escapeshellarg(s.commit)} --pretty=%B`), hidden: true, save: "commit_message", ignoreErrors: true });
    if (s.saved.commit_message !== undefined) await this.deps.store.setCommitMessage(this.app.id, s.commit, phpTrim(s.saved.commit_message));
    return "next";
  }

  /** check_image_locally_or_remotely(): the image of the commit, on the server or in the application's registry. */
  private async checkImageLocallyOrRemotely(): Promise<void> {
    const image = this.image;
    await this.exec({ command: `docker images -q ${image} 2>/dev/null`, hidden: true, save: "local_image_found" });
    if ((this.state.saved.local_image_found ?? "") === "" && truthy(this.app.docker_registry_image_name)) {
      await this.log(`Image (${image}) not found on the server. Pulling it from the Docker registry.`);
      // serverDockerConfigPrefix(): a non-root SSH user pulls with its own registry logins (DP-155).
      await this.exec({ command: `${serverDockerConfigPrefix({ user: this.server.user ?? "root" })}docker pull ${escapeshellarg(image)} 2>/dev/null`, ignoreErrors: true, hidden: true });
      await this.exec({ command: `docker images -q ${image} 2>/dev/null`, hidden: true, save: "local_image_found" });
    }
  }

  /**
   * DP-207: pull_image_for_additional_server() — a pasted Dockerfile's image has no commit tag: the main server builds
   * it and pushes it with the `latest` tag just before it queues the additional servers, so an additional server pulls
   * that image instead of building its own. A missing image fails the deployment.
   */
  private async pullImageForAdditionalServer(): Promise<boolean> {
    if (!this.isThisAdditionalServer || !filled(this.app.docker_registry_image_name)) return false;
    const image = this.image;
    await this.log(`Pulling image (${image}) that the main server pushed. Build step skipped.`);
    await this.exec(
      { command: `${serverDockerConfigPrefix({ user: this.server.user ?? "root" })}docker pull ${escapeshellarg(image)}`, hidden: true },
      { command: `docker images -q ${escapeshellarg(image)} 2>/dev/null`, hidden: true, save: "local_image_found" },
    );
    if ((this.state.saved.local_image_found ?? "") === "") {
      let message = `Image (${image}) not found in the registry; the main server must push it first.`;
      if (!this.serverCanBuild) message += ` The server (${this.server.name}) is set to deployments only and cannot build it.`;
      throw deploymentException(message);
    }
    return true;
  }

  /**
   * should_skip_build(): the image of the commit is started without a build when nothing of its build changed
   * since the last deployment. True: the caller goes on with the compose file, the .env file and the rolling update.
   */
  private async shouldSkipBuild(): Promise<boolean> {
    const s = this.state;
    if ((s.saved.local_image_found ?? "") !== "") {
      // DP-207: an additional server runs the image the main server built.
      if (this.isThisAdditionalServer) {
        s.skipBuild = true;
        await this.log(`Image found (${this.image}) with the same Git Commit SHA. Build step skipped.`);
        return true;
      }
      // has_remote_buildtime_secret_references()
      if (this.variables.some((v) => v.is_buildtime && usesRemoteSecretReferences(v))) {
        await this.log("Remote build-time secrets are configured. Running the build to check for updated values.");
        return false;
      }
      const diff = this.ctx.configurationDiff;
      if (!diff.requiresBuild) {
        await this.log(`No build configuration changed & image found (${this.image})${this.simple ? "" : " with the same Git Commit SHA"}. Build step skipped.`);
        s.skipBuild = true;
        return true;
      }
      if (diff.legacyFallback) await this.log("The last deployment stored no configuration snapshot. Rebuilding image.");
      else await this.log("Build configuration changed. Rebuilding image.");
    } else {
      // DP-207: an additional server does not build, so it runs the same image as the main server.
      if (this.isThisAdditionalServer && this.pack !== "dockercompose") {
        let message = `Image (${this.image}) not found in the registry; the main server must push it first.`;
        message += this.serverCanBuild ? " Additional servers do not build, so they run the same image as the main server." : ` The server (${this.server.name}) is set to deployments only and cannot build it.`;
        throw deploymentException(message);
      }
      await this.log(`Image not found (${this.image}). Building new image.`);
    }
    if (this.build.disable_build_cache) s.forceRebuild = true;
    return false;
  }

  // ── A build: Nixpacks ──

  /** generate_nixpacks_confs(): the plan `nixpacks plan` prints, with Coolify's variables and packages in it. */
  private async generateNixpacksConfs(): Promise<void> {
    const s = this.state;
    const input = this.buildInput;
    const command = await this.guard(() => nixpacksPlanCommand(input, { build: this.build.build_command, start: this.build.start_command, install: this.build.install_command }, this.workdir));
    await this.log(`Generating nixpacks configuration with: ${command}`);
    await this.exec({ command: executeInDocker(this.uuid, command), save: "nixpacks_plan", hidden: true }, { command: executeInDocker(this.uuid, `nixpacks detect ${this.workdir}`), save: "nixpacks_type", hidden: true });
    if (s.saved.nixpacks_type !== undefined) {
      s.nixpacksType = phpTrim(s.saved.nixpacks_type);
      if (s.nixpacksType === "") throw deploymentException("Nixpacks failed to detect the application type. Please check the documentation of Nixpacks: https://nixpacks.com/docs/providers");
    }
    const output = s.saved.nixpacks_plan;
    if (output === undefined || output === "" || output === "0") return;
    await this.log(`Found application type: ${s.nixpacksType ?? ""}.`);
    await this.log(`If you need further customization, please check the documentation of Nixpacks: https://nixpacks.com/docs/providers/${s.nixpacksType ?? ""}`);
    // laravel_finetunes(): the variable the user set, or the default, which is then created.
    const created: Array<readonly [string, string]> = [];
    const laravel = (key: string): string | null => {
      const existing = this.variables.find((v) => v.key === key);
      if (existing) return existing.value;
      const fallback = LARAVEL_NIXPACKS_VARIABLES.find(([name]) => name === key)!;
      created.push(fallback);
      return fallback[1];
    };
    const plan = await this.guard(() => nixpacksPlan(output, input, s.nixpacksType, laravel));
    for (const [key, value] of created) {
      await this.deps.store.createVariable(this.app.id, key, value, this.pr !== 0);
      s.createdVariables = [...s.createdVariables, { key, value }];
    }
    await this.logAll(plan.logs);
    s.nixpacksPlan = plan.plan;
    // The variables stay out of the log: they would expose the environment.
    await this.log(`Final Nixpacks plan: ${plan.planForLog}`, "stdout", true);
    if (s.nixpacksType === "rust") {
      // temporary: disable healthcheck for rust because the start phase does not have curl/wget
      s.applicationChanges = { ...s.applicationChanges, health_check_enabled: false };
      await this.deps.store.updateHealthcheck(this.app.id, { health_check_enabled: false });
    }
  }

  // ── A build: the image ──

  /** What each build pack does between its compose file and its .env file: the build. */
  async buildStep(): Promise<void> {
    const s = this.state;
    if (this.pastedDockerfile) {
      // DP-207: pull_image_for_additional_server() — the image the main server pushed (its `latest` tag), no build.
      if (await this.pullImageForAdditionalServer()) {
        s.next = "env";
        return;
      }
      // The image has no commit tag, so only a restart reuses it. A deployment builds the Dockerfile again.
      if (this.ctx.deployment.restart_only && !s.forceRebuild) {
        await this.checkImageLocallyOrRemotely();
        if (await this.shouldSkipBuild()) {
          // should_skip_build() writes the compose file again before it goes on.
          s.next = "configure";
          return;
        }
      }
      await this.validateKeys(true);
    }
    // The build-time .env file, before the build.
    await this.saveBuildtimeEnvironmentVariables();
    if (this.pack === "static" && !this.simple) {
      await this.buildStaticImage();
    } else if (this.pack === "railpack" && !this.simple) {
      // DP-177: deploy_railpack_buildpack() and a preview's build_pull_request_image().
      await this.generateBuildEnvVariables();
      await this.buildRailpackImage();
    } else {
      await this.generateBuildEnvVariables();
      if (this.simple || this.pack === "dockerfile") await this.addBuildEnvVariablesToDockerfile();
      await this.buildImage();
      // DP-219: imageScan()->rememberDockerfileBaseImage() after build_image() (and a preview's build_pull_request_image()).
      if (this.pack === "dockerfile") await this.imageScan?.rememberDockerfileBaseImage();
    }
    s.next = "env";
  }

  /** The runtime .env file — after the build, so it also has the runtime-only variables — and the registry. */
  async env(): Promise<void> {
    await this.saveRuntimeEnvironmentVariables();
    await this.pushToDockerRegistry();
    this.state.next = "deploy";
  }

  private get planVariables(): Array<[string, unknown]> {
    return nixpacksPlanVariables(this.state.nixpacksPlan);
  }

  /** save_buildtime_environment_variables(): /artifacts/build-time.env, outside the Docker context. */
  private async saveBuildtimeEnvironmentVariables(): Promise<void> {
    const planVariables = this.pack === "nixpacks" ? this.planVariables : [];
    const lines = await this.guard(() => generateBuildtimeEnvironmentVariables(this.buildInput, planVariables.length > 0 ? planVariables : null, this.pack === "railpack"));
    const { launcher, files } = buildtimeEnvironmentFiles(lines);
    this.state.useLauncher = launcher;
    const write = (path: string, contents: string): Command => ({ command: executeInDocker(this.uuid, `echo '${base64Encode(contents)}' | base64 -d | tee ${path} > /dev/null`), skipCommandLog: true });
    if (!launcher) {
      if (lines.length > 0) {
        await this.log("Creating build-time .env file in /artifacts (outside Docker context).", "stdout", true);
        await this.exec(write(BUILD_TIME_ENV_PATH, lines.join("\n")));
      } else if (["dockercompose", "dockerfile", "railpack"].includes(this.pack)) {
        await this.log("Creating empty build-time .env file in /artifacts (no build-time variables defined).", "stdout", true);
        await this.exec({ command: executeInDocker(this.uuid, `touch ${BUILD_TIME_ENV_PATH}`) });
      }
      return;
    }
    await this.log("Creating build-time environment files in /artifacts (outside Docker context).", "stdout", true);
    for (const [path, contents] of files) await this.exec(write(path, contents));
    await this.exec({ command: executeInDocker(this.uuid, `chmod 700 ${BUILD_TIME_ENV_LAUNCHER_PATH}`) });
  }

  /** The variables a build is given: the Nixpacks plan's, or the build arguments. */
  private buildVariables(): Array<[string, unknown]> {
    if (this.pack === "dockercompose") return composeEnvArgs(this.composeVariablesInput(this.composeColumns, this.composeBuildVariables ?? this.variables));
    return this.pack === "nixpacks" ? this.planVariables : [...generateEnvVariables(this.buildInput)];
  }

  /** generate_build_env_variables(): the --build-arg flags, or with build secrets the --secret flags. */
  private async generateBuildEnvVariables(): Promise<void> {
    const variables = await this.guard(() => this.buildVariables());
    if (variables.length > 0) await this.logAll(analyzeBuildTimeVariables(variables, this.allVariables));
    if (this.state.secretsSupported) {
      this.buildArgs = [];
      this.buildSecrets = "";
      if (variables.length === 0) return;
      const flags = await this.guard(() => buildSecretFlags(variables));
      // Docker ignores secret values for the build cache, so the hash goes in as a build arg
      const hash = await secretsHash(this.hashKey, await this.guard(() => this.withRawBuildSecretValues(variables)));
      this.buildSecrets = `${flags} --build-arg ${escapeshellarg(`COOLIFY_BUILD_SECRETS_HASH=${hash}`)}`;
      return;
    }
    const hash = variables.length > 0 ? await secretsHash(this.hashKey, variables) : "";
    // Only the name: Docker takes the value from the environment the build script sources.
    this.buildArgs = variables.map(([key]) => {
      if (!isValidEnvironmentVariableKey(key)) throw new PhpException({ phpClass: "InvalidArgumentException", message: "Invalid environment variable key.", code: 0 });
      return `--build-arg ${escapeshellarg(key)}`;
    });
    if (hash !== "") this.buildArgs.push(`--build-arg ${escapeshellarg(`COOLIFY_BUILD_SECRETS_HASH=${hash}`)}`);
  }

  /** add_build_env_variables_to_dockerfile(): an ARG for every build argument, after each FROM. */
  private async addBuildEnvVariablesToDockerfile(): Promise<void> {
    // With build secrets the variables come in with --secret: no ARG is needed.
    if (this.state.secretsSupported) return;
    if (this.build.inject_build_args_to_dockerfile === false) {
      await this.log("Skipping Dockerfile ARG injection (disabled in settings).", "stdout", true);
      return;
    }
    const path = `${this.workdir}${this.dockerfileLocation}`;
    await this.exec({ command: executeInDocker(this.uuid, `cat ${path}`), hidden: true, save: "dockerfile", ignoreErrors: true });
    const dockerfile = await this.guard(() => dockerfileWithBuildArgs(this.state.saved.dockerfile, this.variables, this.state.coolifyVariables, this.hashKey));
    // A file without a FROM is left as it is.
    if (dockerfile === null) return;
    await this.log("Final Dockerfile:", "info", true);
    await this.exec({ command: executeInDocker(this.uuid, `echo '${base64Encode(dockerfile)}' | base64 -d | tee ${path} > /dev/null`), hidden: true, skipCommandLog: true });
  }

  /** modify_dockerfile_for_secrets(): the secret mounts on every RUN of the Dockerfile the build reads. */
  private async modifyDockerfileForSecrets(path: string): Promise<void> {
    if (this.buildSecrets === "" || this.buildSecrets === "0") return;
    await this.exec({ command: executeInDocker(this.uuid, `cat ${path}`), hidden: true, save: "dockerfile_content" });
    const dockerfile = await this.guard(() => dockerfileWithSecretMounts(this.state.saved.dockerfile_content, this.buildVariables()));
    if (dockerfile === null) return;
    await this.exec({ command: executeInDocker(this.uuid, `echo '${base64Encode(dockerfile)}' | base64 -d | tee ${path} > /dev/null`), hidden: true });
  }

  /** staticImage(): a stored value Freeploy does not support stops the deployment, instead of another web server. */
  private staticImage(): string {
    const image = this.build.static_image ?? "";
    if (!STATIC_IMAGES.includes(image)) {
      throw deploymentException(`The static image '${image}' is not supported. Select a supported web server (${STATIC_IMAGES.join(", ")}) in the application settings and deploy again.`);
    }
    return image;
  }

  /** pull_latest_image() */
  private async pullLatestImage(image: string): Promise<void> {
    await this.log(`Pulling latest image (${image}) from the registry.`);
    await this.exec({ command: executeInDocker(this.uuid, `docker pull ${escapeshellarg(image)}`), hidden: true });
  }

  /** The web server's configuration: the application's own, or the default of a static site or a single page application. */
  private nginxConfiguration(): string {
    const custom = this.build.custom_nginx_configuration === null ? "" : storedBase64Decode(this.build.custom_nginx_configuration);
    return custom !== "" ? custom : defaultNginxConfiguration(this.build.is_spa ? "spa" : "static");
  }

  /** The build command as a script in the helper: written, shown in the debug log, run. */
  private buildScript(buildCommand: string): Command[] {
    return [
      { command: executeInDocker(this.uuid, `echo '${base64Encode(buildCommand)}' | base64 -d | tee ${BUILD_SCRIPT_PATH} > /dev/null`), hidden: true },
      { command: executeInDocker(this.uuid, `cat ${BUILD_SCRIPT_PATH}`), hidden: true },
      { command: executeInDocker(this.uuid, `bash ${BUILD_SCRIPT_PATH}`), hidden: true },
    ];
  }

  private writeFile(path: string, contents: string): Command {
    return { command: executeInDocker(this.uuid, `echo '${base64Encode(contents)}' | base64 -d | tee ${path} > /dev/null`) };
  }

  /** build_static_image(): the repository's files, copied into the web server's image. */
  private async buildStaticImage(): Promise<void> {
    const s = this.state;
    await this.log("----------------------------------------");
    await this.log("Static deployment. Copying static assets to the image.");
    if (truthy(this.build.static_image)) await this.pullLatestImage(this.staticImage());
    const dockerfile = staticDockerfile(this.staticImage(), this.uuid);
    const nginx = this.nginxConfiguration();
    const file = `${this.workdir}/Dockerfile`;
    const buildCommand = s.buildkit
      ? `DOCKER_BUILDKIT=1 docker build ${s.addHosts} --network host -f ${file} --progress plain -t ${this.image} ${this.workdir}`
      : `docker build ${s.addHosts} --network host -f ${file} -t ${this.image} ${this.workdir}`;
    await this.exec(this.writeFile(file, dockerfile), this.writeFile(`${this.workdir}/nginx.conf`, nginx), ...this.buildScript(buildCommand));
    await this.log("Building docker image completed.");
  }

  /** The `docker build` of a Dockerfile, in the three forms Coolify has: with build secrets, with BuildKit, without. */
  private dockerBuildCommand(options: { file: string; tag: string; pull?: boolean; target?: boolean; noCache: boolean; argsBeforeProgress?: boolean }): string {
    const s = this.state;
    const target = this.app.dockerfile_target_build;
    // "{$this->buildTarget} {$this->addHosts}": each stands between spaces, also when it is empty.
    const flags = `${options.noCache ? "--no-cache " : ""}${options.pull ? "--pull " : ""}${options.target ? `${truthy(target) ? ` --target ${target} ` : ""} ` : ""}${s.addHosts} --network host -f ${options.file}`;
    const args = this.buildArgs.join(" ");
    // The web server's image of a static site has no secrets variant: its build arguments stand before --progress.
    if (options.argsBeforeProgress) return s.buildkit ? `DOCKER_BUILDKIT=1 docker build ${flags} ${args} --progress plain -t ${options.tag} ${this.workdir}` : `docker build ${flags} ${args} -t ${options.tag} ${this.workdir}`;
    if (s.secretsSupported) return `DOCKER_BUILDKIT=1 docker build ${flags}${this.buildSecrets !== "" && this.buildSecrets !== "0" ? ` ${this.buildSecrets}` : ""} --progress plain -t ${options.tag} ${this.workdir}`;
    if (s.buildkit) return `DOCKER_BUILDKIT=1 docker build ${flags} --progress plain -t ${options.tag} ${args} ${this.workdir}`;
    // No --progress: the legacy builder does not know it.
    return options.target ? `docker build ${flags} ${args} -t ${options.tag} ${this.workdir}` : `docker build ${flags} -t ${options.tag} ${args} ${this.workdir}`;
  }

  private wrap(buildCommand: string): string {
    return wrapBuildCommand(buildCommand, this.workdir, this.state.useLauncher);
  }

  /**
   * DP-177, build_railpack_image(): buildx on the server and in the helper, the variables, the generated railpack.json,
   * `railpack prepare` (never logged: its --env flags hold the values) and the plan in the debug log without its
   * secrets, then `docker buildx build` with Railpack's frontend; a static site's output copied into the web server's
   * image.
   */
  private async buildRailpackImage(): Promise<void> {
    const s = this.state;
    if (!s.buildx) throw deploymentException("Railpack deployments require the Docker buildx CLI plugin on the build server. Install or enable docker buildx and retry the deployment.");
    delete s.saved.railpack_helper_buildx_available;
    await this.exec({ command: executeInDocker(this.uuid, "DOCKER_CONFIG=/root/.docker docker buildx version >/dev/null 2>&1 && echo available || echo not-available"), hidden: true, save: "railpack_helper_buildx_available" });
    if (phpTrim(s.saved.railpack_helper_buildx_available ?? "") !== "available") {
      throw deploymentException(
        "Railpack deployments require the Docker buildx CLI plugin inside the Freeploy helper container. The helper could not find buildx at /root/.docker/cli-plugins/docker-buildx. Pull the latest helper image and retry the deployment.",
      );
    }
    const { variables, logs } = await this.guard(() => railpackBuildVariables(this.buildInput, this.build.install_command));
    await this.logAll(logs);
    const configFile = await this.generateRailpackConfigFile();
    await this.log("Generating Railpack build plan.");
    delete s.saved.railpack_plan;
    await this.exec(
      { command: executeInDocker(this.uuid, railpackPrepareCommand({ build: this.build.build_command, start: this.build.start_command }, variables, configFile, this.workdir)), hidden: true, skipCommandLog: true },
      { command: executeInDocker(this.uuid, `cat ${RAILPACK_PLAN_PATH}`), hidden: true, save: "railpack_plan" },
    );
    const plan = phpJsonDecode(s.saved.railpack_plan ?? "");
    if (plan instanceof Map) {
      // The secrets list names the variables: it stays out of the log.
      plan.delete("secrets");
      await this.log(`Final Railpack plan: ${phpJsonEncodePretty(plan)}`, "stdout", true);
    }
    await this.log("Building docker image with Railpack.");
    await this.log("To check the current progress, click on Show Debug Logs.");
    const imageName = this.app.is_static ? this.buildImageName : this.image;
    if (this.app.is_static && truthy(this.build.static_image)) await this.pullLatestImage(this.staticImage());
    const buildVariables = variables.filter(([key]) => !isReservedDockerClientEnvKey(key));
    const hash = buildVariables.length > 0 ? await secretsHash(this.hashKey, buildVariables) : null;
    const command = await this.guard(() =>
      railpackBuildCommand({ variables: buildVariables, imageName, workdir: this.workdir, addHosts: s.addHosts, forceRebuild: s.forceRebuild, applicationUuid: this.app.uuid, secretsHash: hash, useLauncher: Boolean(s.useLauncher) }),
    );
    await this.exec(...this.buildScript(command));
    if (this.app.is_static) await this.buildRailpackStaticImage();
  }

  /** generate_railpack_config_file(): the repository's railpack.json, written where `railpack prepare` reads it; null without one. */
  private async generateRailpackConfigFile(): Promise<string | null> {
    const s = this.state;
    delete s.saved.railpack_config_exists;
    await this.exec({ command: executeInDocker(this.uuid, `test -f ${this.workdir}/${RAILPACK_REPOSITORY_CONFIG_PATH} && echo 'exists' || echo 'missing'`), hidden: true, save: "railpack_config_exists" });
    if (phpTrim(s.saved.railpack_config_exists ?? "") !== "exists") return null;
    delete s.saved.railpack_repository_config;
    await this.exec({ command: executeInDocker(this.uuid, `cat ${this.workdir}/${RAILPACK_REPOSITORY_CONFIG_PATH}`), hidden: true, save: "railpack_repository_config" });
    const generated = railpackGeneratedConfig(s.saved.railpack_repository_config ?? "");
    if (generated.error !== null) {
      // decode_railpack_config(): json_decode()'s JsonException is the failure's cause.
      const syntax = generated.error.endsWith(": Syntax error");
      throw deploymentException(generated.error, syntax ? 4 : 0, syntax ? { phpClass: "JsonException", message: "Syntax error", code: 4 } : undefined);
    }
    if (generated.config === null) return null;
    await this.exec(
      { command: executeInDocker(this.uuid, `mkdir -p ${this.workdir}/.coolify`), hidden: true },
      { command: executeInDocker(this.uuid, `echo '${base64Encode(generated.config)}' | base64 -d | tee ${this.workdir}/${RAILPACK_GENERATED_CONFIG_PATH} > /dev/null`), hidden: true },
    );
    return RAILPACK_GENERATED_CONFIG_PATH;
  }

  /** build_railpack_static_image(): the Railpack build's output copied into the web server's image. */
  private async buildRailpackStaticImage(): Promise<void> {
    const s = this.state;
    const file = `${this.workdir}/Dockerfile`;
    const dockerfile = staticSiteDockerfile(this.staticImage(), this.uuid, this.buildImageName, this.build.publish_directory);
    const build = s.buildkit
      ? `DOCKER_BUILDKIT=1 docker build ${s.addHosts} --network host -f ${file} --progress plain -t ${this.image} ${this.workdir}`
      : `docker build ${s.addHosts} --network host -f ${file} -t ${this.image} ${this.workdir}`;
    await this.exec(this.writeFile(file, dockerfile), this.writeFile(`${this.workdir}/nginx.conf`, this.nginxConfiguration()), ...this.buildScript(build));
  }

  /** The Nixpacks build: the plan becomes a Dockerfile (`nixpacks build -o`), which Docker builds. */
  private async buildNixpacks(tag: string): Promise<void> {
    const s = this.state;
    await this.exec({ command: executeInDocker(this.uuid, `echo '${base64Encode(s.nixpacksPlan ?? "")}' | base64 -d | tee ${NIXPACKS_PLAN_PATH} > /dev/null`), hidden: true, skipCommandLog: true });
    const file = `${this.workdir}/.nixpacks/Dockerfile`;
    const cache = s.forceRebuild ? "--no-cache" : `--cache-key '${this.app.uuid}'`;
    await this.exec(
      { command: executeInDocker(this.uuid, `nixpacks build -c ${NIXPACKS_PLAN_PATH} ${cache} --no-error-without-start -n ${tag} ${this.workdir} -o ${this.workdir}`), hidden: true },
      { command: executeInDocker(this.uuid, `cat ${file}`), hidden: true },
    );
    if (s.secretsSupported) await this.modifyDockerfileForSecrets(file);
    await this.exec(...this.buildScript(this.wrap(this.dockerBuildCommand({ file, tag, noCache: s.forceRebuild }))));
    await this.exec({ command: executeInDocker(this.uuid, `rm ${NIXPACKS_PLAN_PATH}`), hidden: true });
  }

  /** The Dockerfile build pack's build: the repository's Dockerfile, with its target stage. */
  private async buildDockerfile(tag: string): Promise<void> {
    const s = this.state;
    const file = `${this.workdir}${this.dockerfileLocation}`;
    if (s.secretsSupported) await this.modifyDockerfileForSecrets(file);
    await this.exec(...this.buildScript(this.wrap(this.dockerBuildCommand({ file, tag, target: true, noCache: s.forceRebuild }))));
  }

  /** build_image() */
  private async buildImage(): Promise<void> {
    const s = this.state;
    // Without build secrets, Coolify's variables are build arguments.
    if (!s.secretsSupported) {
      const names = await this.guard(() => generateCoolifyBuildVariables(this.buildInput).map(([key]) => validatedBuildtimeKey(key, "the Freeploy build environment")));
      this.buildArgs.push(...names.map((key) => `--build-arg ${escapeshellarg(key)}`));
    }
    await this.log("----------------------------------------");
    if (this.build.disable_build_cache) await this.log("Docker build cache is disabled. It will not be used during the build process.");
    if (this.pack === "static") {
      await this.log("Static deployment. Copying static assets to the image.");
    } else {
      await this.log("Building docker image started.");
      await this.log("To check the current progress, click on Show Debug Logs.");
    }
    if (this.app.is_static) {
      // Built in an image of its own, and its output copied into the web server's image.
      if (truthy(this.build.static_image)) {
        await this.pullLatestImage(this.staticImage());
        await this.log("Continuing with the building process.");
      }
      if (this.pack === "nixpacks") await this.buildNixpacks(this.buildImageName);
      else await this.buildDockerfile(this.buildImageName);
      const dockerfile = staticSiteDockerfile(this.staticImage(), this.uuid, this.buildImageName, this.build.publish_directory);
      const file = `${this.workdir}/Dockerfile`;
      const buildCommand = this.wrap(this.dockerBuildCommand({ file, tag: this.image, noCache: false, argsBeforeProgress: true }));
      await this.exec(this.writeFile(file, dockerfile), this.writeFile(`${this.workdir}/nginx.conf`, this.nginxConfiguration()), ...this.buildScript(buildCommand));
    } else if (this.simple) {
      // Pure Dockerfile based deployment: the base image is pulled again, as nothing else says it changed.
      const file = `${this.workdir}${this.dockerfileLocation}`;
      if (s.secretsSupported) await this.modifyDockerfileForSecrets(file);
      const buildCommand = this.dockerBuildCommand({ file, tag: this.image, pull: true, target: true, noCache: s.forceRebuild });
      // With build secrets the helper's environment has the variables: the build-time .env file is not sourced.
      await this.exec(...this.buildScript(s.secretsSupported ? buildCommand : this.wrap(buildCommand)));
    } else if (this.pack === "nixpacks") {
      await this.buildNixpacks(this.image);
    } else {
      await this.buildDockerfile(this.image);
    }
    await this.log("Building docker image completed.");
  }

  /** push_to_docker_registry(): the built image, and the application's own tag, to its registry. */
  private async pushToDockerRegistry(): Promise<void> {
    const app = this.app;
    const name = app.docker_registry_image_name;
    if (name === null || name === "") return;
    if (this.state.restartOnly) return;
    // DP-207: an additional server pulled the image the main server pushed.
    if (this.isThisAdditionalServer) return;
    const image = this.image;
    try {
      await this.instant([`docker images --format '{{json .}}' ${image}`]);
      await this.log("----------------------------------------");
      await this.log(`Pushing image to docker registry (${image}).`);
      await this.exec({ command: executeInDocker(this.uuid, `docker push ${escapeshellarg(image)}`), hidden: true });
      // shouldPushDockerRegistryImageTag(): a preview never moves the application's tag.
      if (filled(app.docker_registry_image_tag) && this.pr === 0) {
        // Tag image with docker_registry_image_tag
        const tagged = `${name}:${app.docker_registry_image_tag}`;
        await this.log(`Tagging and pushing image with ${app.docker_registry_image_tag} tag.`);
        await this.exec(
          { command: executeInDocker(this.uuid, `docker tag ${escapeshellarg(image)} ${escapeshellarg(tagged)}`), ignoreErrors: true, hidden: true },
          { command: executeInDocker(this.uuid, `docker push ${escapeshellarg(tagged)}`), ignoreErrors: true, hidden: true },
        );
      }
    } catch (e) {
      const failure = failureOf(e);
      await this.log("Failed to push image to docker registry. Please check debug logs for more information.");
      throw deploymentException(`${failure.phpClass}: ${failure.message}`, failure.code, failure);
    }
  }

  /** "Rolling update failed (<class>): <message>" around what rolling_update() does. */
  private async rollingUpdate<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const failure = failureOf(e);
      throw deploymentException(`Rolling update failed (${failure.phpClass}): ${failure.message}`, failure.code, failure);
    }
  }

  /** rolling_update() up to the new container: started first (a rolling update), or after the old one is stopped. */
  async deploy(): Promise<void> {
    // DP-219: rolling_update() — imageScan()->applyStartPin(), then imageScan()->checkGate($this->production_image_name),
    // before its try: a blocked image stops the deployment before the deploy phase, its log already written.
    await this.imageScan?.applyStartPin();
    await this.imageScan?.checkGate(this.image);
    await this.rollingUpdate(async () => {
      const app = this.app;
      // startDeployPhase(): from here on a newer deployment does not cancel this one.
      await this.deps.store.markDeployStarted(this.id);
      await this.checkForCancellation();
      // write_compose_file_to_workdir(): after any build, so the file never ends up in an image.
      const compose = this.compose();
      await this.exec(
        { command: `docker exec ${this.uuid} rm -f ${this.workdir}/docker-compose.yaml`, hidden: true },
        { command: `docker exec -i ${this.uuid} tee ${this.workdir}/docker-compose.yaml > /dev/null`, input: compose.yaml, hidden: true },
      );
      if (this.swarm) {
        // DP-182: rolling_update()'s Swarm branch — the stack deployed from the file in the helper. Swarm starts the new
        // tasks first (update_config order start-first): the job runs no health check and stops no old container.
        await this.log("Rolling update started.");
        if (this.useBuildServer) {
          // DP-319: Coolify 91b7e3e asks isSwarm() of the build server it switched to, so it would `docker compose up`
          // the stack file on the Swarm server. Here the stack file goes to the Swarm server (write_deployment_configurations(),
          // the .env is there already) and the server deploys it itself, with its SSH user's registry logins, pulling the
          // image the build server pushed: the build server's helper is no node of the swarm.
          await this.writeDeploymentConfigurations();
          this.state.onBuildServer = false;
          await this.exec({
            command: `${serverDockerConfigPrefix({ user: this.server.user ?? "root" })}docker stack deploy --detach=true --with-registry-auth -c ${this.configurationDir}${this.deploymentComposeLocation} ${app.uuid}`,
          });
        } else {
          await this.exec({ command: executeInDocker(this.uuid, `docker stack deploy --detach=true --with-registry-auth -c ${this.workdir}${this.composeLocation} ${app.uuid}`) });
        }
        await this.log("Rolling update completed.");
        this.state.next = "post";
        return;
      }
      if (this.useBuildServer) {
        // DP-156: the compose file goes to the deployment server, which pulls the pushed image and starts it.
        await this.writeDeploymentConfigurations();
        this.state.onBuildServer = false;
      }
      const mapped = explodeList(app.ports_mappings).length > 0;
      const customIp = (app.custom_docker_run_options ?? "").includes("--ip");
      if (mapped || this.consistentName || this.pr !== 0 || customIp) {
        await this.log("----------------------------------------");
        if (mapped) await this.log("Application has ports mapped to the host system, rolling update is not supported.");
        if (this.consistentName) await this.log("Consistent container name feature enabled, rolling update is not supported.");
        if (this.consistentName && app.custom_internal_name !== null && app.custom_internal_name !== "") await this.log("Custom internal name is set, rolling update is not supported.");
        if (this.pr !== 0) {
          // The rest of the job treats a preview's container name as consistent.
          this.state.previewConsistent = true;
          await this.log("Pull request deployment, rolling update is not supported.");
        }
        if (customIp) await this.log("Custom IP address is set, rolling update is not supported.");
        this.state.rolling = false;
        await this.stopRunningContainer(true);
        await this.startByComposeFile();
        this.state.next = "post";
        return;
      }
      await this.log("----------------------------------------");
      await this.log("Rolling update started.");
      this.state.rolling = true;
      this.state.containerNamesBeforeRollingUpdate = (await this.containers()).map((c) => c.Names as string);
      await this.startByComposeFile();
      this.state.next = "health";
    });
  }

  /** start_by_compose_file() */
  private async startByComposeFile(): Promise<void> {
    await this.writeMissingContentFiles();
    try {
      // Ensure .env file exists before docker compose tries to load it (defensive programming)
      await this.exec({ command: `touch ${this.configurationDir}/.env`, hidden: true }, { command: `docker network connect ${escapeshellarg(this.network)} coolify-proxy >/dev/null 2>&1 || true`, hidden: true, ignoreErrors: true });
      const project = `docker compose --project-name ${this.composeProject} --project-directory ${this.workdir}`;
      // "{$this->coolify_variables} docker compose …": a deployment that never read its repository has none, the space stays.
      const variables = this.state.coolifyVariables ?? "";
      if (this.pack === "dockerimage") {
        // DP-219: the gate pulled and scanned the pinned image, or a start pin tagged the scanned build: no pull.
        if (!((this.imageScan?.pinnedImage() ?? null) !== null || this.imageScan?.startPinned() === true)) await this.pullDockerImage(project);
        await this.exec({ command: executeInDocker(this.uuid, `${variables} ${project} up --build -d`), hidden: true });
      } else if (this.useBuildServer) {
        // DP-156: no helper on the deployment server — Docker Compose on the server itself, with its SSH user's registry
        // logins, pulls the image the build server pushed.
        // DP-219: a pinned digest cannot change in the registry, so Compose pulls it only when it is missing.
        const pull = (this.imageScan?.pinnedImage() ?? null) !== null ? "" : "--pull always ";
        const dir = this.configurationDir;
        await this.exec({
          command: `${serverDockerConfigPrefix({ user: this.server.user ?? "root" })}${variables} docker compose --project-name ${this.composeProject} --project-directory ${dir} -f ${dir}${this.deploymentComposeLocation} up ${pull}--build -d`,
          hidden: true,
        });
      } else {
        await this.exec({ command: executeInDocker(this.uuid, `${variables} ${project} -f ${this.workdir}/docker-compose.yaml up --build -d`), hidden: true });
      }
      await this.log("New container started.");
    } catch (e) {
      const failure = failureOf(e);
      throw deploymentException(`Failed to start container: ${failure.message}`, failure.code, failure);
    }
  }

  /**
   * pull_docker_image(): an image that is only on the server cannot be pulled. When the pull fails, the
   * deployment starts the image that is on the server. Without that image, the pull error stops it.
   */
  private async pullDockerImage(project: string): Promise<void> {
    await this.log("Pulling latest images from the registry.");
    try {
      await this.exec({ command: executeInDocker(this.uuid, `${project} pull`), hidden: true });
    } catch (e) {
      if (!(e instanceof PhpException) || e.failure.phpClass !== DEPLOYMENT_EXCEPTION) throw e;
      await this.exec({
        command: executeInDocker(this.uuid, `docker image inspect --format ${escapeshellarg("{{.Id}}")} ${escapeshellarg(this.image)} 2>/dev/null || true`),
        hidden: true,
        save: "local_docker_image",
        append: false,
      });
      if ((this.state.saved.local_docker_image ?? "") === "") throw e;
      await this.log(`Could not pull the image (${this.image}) from the registry. Using the image that is already on the server.`, "stderr");
    }
  }

  /** health_check(): its start, then one attempt a call, so the waits between them are the caller's. */
  async health(): Promise<void> {
    await this.rollingUpdate(async () => {
      try {
        await this.healthCheck();
      } catch (e) {
        const failure = failureOf(e);
        throw deploymentException(`Health check failed (${failure.phpClass}): ${failure.message}`, failure.code, failure);
      }
    });
  }

  private async healthCheck(): Promise<void> {
    const app = this.app;
    const s = this.state;
    const h = s.health;
    const disabled = app.health_check_enabled === false;
    if (!h.started) {
      if (disabled && app.custom_healthcheck_found === false) {
        s.newVersionHealthy = true;
        s.next = "drain";
        return;
      }
      if (disabled) await this.log("Using the custom healthcheck from the Dockerfile.");
      await this.log("Waiting for healthcheck to pass on the new container.");
      if (s.fullHealthcheckUrl !== null && s.fullHealthcheckUrl !== "" && s.fullHealthcheckUrl !== "0") {
        await this.log(`${app.health_check_type === "cmd" ? "Healthcheck command" : "Healthcheck URL"} (inside the container): ${s.fullHealthcheckUrl}`);
      }
      await this.log(`Waiting for the start period (${app.health_check_start_period} seconds) before starting healthcheck.`);
      h.started = true;
      if (app.health_check_start_period > 0) s.wait = { seconds: app.health_check_start_period, ticks: true };
      return;
    }
    const escaped = escapeshellarg(s.containerName);
    if (h.counter <= app.health_check_retries) {
      await this.exec(
        { command: `docker inspect --format='{{json .State.Health.Status}}' ${escaped}`, hidden: true, save: "health_check", append: false },
        { command: `docker inspect --format='{{json .State.Health.Log}}' ${escaped}`, hidden: true, save: "health_check_logs", append: false },
      );
      await this.log(`Attempt ${h.counter} of ${app.health_check_retries} | Healthcheck status: ${s.saved.health_check ?? ""}`);
      const last = lastHealthLog(s.saved.health_check_logs);
      if (last.output !== "(no logs)" || last.code !== "(no return code)") await this.log(`Healthcheck logs: ${last.output} | Return code: ${last.code}`);
      const status = this.healthStatus();
      if (status === "healthy") {
        s.newVersionHealthy = true;
        await this.deps.store.updateApplication(app.id, { status: storedApplicationStatus("running") });
        await this.log("New container is healthy.");
        h.done = true;
      } else if (status === "unhealthy") {
        s.newVersionHealthy = false;
        await this.log("New container is unhealthy.", "error");
        await this.queryLogs();
        h.done = true;
      } else {
        // The loop sleeps after every attempt that settles nothing, the last one too.
        h.counter++;
        if (app.health_check_interval > 0) {
          s.wait = { seconds: app.health_check_interval, ticks: true };
          return;
        }
        if (h.counter <= app.health_check_retries) return;
      }
    }
    if (this.healthStatus() === "starting") await this.queryLogs();
    s.next = "drain";
  }

  private healthStatus(): string {
    return phpTrim(this.state.saved.health_check ?? "").split('"').join("");
  }

  /** query_logs() */
  private async queryLogs(): Promise<void> {
    await this.log("----------------------------------------");
    await this.log("Container logs:");
    await this.exec({ command: remoteCommandWithTimeout(`docker logs -n 100 ${escapeshellarg(this.state.containerName)}`, 30), type: "stderr", ignoreErrors: true });
    await this.log("----------------------------------------");
  }

  /**
   * wait_for_proxy_to_route_new_container(): the proxy adds the new container some seconds after it is
   * healthy. Stopping the old container before that sends requests to a closed port.
   */
  async drain(): Promise<void> {
    await this.rollingUpdate(async () => {
      const s = this.state;
      s.next = "remove_old";
      const seconds = Math.min(Math.max(this.app.rolling_update_drain_seconds ?? DEFAULT_ROLLING_UPDATE_DRAIN_SECONDS, 0), MAX_ROLLING_UPDATE_DRAIN_SECONDS);
      if (seconds === 0 || !s.newVersionHealthy) return;
      const old = (await this.containers()).filter((c) => c.State === "running" && c.Names !== s.containerName).map((c) => c.Names as string);
      if (old.length === 0) return;
      if (await this.proxyLabelsChanged(old)) {
        // The proxy drops a route that two containers define differently until the old one stops.
        await this.log("The proxy labels changed, so the old containers stop without waiting.");
        return;
      }
      await this.log(`Waiting ${seconds} seconds for the proxy to send traffic to the new container.`);
      s.wait = { seconds, ticks: false };
    });
  }

  private async proxyLabelsChanged(oldContainerNames: string[]): Promise<boolean> {
    const names = [this.state.containerName, ...oldContainerNames].map(escapeshellarg).join(" ");
    const output = await this.instant([`docker inspect --format '{{json .Config.Labels}}' ${names}`], false);
    const sets = new Set<string>();
    for (const line of phpTrim(output ?? "").split(/\r\n|[\n\v\f\r]/)) {
      let labels: unknown = null;
      try {
        labels = JSON.parse(line);
      } catch {
        labels = null;
      }
      const proxy = Object.entries(labels !== null && typeof labels === "object" ? (labels as Record<string, unknown>) : {})
        .filter(([key]) => key.startsWith("traefik.") || key.startsWith("caddy"))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      sets.add(JSON.stringify(proxy));
    }
    return sets.size > 1;
  }

  /** The end of a rolling update: stop_running_container(). */
  async removeOld(): Promise<void> {
    await this.rollingUpdate(async () => {
      await this.stopRunningContainer(false);
      await this.log("Rolling update completed.");
      this.state.next = "post";
    });
  }

  /** stop_running_container() */
  private async stopRunningContainer(force: boolean): Promise<void> {
    const s = this.state;
    try {
      await this.log("Removing old containers.");
      if (s.newVersionHealthy || force) {
        const names = (await this.containers()).map(nameOf);
        let remove: string[];
        if (this.consistentName) {
          // containerNamesToRemove(): every container of the application, and the name the new one takes.
          remove = [...names, s.containerName].filter((n): n is string => n !== null).filter((n, i, all) => all.indexOf(n) === i);
        } else {
          // oldGeneratedContainerNames(): all except the new one, and after a rolling update only the ones that ran before it.
          remove = names.filter((n): n is string => n !== null && n !== s.containerName);
          const before = s.containerNamesBeforeRollingUpdate;
          if (before !== null) remove = remove.filter((n) => before.includes(n));
        }
        for (const name of remove) await this.gracefulShutdownContainer(name);
      } else {
        if (this.simple || this.pack === "dockerfile" || this.pack === "dockerimage") {
          await this.log("----------------------------------------");
          await this.log("WARNING: Dockerfile or Docker Image based deployment detected. The healthcheck needs a curl or wget command to check the health of the application. Please make sure that it is available in the image or turn off healthcheck on Freeploy's UI.");
          await this.log("----------------------------------------");
        }
        await this.log("New container is not healthy, rolling back to the old container.");
        await this.transitionToStatus("failed");
        await this.gracefulShutdownContainer(s.containerName);
      }
    } catch (e) {
      const failure = failureOf(e);
      // If new version is healthy, this is just cleanup - don't fail the deployment
      if (s.newVersionHealthy || force) {
        await this.log(`Warning: Could not remove old container: ${failure.message}`, "stderr", true);
        return;
      }
      throw deploymentException(`Failed to stop running container: ${failure.message}`, failure.code, failure);
    }
  }

  /** graceful_shutdown_container() */
  private async gracefulShutdownContainer(containerName: string, skipRemove = false): Promise<void> {
    try {
      const stop = dockerStopCommand(stopGracePeriodSeconds(this.app.stop_grace_period), escapeshellarg(containerName), this.serverDockerVersion);
      if (skipRemove) {
        // The helper container (started with --rm) must also stop when the deployment was cancelled.
        await this.exec({ command: stop, hidden: true, ignoreErrors: true, skipCancellationCheck: true });
      } else {
        await this.exec({ command: stop, hidden: true, ignoreErrors: true });
        await this.removeContainerWithTimeout(containerName);
      }
    } catch (e) {
      await this.log(`Error stopping container ${containerName}: ${failureOf(e).message}`, "stderr");
    }
  }

  /** transitionToStatus(): the single source of truth for status transitions. */
  private async transitionToStatus(status: "finished" | "failed"): Promise<void> {
    // isInTerminalState(): finished and failed cannot be changed, and a cancel stops the job.
    const current = await this.deps.store.status(this.id);
    if (current === DEPLOYMENT_STATUS.finished || current === DEPLOYMENT_STATUS.failed) return;
    if (current === DEPLOYMENT_STATUS.cancelledByUser) {
      await this.log("Deployment cancelled by user, stopping execution.");
      await this.handleCancelledDeployment();
      throw deploymentException("Deployment cancelled by user", CANCELLED);
    }
    await this.deps.store.setStatus(this.id, status);
    // The status is stored. Side effect failures are logged so they cannot flip a finished deployment to
    // failed or stop the next queued deployment from starting.
    try {
      if (status === "finished") {
        // Reset restart count after successful deployment: the application's, or the preview's.
        if (this.pr === 0) await this.deps.store.updateApplication(this.app.id, { restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false });
        else if (this.ctx.preview) await this.deps.store.updatePreview?.(this.ctx.preview.id, { restart_count: 0, restart_limit_reached: false, last_restart_at: null, last_restart_type: null });
        await this.deps.effect({ type: "event", event: "ApplicationConfigurationChanged" });
        // DP-207: a deployment to an additional server; or the main one, which queues those.
        if (this.parentDeploymentUuid !== null) {
          await this.sendMultiServerDeploymentNotification(this.parentDeploymentUuid);
        } else {
          const queued = this.ctx.deployment.only_this_server ? 0 : await this.deployToAdditionalDestinations();
          if (queued === 0) {
            await this.deps.effect({ type: "notify", notification: "DeploymentSuccess", deploymentUuid: this.uuid });
          } else {
            await this.deps.store.putMultiServerDeploymentQueued?.(this.uuid);
            await this.sendMultiServerDeploymentNotification(this.uuid);
          }
        }
      } else if (this.parentDeploymentUuid !== null) {
        await this.sendMultiServerDeploymentNotification(this.parentDeploymentUuid);
      } else {
        await this.deps.effect({ type: "notify", notification: "DeploymentFailed", deploymentUuid: this.uuid });
      }
    } catch (e) {
      await this.logSideEffectFailure(`Post-${status} actions failed`, e);
    }
    try {
      for (const deploymentUuid of await this.deps.store.startNextQueued(this.app.id, this.ctx.deployment.server_id)) await this.deps.effect({ type: "dispatch", deploymentUuid });
    } catch (e) {
      await this.logSideEffectFailure("Starting the next queued deployment failed", e);
    }
  }

  /** DP-207: the main deployment that queued this one on an additional server. */
  private get parentDeploymentUuid(): string | null {
    const parent = this.ctx.deployment.parent_deployment_uuid;
    return typeof parent === "string" && parent.trim() !== "" ? parent : null;
  }

  /** DP-207: handleCancelledDeployment() — a cancelled deployment on an additional server can be the last one of them. */
  private async handleCancelledDeployment(): Promise<void> {
    if (this.parentDeploymentUuid !== null) await this.sendMultiServerDeploymentNotification(this.parentDeploymentUuid);
  }

  /** DP-207: sendMultiServerDeploymentNotification() — one notification once the last deployment of them all ended. */
  private async sendMultiServerDeploymentNotification(parentDeploymentUuid: string): Promise<void> {
    const outcome = (await this.deps.store.multiServerNotification?.(parentDeploymentUuid)) ?? null;
    if (outcome === null) return;
    await this.deps.effect({ type: "notify", notification: outcome.notification, deploymentUuid: outcome.deploymentUuid, deployment: outcome.parent });
  }

  /**
   * DP-207: deploy_to_additional_destinations() — after the main server finished, one deployment for each additional
   * server, of the exact commit and image tag of the main server (also for a rollback). Answers how many were queued.
   */
  private async deployToAdditionalDestinations(): Promise<number> {
    const destinations = this.additionalDestinations;
    if (destinations.length === 0) return 0;
    if (this.pr !== 0) return 0;
    if (this.swarm) {
      await this.log("Additional destinations are not supported in swarm mode.");
      return 0;
    }
    if (destinations.some((d) => String(d.destinationId) === String(this.ctx.deployment.destination_id))) return 0;
    const queue = this.deps.store.queueAdditionalDeployment?.bind(this.deps.store);
    if (!queue) return 0;
    let queued = 0;
    const app = this.app;
    for (const destination of destinations) {
      // Coolify skips a server of another team ("Not in the same team?!"); row-level security finds only the org's.
      const deploymentUuid = (this.deps.newDeploymentUuid ?? newPublicId)();
      const path = `/project/${app.project_uuid}/environment/${app.environment_uuid}/application/${app.uuid}/deployment/${deploymentUuid}`;
      let result: Awaited<ReturnType<typeof queue>>;
      try {
        // Deploy the exact commit and image tag of the main server, also for a rollback.
        result = await queue({
          applicationId: app.id,
          applicationName: app.name,
          serverId: destination.serverId,
          serverName: destination.serverName,
          destinationId: destination.destinationId,
          deploymentUuid,
          deploymentUrl: path,
          commit: this.state.commit,
          isWebhook: this.ctx.deployment.is_webhook,
          isApi: this.ctx.deployment.is_api,
          isMcp: this.ctx.deployment.is_mcp,
          rollback: this.ctx.deployment.rollback,
          dockerRegistryImageTag: this.ctx.deployment.docker_registry_image_tag,
          parentDeploymentUuid: this.uuid,
        });
      } catch (e) {
        await this.log(`Deployment to ${destination.serverName} could not be started: ${failureOf(e).message}`, "stderr");
        continue;
      }
      if (result.status !== "queued") {
        await this.log(`Deployment to ${destination.serverName} was not queued: ${result.message}`, "stderr");
        continue;
      }
      queued++;
      if (result.started) await this.deps.effect({ type: "dispatch", deploymentUuid });
      await this.log(`Deployment to ${destination.serverName}. Logs: ${(this.deps.consoleUrl ?? "").replace(/\/+$/, "")}${path}`);
    }
    return queued;
  }

  private async logSideEffectFailure(context: string, error: unknown): Promise<void> {
    try {
      await this.log(`Warning: ${context}: ${failureOf(error).message}`, "stderr");
    } catch {
      // Nothing else to tell it to.
    }
  }

  /** post_deployment() */
  async post(): Promise<void> {
    // Mark deployment as complete FIRST, before any other operations.
    await this.transitionToStatus("finished");
    // DP-219: imageScan()->linkReusedScans(), right after the deployment is marked finished (post_deployment(), just_restart()).
    await this.imageScan?.linkReusedScans();
    this.state.next = "finish";
    // just_restart(): completeDeployment(), and nothing of post_deployment().
    if (this.state.restartSkipsPost) return;
    // Then handle side effects - these should not fail the deployment
    try {
      await this.deps.effect({ type: "job", job: "GetContainersStatus", serverId: this.app.server_id });
    } catch {
      // The status check is asked for again by the next deployment.
    }
    try {
      await this.pullRequestUpdate("finished");
    } catch {
      // A pull request update never fails the deployment.
    }
    try {
      await this.runPostDeploymentCommand();
    } catch {
      // A post-deployment command never fails the deployment.
    }
    // DP-226: syncMaintenancePage() — domains can change with a deployment, so the maintenance routes follow them.
    if (this.pr === 0 && this.app.is_maintenance_enabled === true) await Promise.resolve(this.deps.effect({ type: "job", job: "SyncMaintenancePage", serverId: this.app.server_id })).catch(() => undefined);
    // DP-219: imageScan()->dispatchScanAfterStart(), then refreshSecurity(): neither fails the deployment.
    await this.imageScan?.dispatchScanAfterStart();
    await this.imageScan?.refreshSecurity();
    this.state.next = "finish";
  }

  /** failed(): what Laravel calls with the exception that failed the job. */
  async failed(): Promise<void> {
    const failure = this.state.failure!;
    const s = this.state;
    s.next = s.cleanupAfterFailure ? "finish" : "done";
    // DP-156: Laravel runs failed() on a fresh instance of the job, whose $this->server is the deployment server.
    s.onBuildServer = false;
    // handle()'s catch around the deployment: a GitHub source's preview is told it failed.
    if (s.cleanupAfterFailure) await this.pullRequestUpdate("error");
    await this.transitionToStatus("failed");
    try {
      // queueHelperContainerCleanup(): the helper can be on the deployment server and on the build server (the one the
      // job picked, or the one admission reserved).
      const buildServerId = s.buildServer?.id ?? this.ctx.deployment.build_server_id;
      const serverIds = [this.ctx.deployment.server_id, buildServerId].filter((id): id is number => id !== null && id !== undefined);
      for (const serverId of serverIds.filter((id, i) => serverIds.findIndex((other) => String(other) === String(id)) === i)) {
        await this.deps.effect({ type: "job", job: "CleanupHelperContainersJob", serverId, delayMinutes: 10 });
      }
    } catch (e) {
      await this.logSideEffectFailure("Queueing the helper container cleanup failed", e);
    }
    await this.log("========================================", "stderr");
    if (failure.phpClass === DEPLOYMENT_EXCEPTION && failure.alreadyLogged) await this.log("Deployment failed.", "stderr");
    else await this.log(`Deployment failed: ${failure.message !== "" && failure.message !== "0" ? failure.message : "Unknown error occurred"}`, "stderr");
    await this.log(`Error type: ${failure.phpClass}`, "stderr", true);
    await this.log(`Error code: ${failure.code}`, "stderr", true);
    // Coolify's "Location: <file>:<line>" and "  at <file>:<line>" name its PHP sources: there is none to name here.
    if (failure.previous) {
      await this.log("Caused by:", "stderr", true);
      await this.log(`  ${failure.previous.phpClass}: ${failure.previous.message !== "" && failure.previous.message !== "0" ? failure.previous.message : "No message"}`, "stderr", true);
    }
    await this.log("========================================", "stderr");
    // 69420: the new version is not removed, as it is the one that runs. A Compose application's are left to Compose.
    if (this.pack !== "dockercompose" && failure.code !== CANCELLED) {
      if (this.consistentName || this.pr !== 0) {
        // do not remove the already running container (a preview's neither)
      } else if (s.newVersionHealthy) {
        // The new container passed its health check, so the old container may already be removed.
        await this.log("Deployment failed after the new version became healthy. Keeping the new version of your application running.", "stderr");
      } else {
        await this.log("Deployment failed. Removing the new version of your application.", "stderr");
        await this.removeContainerWithTimeout(s.containerName);
      }
    }
  }

  /** handle()'s finally: each part in a try of its own, so cleanup never hides the status. */
  async finish(): Promise<void> {
    this.state.next = "done";
    try {
      await this.deps.store.setFinishedAt(this.id);
    } catch {
      // finished_at is not critical
    }
    try {
      // DP-156: a build server's deployment wrote them in its rolling update; its helper is on the build server.
      if (this.state.buildServer != null) this.state.onBuildServer = true;
      else await this.writeDeploymentConfigurations();
    } catch (e) {
      await this.log(`Warning: Failed to write deployment configurations: ${failureOf(e).message}`, "stderr");
    }
    try {
      await this.log(`Gracefully shutting down build container: ${this.uuid}`);
      await this.gracefulShutdownContainer(this.uuid, true);
    } catch {
      // container cleanup errors are expected when the container is already gone
    }
    try {
      await this.deps.effect({ type: "event", event: "ServiceStatusChanged" });
    } catch {
      // event dispatch errors shouldn't prevent status updates
    }
  }

  /** write_deployment_configurations(): the compose file and a README in the application's folder on the server. */
  private async writeDeploymentConfigurations(composeYaml?: string): Promise<void> {
    const dir = this.configurationDir;
    if (this.preserveRepository) {
      // DP-203: the checkout copied from the helper into the application's folder, a Compose preview's repository files
      // into its own mounts, and each file storage that is no host file, no file of the repository and no directory
      // written (saveStorageOnServer()) — on the deployment server, whatever server the job is on.
      const preserve = async (): Promise<void> => {
        await this.exec({ command: `mkdir -p ${dir}` }, { command: `docker cp ${this.uuid}:${this.workdir}/. ${dir}` });
        const files = this.pack === "dockercompose" ? await this.composeContentFiles() : (this.ctx.contentFiles ?? []);
        await this.copyRepositoryFilesToPreviewMounts(files);
        for (const file of files) {
          if (!file.is_host_file && !file.is_based_on_git && !file.is_directory) await this.saveFileStorage(file);
        }
      };
      if (this.useBuildServer) await this.onMainServer(preserve);
      else await preserve();
    }
    if (!this.state.composeGenerated) return;
    const composeFile = `${dir}/${this.pr !== 0 ? `docker-compose-pr-${this.pr}` : "docker-compose"}.yaml`;
    // The deployment's updated_at: finished_at was written to it just before.
    const readme = generateReadmeFile(this.app.name, dateTimeString(this.deps.now()));
    const input = this.pack === "dockercompose" ? (composeYaml ?? (await this.storedComposeYaml())) : this.compose().yaml;
    const write = (): Promise<void> =>
      this.exec(
        { command: `mkdir -p ${dir}` },
        // Remove what could be symlinks first, so that regular files are written.
        { command: `rm -f ${composeFile} ${dir}/README.md`, hidden: true },
        { command: `tee ${composeFile} > /dev/null`, input },
        { command: `echo '${readme}' | tee ${dir}/README.md > /dev/null` },
      );
    // DP-156: on the deployment server, whatever server the job is on.
    if (this.useBuildServer) await this.onMainServer(write);
    else await write();
  }
}

/** DP-203, ApplicationDeploymentJob::PREVIEW_REPOSITORY_FILE_COPY_SCRIPT: copies a file of the checkout to a preview's mount. */
const PREVIEW_REPOSITORY_FILE_COPY_SCRIPT =
  'base=$1; src=$2; dest=$3; ' +
  '[ -e "$src" ] && [ ! -L "$src" ] || exit 0; ' +
  'real=$(readlink -f "$src") && root=$(readlink -f "$base") || exit 0; ' +
  'case "$real" in "$root"/*) ;; *) exit 0 ;; esac; ' +
  'if [ -L "$dest" ]; then rm -f "$dest"; fi; ' +
  'if [ -d "$src" ]; then ' +
  'if [ -e "$dest" ] && [ ! -d "$dest" ]; then exit 0; fi; ' +
  'mkdir -p "$dest" && cp -a "$src/." "$dest/"; ' +
  'else ' +
  'if [ -d "$dest" ]; then rmdir "$dest" 2>/dev/null || exit 0; fi; ' +
  'mkdir -p "${dest%/*}" && cp -f "$src" "$dest"; ' +
  'fi';

const UNFINISHED_PRIVATE_KEY =/-----BEGIN [A-Z ]*PRIVATE KEY-----(?![\s\S]*-----END [A-Z ]*PRIVATE KEY-----)[\s\S]*/;

/** RunRemoteProcess::takeCompleteOutput(): the complete lines, without the start of an unfinished private key. */
function takeLines(waiting: string, end: number): { taken: string; rest: string } {
  if (end < 0) return { taken: "", rest: waiting };
  let taken = waiting.slice(0, end + 1);
  const key = UNFINISHED_PRIVATE_KEY.exec(taken);
  if (key) taken = taken.slice(0, key.index);
  return { taken, rest: waiting.slice(taken.length) };
}

/** The last entry of `docker inspect`'s .State.Health.Log: its output and exit code, or what stands for none. */
function lastHealthLog(saved: string | undefined): { output: string; code: string } {
  let last: unknown = null;
  try {
    const decoded: unknown = saved === undefined ? null : JSON.parse(saved);
    const list = Array.isArray(decoded) ? decoded : decoded !== null && typeof decoded === "object" ? Object.values(decoded) : [];
    last = list.length > 0 ? list[list.length - 1] : null;
  } catch {
    last = null;
  }
  const entry = last !== null && typeof last === "object" ? (last as Record<string, unknown>) : {};
  const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : value === true ? "1" : "");
  let output = entry.Output === undefined || entry.Output === null ? "(no logs)" : text(entry.Output);
  // empty(): "" and "0".
  if (output === "" || output === "0") output = "(no logs)";
  const code = entry.ExitCode === undefined || entry.ExitCode === null ? "(no return code)" : text(entry.ExitCode);
  return { output, code };
}

// ── Running it ──────────────────────────────────────────────────────────────────────────────────────────

/** The steps inside handle()'s try: a failure there runs failed(), then the cleanup. */
const TRY_STEPS: readonly DeploymentStep[] = ["detect", "restart", "prepare", "source", "configure", "build", "env", "deploy", "health", "drain", "remove_old", "post"];

/**
 * One step of the deployment: the state after it. Nothing is thrown for a failed deployment — the state says
 * what to run next (failed(), then the cleanup) and, in the end, what Coolify's job would have thrown.
 */
export async function runStep(deps: EngineDeps, ctx: DeploymentContext, state: EngineState): Promise<EngineState> {
  const next: EngineState = { ...state, saved: { ...state.saved }, health: { ...state.health }, applicationChanges: { ...state.applicationChanges }, wait: null };
  const step = next.next;
  if (step === "done") return next;
  const job = new Job(deps, ctx, next);
  if (step === "start") {
    await job.start();
    return next;
  }
  if (step === "failed") {
    try {
      await job.failed();
    } catch (e) {
      // failed() stops at a cancelled deployment: that exception is the one handle() ends with.
      next.thrown = failureOf(e);
    }
    return next;
  }
  if (step === "finish") {
    await job.finish();
    return next;
  }
  try {
    if (step === "detect") await job.detect();
    else if (step === "restart") await job.restart();
    else if (step === "prepare") await job.prepare();
    else if (step === "source") await job.source();
    else if (step === "configure") await job.configure();
    else if (step === "build") await job.buildStep();
    else if (step === "env") await job.env();
    else if (step === "deploy") await job.deploy();
    else if (step === "health") await job.health();
    else if (step === "drain") await job.drain();
    else if (step === "remove_old") await job.removeOld();
    else await job.post();
  } catch (e) {
    if (!TRY_STEPS.includes(step)) throw e;
    // "catch (Exception $e) { $this->fail($e); throw $e; } finally { … }"
    next.failure = failureOf(e);
    next.thrown = next.failure;
    next.cleanupAfterFailure = true;
    next.wait = null;
    next.next = "failed";
  }
  return next;
}

/** The whole deployment, from a fresh state or one that was kept: every step, with the waits between them. */
export async function runDeployment(deps: EngineDeps, ctx: DeploymentContext, state: EngineState = initialState(ctx, deps.now())): Promise<EngineState> {
  let current = state;
  while (current.next !== "done") {
    current = await runStep(deps, ctx, current);
    if (current.wait) {
      // Coolify's loops sleep one second at a time; the drain wait is one sleep.
      if (current.wait.ticks) for (let i = 0; i < current.wait.seconds; i++) await deps.sleep(1);
      else await deps.sleep(current.wait.seconds);
    }
  }
  return current;
}

/** The "Class: message" Coolify's job ends with, or null when it returns. */
export const thrownText = (state: EngineState): string | null => (state.thrown ? `${state.thrown.phpClass}: ${state.thrown.message}` : null);
