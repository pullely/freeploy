// Derived from coollabsio/coolify@91b7e3e:app/Actions/Server/{InstallPrerequisites,InstallDocker}.php,
// app/Jobs/ValidateAndInstallServerJob.php (the installation's retries), app/Livewire/Server/ValidateAndInstall.php
// (installationStep, number_of_tries, max_tries, activityMonitor, the proxy's start after it), app/Helpers/SslHelper.php (the CA certificate
// InstallDocker generates) and bootstrap/helpers/proxy.php (dockerProxyNetworkEnsureCommand) (Apache-2.0), modified.
//
// Installing the prerequisites and Docker Engine during a validation (DP-128). Where the validation with installation
// (the modal's ValidateAndInstall, the API's ValidateAndInstallServerJob) finds the prerequisites or Docker missing,
// Coolify starts InstallPrerequisites or InstallDocker as an activity (remote_process: a queued job whose output the
// page shows in its activity monitor), then validates again — the modal when the activity finishes, the job 30 seconds
// later — at most three times. Here the same loop is a Cloudflare Workflow (servers/install-workflow.ts, one instance
// per installation, bound as SERVER_INSTALL_WORKFLOW): the request that validated starts it and answers at once, and
// the Workflow runs each installation as one step (one /exec batch, up to INSTALL_TIMEOUT_SECONDS) and each validation
// after it as another, so no request waits for apt or the Docker install script.
//
// Where it differs from Coolify:
// - The installation's output goes to the server's validation_logs as it arrives (Freeploy has no activity log;
//   design: the output of commands belongs where the validation already keeps its output), and is_validating stays
//   true until the loop ends — the page shows the output and polls while it runs. A validation that then succeeds
//   clears validation_logs, as Coolify's modal does; one that fails leaves its message there.
// - The modal's loop runs in the Workflow, not in the browser: closing the page does not stop it.
// - Coolify's dev-only branch (isDev() and server 0) is not ported.
// - DP-162: a non-root SSH user's commands run with sudo, as remote_process() runs them (sudoCommands()).
// - DP-307: the Docker installation also gives a server without swap a swap file (ensureSwapCommand()). Coolify does
//   not; cloud VMs (Hetzner's among them) come without swap, and a 1 GB server that runs out of memory stops answering.
import { execBatch, sudoCommands } from "../executor.js";
import { dockerProxyNetworkEnsureCommand } from "../helpers/proxy.js";
import { e } from "../notifications/php.js";
import { CA_COMMON_NAME, CA_VALIDITY_DAYS, caCertificateFileCommands, generateSslCertificate, type GenerateSslCertificateOptions, type GeneratedSslCertificate } from "../ssl/ssl-helper.js";
import { connectionOf, loadServerSsh, validateOS, validateServer, type ServerSsh, type ValidationFlow, type ValidationOutcome } from "./connection.js";
import { runProxyJob, type ProxyJobOps } from "./proxy.js";

/** What is installed: ValidateAndInstall's installationStep. */
export type InstallStep = "prerequisites" | "docker";

/** ValidateAndInstall::$installationStep, as the activity monitor's title names it ("{step} Installation Logs"). */
export const INSTALLATION_STEP: Record<InstallStep, string> = { prerequisites: "Prerequisites", docker: "Docker" };

/** ValidateAndInstall::$max_tries and ValidateAndInstallServerJob::$maxTries. */
export const MAX_INSTALL_TRIES = 3;

/** ValidateAndInstallServerJob: the next validation is dispatched 30 seconds after an installation. */
export const JOB_RETRY_DELAY_SECONDS = 30;

/** How long one installation batch may run on the server (the executor's per-batch timeout). */
export const INSTALL_TIMEOUT_SECONDS = 1200;

