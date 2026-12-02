// Derived from coollabsio/coolify@91b7e3e:app/Services/GithubRunner/GithubRunnerContainer.php and
// bootstrap/helpers/docker.php (serverDockerConfigPrefix) (Apache-2.0), modified.
//
// DP-223: the remote shell commands of one ephemeral runner. Each runner gets its own network, volumes and (dind and
// sysbox modes) a private Docker daemon; the host Docker socket is never mounted. The JIT configuration is written to a
// root-only env file and deleted after `docker run`: it is never on a command line, and only startCommands() sees it.
import { base64Encode, escapeshellarg, phpTrim } from "../deployments/php.js";
import { GITHUB_RUNNER_DIND_IMAGE, runnerImageOf, SYSBOX_RUNTIME, type DockerMode } from "./github-runners.js";

export const RUNNER_LABEL = "coolify.githubRunner";
export const RUNNER_EXECUTION_LABEL = "coolify.githubRunnerExecution";
export const RUNNER_SECRETS_DIRECTORY = "/data/coolify/github-runners";
/** Group id of "docker" in the runner image. */
const RUNNER_DOCKER_GID = 123;
const RUNNER_UID = 1001;
const PIDS_LIMIT = 4096;
const HOOK_PATH = "/home/runner/coolify-job-started.sh";

/** Workflow run events a runner refuses unless the configuration allows pull request jobs. */
export const PULL_REQUEST_EVENTS = ["pull_request", "pull_request_target", "pull_request_review", "pull_request_review_comment"] as const;

/** The configuration's columns the commands read. */
export interface RunnerContainerConfig {
  docker_mode: DockerMode;
  runner_image: string | null;
  cpu_limit: string | null;
  memory_limit: string | null;
  allow_pull_requests: boolean;
}

/** GithubRunnerContainer::nameFor() */
export const runnerContainerName = (executionUuid: string): string => `coolify-runner-${executionUuid}`;

const hookFileFor = (executionUuid: string): string => `${RUNNER_SECRETS_DIRECTORY}/${executionUuid}-job-started.sh`;

/** serverDockerConfigPrefix(): a non-root SSH user's own registry logins (no && or pipe, for the sudo parser). */
const dockerConfigPrefix = (sshUser: string): string => (sshUser !== "root" ? 'DOCKER_CONTEXT=default DOCKER_CONFIG="$(find "$HOME/.docker/config.json" -maxdepth 0 -exec dirname {} \\; 2>/dev/null)" ' : "");

/**
 * The job-started hook that fails pull request jobs before any step runs: GitHub gives a runner any queued job with
 * matching labels, so the check runs in the runner. An unknown event fails closed.
 */