export const SERVER_INSTALL_MESSAGES = {
  prerequisitesOsUnsupported: "Server OS type is not supported for automated installation. Please install prerequisites manually.",
  prerequisitesUnsupportedType: "Unsupported OS type for prerequisites installation",
  dockerOsUnsupported:
    'Server OS type is not supported for automated installation. Please install Docker manually before continuing: <a target="_blank" class="underline" href="https://coolify.io/docs/installation#manually">documentation</a>.',
  /** Freeploy's: the toast of a validation that started an installation (Coolify opens its activity monitor). */
  installStarted: (step: InstallStep) => `${INSTALLATION_STEP[step]} installation started. Its output appears below while it runs.`,
} as const;

/** InstallDocker's daemon.json, base64_encode()d byte for byte (the PHP literal's indentation included). */
const DAEMON_CONFIG = btoa('{\n            "log-driver": "json-file",\n            "log-opts": {\n              "max-size": "10m",\n              "max-file": "3"\n            }\n          }');

/**
 * Freeploy (DP-307): the swap file the Docker installation gives a server that has no swap. A POSIX sh script, so that
 * it runs wherever the installation does; every way out of it exits 0, and the line that runs it ends in `|| …`, so it
 * never fails the installation (the batch runs under `sh -e`).
 * - Swap already active (SwapTotal > 0): nothing changes, so a second installation, or a server with its own swap, is
 *   left as it is. An existing /swapfile that is not active is left alone too.
 * - Size: the server's memory, at most SWAP_MAX_MB. Skipped when the root filesystem would keep less than
 *   SWAP_DISK_HEADROOM_MB free after it.
 * - fallocate, else dd; mkswap and swapon. Where swapon refuses the file (a container, btrfs, …) the file is removed.
 * - Kept across reboots in /etc/fstab (once), and vm.swappiness set to SWAP_SWAPPINESS now and in /etc/sysctl.d, so
 *   that the kernel swaps only under pressure.
 */
export const SWAP_MAX_MB = 2048;
export const SWAP_DISK_HEADROOM_MB = 2048;
export const SWAP_SWAPPINESS = 10;
/** DP-333: the script with the swap file's size; null: the server's memory, at most SWAP_MAX_MB (DP-307's). */
export const swapScript = (sizeMb: number | null = null): string =>
  [
    "swap_kb=$(awk '/^SwapTotal:/{print $2}' /proc/meminfo 2>/dev/null)",
    'if [ "${swap_kb:-0}" -gt 0 ] 2>/dev/null; then echo "Swap: already active ($((swap_kb / 1024)) MB), left as it is."; exit 0; fi',
    'if [ -e /swapfile ]; then echo "Swap: /swapfile exists but is not active; left alone."; exit 0; fi',
    ...(sizeMb === null
      ? ["mem_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo 2>/dev/null)", 'size_mb=$(( ${mem_kb:-0} / 1024 ))', `if [ "$size_mb" -gt ${SWAP_MAX_MB} ]; then size_mb=${SWAP_MAX_MB}; fi`]
      : [`size_mb=${Math.trunc(sizeMb)}`]),
    ...SWAP_SCRIPT_REST,
  ].join("\n");

const SWAP_SCRIPT_REST = [
  'if [ "$size_mb" -le 0 ]; then echo "Swap: the memory size could not be read; skipped."; exit 0; fi',
  "free_kb=$(df -Pk / 2>/dev/null | awk 'NR==2{print $4}')",
  `if [ "$(( \${free_kb:-0} / 1024 ))" -lt "$(( size_mb + ${SWAP_DISK_HEADROOM_MB} ))" ]; then echo "Swap: not enough free disk for a \${size_mb} MB swap file; skipped."; exit 0; fi`,
  'echo "Swap: creating a ${size_mb} MB swap file at /swapfile..."',
  'fallocate -l "${size_mb}M" /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count="$size_mb" 2>/dev/null || { rm -f /swapfile; echo "Swap: the swap file could not be written; skipped."; exit 0; }',
  "chmod 600 /swapfile",
  'if ! mkswap /swapfile >/dev/null 2>&1 || ! swapon /swapfile 2>/dev/null; then rm -f /swapfile; echo "Swap: this server does not accept a swap file; skipped."; exit 0; fi',
  "grep -qs '^/swapfile[[:space:]]' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab",
  `sysctl -w vm.swappiness=${SWAP_SWAPPINESS} >/dev/null 2>&1 || true`,
  `if [ -d /etc/sysctl.d ]; then echo 'vm.swappiness=${SWAP_SWAPPINESS}' > /etc/sysctl.d/99-freeploy-swap.conf; fi`,
  'echo "Swap: ${size_mb} MB swap file enabled."',
];

/** DP-307's script: the size from the server's memory. */
export const SWAP_SCRIPT = swapScript();

/**
 * The installation's line that runs SWAP_SCRIPT: one `sh -c '…'`, so that a non-root SSH user's sudo rewriting (DP-162)
 * makes it `sudo sh -c '…'` and leaves it whole; the script inside as base64, so that no quoting reaches into it; and
 * `|| echo` so that it cannot fail the batch.
 */
export const ensureSwapCommand = (sizeMb: number | null = null): string => `sh -c 'echo ${btoa(swapScript(sizeMb))} | base64 -d | sh || echo "Swap: skipped."'`;

/** DP-333: a server's swap settings (deploy.server_swap_settings): the installation's opt-out and the size. */
export interface SwapOptions {
  onInstall: boolean;
  sizeMb: number | null;
}
export const DEFAULT_SWAP_OPTIONS: SwapOptions = { onInstall: true, sizeMb: null };
/** DP-333: the installation's line where the server's settings turn the swap file off. */
export const SWAP_OFF_LINE = "echo 'Swap: not created, turned off in the server settings.'";

/** InstallPrerequisites::handle()'s commands for the server's SUPPORTED_OS entry. */
export function installPrerequisitesCommands(osType: string | false): string[] {
  if (!osType) throw new Error(SERVER_INSTALL_MESSAGES.prerequisitesOsUnsupported);
  let command: string[];
  if (osType.includes("debian")) {
    command = [
      "echo 'Installing Prerequisites...'",
      "apt-get update -y",
      "command -v curl >/dev/null || apt install -y curl",
      "command -v wget >/dev/null || apt install -y wget",
      "command -v git >/dev/null || apt install -y git",
      "command -v jq >/dev/null || apt install -y jq",
    ];
  } else if (osType.includes("rhel")) {
    command = [
      "echo 'Installing Prerequisites...'",
      "command -v curl >/dev/null || dnf install -y curl",
      "command -v wget >/dev/null || dnf install -y wget",
      "command -v git >/dev/null || dnf install -y git",
      "command -v jq >/dev/null || dnf install -y jq",
    ];
  } else if (osType.includes("sles")) {
    command = [
      "echo 'Installing Prerequisites...'",
      "zypper update -y",
      "command -v curl >/dev/null || zypper install -y curl",
      "command -v wget >/dev/null || zypper install -y wget",
      "command -v git >/dev/null || zypper install -y git",
      "command -v jq >/dev/null || zypper install -y jq",
    ];
  } else if (osType.includes("arch")) {
    command = ["echo 'Installing Prerequisites for Arch Linux...'", "pacman -Syu --noconfirm --needed curl wget git jq"];
  } else if (osType.includes("alpine")) {
    command = [
      "echo 'Installing Prerequisites for Alpine Linux...'",
      "sed -i '/^#.*\\/community/s/^#//' /etc/apk/repositories 2>/dev/null || true",
      "apk update",
      "command -v bash >/dev/null || apk add bash",
      "command -v curl >/dev/null || apk add curl",
      "command -v wget >/dev/null || apk add wget",
      "command -v git >/dev/null || apk add git",
      "command -v jq >/dev/null || apk add jq",
    ];
  } else {
    throw new Error(SERVER_INSTALL_MESSAGES.prerequisitesUnsupportedType);
  }
  return [...command, "echo 'Prerequisites installed successfully.'"];
}