export function pullRequestHookScript(): string {
  return [
    "#!/bin/bash",
    'case "${GITHUB_EVENT_NAME:-}" in',
    `  ${PULL_REQUEST_EVENTS.join("|")}|"")`,
    '    echo "::error::This Freeploy runner does not run pull request jobs. Allow pull request jobs in the GitHub runner settings of the server to run them."',
    "    exit 1",
    "    ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
}

/** GithubRunnerContainer::cleanupCommands(): every Docker resource and secret file of a runner; missing ones ignored. */
export function runnerCleanupCommands(executionUuid: string): string[] {
  const name = runnerContainerName(executionUuid);
  return [
    `docker rm -f -v ${name} ${name}-dind > /dev/null 2>&1 || true`,
    `docker volume rm ${name}-sock ${name}-work ${name}-externals > /dev/null 2>&1 || true`,
    `docker network rm ${name} > /dev/null 2>&1 || true`,
    `rm -f ${RUNNER_SECRETS_DIRECTORY}/${executionUuid}.env ${hookFileFor(executionUuid)}`,
  ];
}

/** GithubRunnerContainer::listCommand(): "<execution uuid> <container name> <state>" lines. */
export const RUNNER_LIST_COMMAND = `docker ps -a --filter label=${RUNNER_LABEL}=true --format '{{.Label "${RUNNER_EXECUTION_LABEL}"}} {{.Names}} {{.State}}'`;

/** GithubRunnerContainer for one execution and its configuration on a server reached as `sshUser`. */
export class RunnerContainer {
  constructor(
    private readonly executionUuid: string,
    private readonly config: RunnerContainerConfig,
    private readonly sshUser: string,
  ) {}

  name(): string {
    return runnerContainerName(this.executionUuid);
  }

  dindName(): string {
    return `${this.name()}-dind`;
  }

  usesDind(): boolean {
    return this.config.docker_mode !== "none";
  }

  private labelFlags(): string {
    return `--label ${RUNNER_LABEL}=true --label ${RUNNER_EXECUTION_LABEL}=${this.executionUuid}`;
  }

  private limitFlags(): string {
    const flags = [`--pids-limit ${PIDS_LIMIT}`];
    if (this.config.cpu_limit !== null && phpTrim(this.config.cpu_limit) !== "") flags.push(`--cpus ${escapeshellarg(this.config.cpu_limit)}`);
    if (this.config.memory_limit !== null && phpTrim(this.config.memory_limit) !== "") {
      const memory = escapeshellarg(this.config.memory_limit);
      flags.push(`--memory ${memory} --memory-swap ${memory}`);
    }
    return flags.join(" ");
  }

  private sharedVolumeFlags(): string {
    const name = this.name();
    return `-v ${name}-sock:/var/run -v ${name}-work:/home/runner/_work -v ${name}-externals:/home/runner/externals`;
  }

  private envFile(): string {
    return `${RUNNER_SECRETS_DIRECTORY}/${this.executionUuid}.env`;
  }

  /** prepareCommands(): the network and volumes, the images, and the Docker sidecar. */
  prepareCommands(): string[] {
    const name = this.name();
    const labels = this.labelFlags();
    const image = escapeshellarg(runnerImageOf(this.config.runner_image));
    const commands = [`docker network create ${labels} ${name}`, `${dockerConfigPrefix(this.sshUser)}docker pull ${image} || docker image inspect ${image} > /dev/null`];
    if (!this.usesDind()) return commands;
    for (const volume of ["sock", "work", "externals"]) commands.push(`docker volume create ${labels} ${name}-${volume}`);
    const dind = escapeshellarg(GITHUB_RUNNER_DIND_IMAGE);
    commands.push(`docker image inspect ${dind} > /dev/null 2>&1 || docker pull ${dind}`);
    const isolation = this.config.docker_mode === "sysbox" ? `--runtime=${SYSBOX_RUNTIME}` : "--privileged";
    commands.push(
      `docker run -d ${isolation} --name ${this.dindName()} --network ${name} ${labels} ${this.limitFlags()} ${this.sharedVolumeFlags()} ${dind} dockerd --host=unix:///var/run/docker.sock --group=${RUNNER_DOCKER_GID}`,
    );
    return commands;
  }

  /** dockerReadyCommand(): the sidecar daemon's version once it accepts connections. */
  dockerReadyCommand(): string {
    return `docker exec ${this.dindName()} docker version --format '{{.Server.Version}}'`;
  }

  /** startCommands(): the JIT configuration in a root-only env file, the runner started, the file deleted. */
  startCommands(encodedJitConfig: string): string[] {
    const name = this.name();
    const envFile = this.envFile();
    const environment = base64Encode(`ACTIONS_RUNNER_INPUT_JITCONFIG=${encodedJitConfig}\n`);
    const commands = [
      `mkdir -p ${RUNNER_SECRETS_DIRECTORY}`,
      // umask 077 creates the file as 0600; rm drops a world-readable file left by an interrupted start.
      `sh -c 'umask 077 && rm -f ${envFile} && echo ${environment} | base64 -d > ${envFile}'`,
    ];
    let flags = `--name ${name} --network ${name} ${this.labelFlags()} ${this.limitFlags()} --env-file ${envFile}`;
    if (!this.config.allow_pull_requests) {
      const hookFile = hookFileFor(this.executionUuid);
      commands.push(`echo ${base64Encode(pullRequestHookScript())} | base64 -d | tee ${hookFile} > /dev/null`, `chmod 644 ${hookFile}`);
      flags += ` -v ${hookFile}:${HOOK_PATH}:ro -e ACTIONS_RUNNER_HOOK_JOB_STARTED=${HOOK_PATH}`;
    }
    if (this.usesDind()) {
      commands.push(`docker exec ${this.dindName()} chown ${RUNNER_UID}:${RUNNER_DOCKER_GID} /home/runner/_work`);
      flags += ` -e DOCKER_HOST=unix:///var/run/docker.sock -e RUNNER_WAIT_FOR_DOCKER_IN_SECONDS=120 ${this.sharedVolumeFlags()}`;
    }
    commands.push(`docker run -d ${flags} ${escapeshellarg(runnerImageOf(this.config.runner_image))} /home/runner/run.sh`, `rm -f ${envFile}`);
    return commands;
  }
}