const DEBIAN_DOCKER =
  "curl -fsSL https://get.docker.com | sh || (" +
  ". /etc/os-release && " +
  'DOCKER_CODENAME="${UBUNTU_CODENAME:-$VERSION_CODENAME}" && ' +
  'case "$ID:$DOCKER_CODENAME: $ID_LIKE " in raspbian:trixie:*) DOCKER_REPO=debian ;; *" ubuntu "*) DOCKER_REPO=ubuntu ;; *) DOCKER_REPO=$ID ;; esac && ' +
  "install -m 0755 -d /etc/apt/keyrings && " +
  "curl -fsSL https://download.docker.com/linux/${DOCKER_REPO}/gpg -o /etc/apt/keyrings/docker.asc && " +
  "chmod a+r /etc/apt/keyrings/docker.asc && " +
  'echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${DOCKER_REPO} ${DOCKER_CODENAME} stable" > /etc/apt/sources.list.d/docker.list && ' +
  "apt-get update && " +
  "apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin" +
  ")";
const RHEL_DOCKER =
  "curl -fsSL https://get.docker.com | sh || (" +
  "dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo && " +
  "dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin && " +
  "systemctl start docker && " +
  "systemctl enable docker" +
  ")";
const SUSE_DOCKER =
  "curl -fsSL https://get.docker.com | sh || (" +
  "zypper addrepo https://download.docker.com/linux/sles/docker-ce.repo && " +
  "zypper refresh && " +
  "zypper install -y --no-confirm docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin && " +
  "systemctl start docker && " +
  "systemctl enable docker" +
  ")";
const ARCH_DOCKER = "pacman -Syu --noconfirm --needed docker docker-compose && systemctl enable docker.service && systemctl start docker.service";
const ALPINE_DOCKER = "apk update && apk add docker docker-cli-buildx docker-cli-compose && mkdir -p /etc/docker";
const GENERIC_DOCKER = "curl -fsSL https://get.docker.com | sh";

/** InstallDocker::handle()'s commands after its checks: the install per OS, daemon.json merged, the restart, the network. */
export function installDockerCommands(osType: string | false, swarm: boolean, swap: SwapOptions = DEFAULT_SWAP_OPTIONS): string[] {
  if (!osType) throw new Error(SERVER_INSTALL_MESSAGES.dockerOsUnsupported);
  const install = osType.includes("debian")
    ? DEBIAN_DOCKER
    : osType.includes("rhel")
      ? RHEL_DOCKER
      : osType.includes("sles")
        ? SUSE_DOCKER
        : osType.includes("arch")
          ? ARCH_DOCKER
          : osType.includes("alpine")
            ? ALPINE_DOCKER
            : GENERIC_DOCKER;
  const openRc = osType.includes("alpine");
  return [
    "echo 'Installing Docker Engine...'",
    install,
    // DP-307: a swap file where the server has none (never fails the installation); DP-333: unless the server's
    // settings turn it off, of the size they set.
    swap.onInstall ? ensureSwapCommand(swap.sizeMb) : SWAP_OFF_LINE,
    "echo 'Configuring Docker Engine (merging existing configuration with the required)...'",
    'test -s /etc/docker/daemon.json && cp /etc/docker/daemon.json "/etc/docker/daemon.json.original-$(date +"%Y%m%d-%H%M%S")"',
    `test ! -s /etc/docker/daemon.json && echo '${DAEMON_CONFIG}' | base64 -d | tee /etc/docker/daemon.json > /dev/null`,
    `echo '${DAEMON_CONFIG}' | base64 -d | tee /etc/docker/daemon.json.coolify > /dev/null`,
    "jq . /etc/docker/daemon.json.coolify | tee /etc/docker/daemon.json.coolify.pretty > /dev/null",
    "mv /etc/docker/daemon.json.coolify.pretty /etc/docker/daemon.json.coolify",
    "jq -s '.[0] * .[1]' /etc/docker/daemon.json.coolify /etc/docker/daemon.json | tee /etc/docker/daemon.json.appended > /dev/null",
    "mv /etc/docker/daemon.json.appended /etc/docker/daemon.json",
    "echo 'Restarting Docker Engine...'",
    ...(openRc ? ["rc-update add docker default", "rc-service docker restart"] : ["systemctl enable docker >/dev/null 2>&1 || true", "systemctl restart docker"]),
    ...(swarm ? ["docker network create --attachable --driver overlay coolify-overlay >/dev/null 2>&1 || true"] : [dockerProxyNetworkEnsureCommand("coolify"), "echo 'Done!'"]),
  ];
}

/** What an installation reads and writes besides the server's rows (ServerSsh). */
export interface InstallStore {
  /** $server->sslCertificates()->where('is_ca_certificate', true)->exists() */
  hasCaCertificate(): Promise<boolean>;
  /** SslHelper::generateSslCertificate(serverId: …, isCaCertificate: true)'s rows. */
  storeCaCertificate(generated: GeneratedSslCertificate): Promise<void>;
  /** StandaloneDocker::where('server_id', …)->count() == 0 → create(name coolify, network coolify). */
  ensureDefaultDestination(): Promise<void>;
  /** The installation's output, appended to validation_logs. */
  appendLog(text: string): Promise<void>;
  /** DP-333: the server's swap settings (deploy.server_swap_settings); the defaults when absent. */
  swapOptions?(): Promise<SwapOptions>;
}

export interface InstallDeps {
  ssh: ServerSsh;
  store: InstallStore;
  now?: () => Date;
  /** SslHelper::generateSslCertificate(); replaceable in tests. */
  generateCertificate?: (options: GenerateSslCertificateOptions) => Promise<GeneratedSslCertificate>;
  /** The clock of the output's flushes, in milliseconds. */
  clock?: () => number;
}

/** The installation's output as it arrives, written in pieces: at most one write every two seconds while it runs. */
function logWriter(append: (text: string) => Promise<void>, clock: () => number) {
  let pending: string[] = [];
  let last = clock();
  let chain: Promise<void> = Promise.resolve();
  const flush = () => {
    if (!pending.length) return;
    const text = pending.join("\n") + "\n";
    pending = [];
    last = clock();
    chain = chain.then(() => append(text)).catch(() => undefined);
  };
  return {
    line(line: string) {
      pending.push(line);
      if (clock() - last >= 2000) flush();
    },
    async done() {
      flush();
      await chain;
    },
  };
}

/**
 * InstallPrerequisites / InstallDocker: the commands run as one batch (remote_process), their output in the server's
 * validation_logs. Throws what the actions throw (an OS that cannot be installed automatically, no private key);
 * a batch that fails is not an error here — the next validation decides, as the activity's end does in Coolify.
 */
export async function installOnServer(deps: InstallDeps, step: InstallStep): Promise<{ exitCode: number }> {
  const state = await loadServerSsh(deps.ssh);
  const osType = await validateOS(deps.ssh, state);
  let commands: string[];
  if (step === "prerequisites") commands = installPrerequisitesCommands(osType);
  else {
    const swap = (await deps.store.swapOptions?.()) ?? DEFAULT_SWAP_OPTIONS;
    commands = installDockerCommands(osType, Boolean(state.row.is_swarm_manager) || Boolean(state.row.is_swarm_worker), swap);
    const conn = connectionOf(state);
    if (!(await deps.store.hasCaCertificate())) {
      const generated = await (deps.generateCertificate ?? generateSslCertificate)({ commonName: CA_COMMON_NAME, isCaCertificate: true, validityDays: CA_VALIDITY_DAYS, now: (deps.now ?? (() => new Date()))() });
      await deps.store.storeCaCertificate(generated);
      // remote_process(caCertificateFileCommands(…)): its own activity, whose output Coolify does not show here.
      if (conn) await execBatch(deps.ssh.fetcher, conn, sudoCommands(conn, caCertificateFileCommands(generated.sslCertificate)));
    }
    await deps.store.ensureDefaultDestination();
  }
  const conn = connectionOf(state);
  if (!conn) throw new Error("The private key of this server was not found.");
  const log = logWriter((text) => deps.store.appendLog(text), deps.clock ?? Date.now);
  try {
    // remote_process(): DP-162: with sudo for a non-root SSH user.
    const r = await execBatch(deps.ssh.fetcher, conn, sudoCommands(conn, commands), INSTALL_TIMEOUT_SECONDS, (_stream, line) => log.line(line));
    if (r.error) log.line(r.error);
    return { exitCode: r.exitCode };
  } finally {
    await log.done();
  }
}

/** A Workflow instance id: the server's uuid and the time (at most 64 characters of [A-Za-z0-9_-]). */
export const installInstanceId = (serverUuid: string, now: Date): string => `install-${serverUuid}-${now.getTime()}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);

/** What starts an installation: one Workflow instance (servers/install-workflow.ts). */
export interface InstallJob {
  flow: Exclude<ValidationFlow, "action">;
  step: InstallStep;
  /** ValidateAndInstall's number_of_tries / the job's numberOfTries when the installation starts. */
  tries: number;
}

/** The Workflow's steps, as runInstallJob() uses them (WorkflowStep's do and sleep). */
export interface InstallSteps {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  sleep(name: string, seconds: number): Promise<void>;
}

/** What runInstallJob() runs in its steps, each over rows read fresh. */
export interface InstallJobOps {
  install(step: InstallStep): Promise<void>;
  /**
   * The validation with installation, at `tries`: the next installation it asks for, null when it ended, or "proxy"
   * when it passed and the proxy is to start (DP-129: StartProxy::dispatch, run here as the `proxy` steps).
   */
  validate(tries: number): Promise<InstallStep | "proxy" | null>;
  /** The proxy's start after the validation (servers/proxy.ts). */
  proxy?: ProxyJobOps;
  /** An installation that threw: its message saved as the flow saves it; is_validating false. */
  failed(message: string): Promise<void>;
  /** The loop ended: is_validating false. */
  finish(): Promise<void>;
}

/**
 * The installation loop: install, validate again (the job 30 seconds later), and install what is still missing,
 * until the validation passes, fails, or gives up after MAX_INSTALL_TRIES installations.
 */
export async function runInstallJob(steps: InstallSteps, ops: InstallJobOps, job: InstallJob): Promise<void> {
  let next: InstallStep | "proxy" | null = job.step;
  let tries = job.tries;
  while (next !== null && next !== "proxy") {
    const step: InstallStep = next;
    const error = await steps.do(`install ${step} ${tries}`, async () => {
      try {
        await ops.install(step);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    if (error !== null) {
      await steps.do(`failed ${tries}`, async () => {
        await ops.failed(error);
        return null;
      });
      return;
    }
    tries += 1;
    if (job.flow === "job") await steps.sleep(`retry ${tries}`, JOB_RETRY_DELAY_SECONDS);
    next = await steps.do(`validate ${tries}`, () => ops.validate(tries));
  }
  await steps.do("finish", async () => {
    await ops.finish();
    return null;
  });
  if (next === "proxy" && ops.proxy) await runProxyJob(steps, ops.proxy, "start");
}

/** The server's steps without the rate limit: the Workflow's connections are not user attempts. */
export function withoutLimiter(ssh: ServerSsh): ServerSsh {
  const rest = { ...ssh };
  delete rest.limiter;
  return rest;
}

/** The validation of the Workflow's validate step: validateServer() with installation, at `tries`. */
export async function validateAfterInstall(ssh: ServerSsh, flow: InstallJob["flow"], tries: number): Promise<{ outcome: ValidationOutcome; next: InstallStep | null }> {
  // The Workflow's own validations are not user attempts: the rate limit counted the request that started it.
  const outcome = await validateServer(withoutLimiter(ssh), flow, true, { tries, continueInstall: true });
  return { outcome, next: outcome.ok && outcome.install ? outcome.install : null };
}

/** What an installation that threw leaves in validation_logs: the job's "An error occurred…", the modal's message. */
export function installFailureLog(flow: InstallJob["flow"], message: string): string {
  return flow === "job" ? "An error occurred during validation: " + e(message) : message;
}
