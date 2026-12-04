// DP-222: the GitHub runners page and InstallSysbox — the labels, the App's readiness, the form's rules and messages,
// the runner group asked of GitHub (headers, bodies, Coolify's errors), toggleEnabled() and cancel(), the Sysbox checks
// and commands. Expected values are read off Coolify 91b7e3e's PHP (app/Livewire/Server/GithubRunners.php,
// app/Actions/Server/InstallSysbox.php, app/Services/GithubRunner/GithubRunnerApi.php); the emitter that would record
// them as goldens could not be run here (see IMPLEMENTATION-STATUS.md, DP-222).
import {
  daemonConfigWithNetworkSettings,
  GithubRunnerApi,
  isKernelSupported,
  matchesLabels,
  missingRunnerRequirements,
  parseLabels,
  prepareSysboxInstall,
  registeredLabels,
  runnerStatusLabel,
  RUNNER_STATUSES,
  SYSBOX_INSTALLED_CHECK,
  sysboxInstallCommands,
  sysboxInstalledFrom,
  type RunnerApiApp,
} from "@deploy-core-worker/servers/github-runners";
import {
  cancelRunner,
  formOf,
  installSysbox,
  runnerPage,
  submitRunnerForm,
  toggleRunners,
  type ConfigFields,
  type RunnerAppRow,
  type RunnerConfigRow,
  type RunnerExecutionRow,
  type RunnerPageDeps,
  type RunnerServer,
  phpLooseEquals,
  runnerChangedFields,
} from "@deploy-core-worker/servers/github-runners-page";
import { dispatchSysboxInstall, isSysboxInstallOf, sysboxInstallActivity, sysboxInstallInstanceId, sysboxInstallLog } from "@deploy-core-worker/servers/sysbox-install-job";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverShow } from "@deploy-core-worker/servers/service";
import type { DeployServerRow } from "@saas/db/deploy";

const READY = { organization: "acme", organization_self_hosted_runners: "write", actions: "read", webhook_events: ["workflow_job"] };

describe("labels", () => {
  it("registers self-hosted and linux before the custom labels, in lower case, once", () => {
    expect(registeredLabels(["Coolify", "gpu", "linux"])).toEqual(["self-hosted", "linux", "coolify", "gpu"]);
    expect(registeredLabels(null)).toEqual(["self-hosted", "linux"]);
  });
  it("matches a job that asks for a custom label and only for registered ones", () => {
    expect(matchesLabels(["coolify"], ["self-hosted", "coolify"])).toBe(true);
    expect(matchesLabels(["coolify"], ["self-hosted", "linux"])).toBe(false);
    expect(matchesLabels(["coolify"], ["coolify", "x64"])).toBe(false);
    expect(matchesLabels(["coolify", "gpu"], ["COOLIFY", "Linux"])).toBe(true);
    expect(matchesLabels(["coolify"], [])).toBe(false);
  });
  it("parses the form's labels as parseLabels() does", () => {
    expect(parseLabels("Coolify, self-hosted, gpu")).toEqual(["coolify", "gpu"]);
    // filter() drops "0"; unique() compares numeric strings as numbers.
    expect(parseLabels("0, 10, 1e1, coolify, Coolify")).toEqual(["10", "coolify"]);
    expect(parseLabels("gpu,  ,big.box_1, GPU")).toEqual(["gpu", "big.box_1"]);
    expect(() => parseLabels("self-hosted, linux, X64")).toThrow('Add at least one custom label, for example "coolify". Freeploy only takes jobs that ask for a custom label.');
    expect(() => parseLabels("coolify;rm -rf /")).toThrow('The label "coolify;rm -rf /" can only contain letters, numbers, dots, dashes, and underscores.');
    expect(() => parseLabels("coolify, -gpu")).toThrow('The label "-gpu" can only contain');
    expect(() => parseLabels(", ,")).toThrow("Add at least one custom label");
  });
});

describe("the App's readiness and the statuses", () => {
  it("lists what an App misses, in Coolify's words", () => {
    expect(missingRunnerRequirements({ organization: null, organization_self_hosted_runners: null, actions: null, webhook_events: null })).toEqual([
      "An organization (runners are registered at organization level)",
      'Organization permission "Self-hosted runners": write',
      'Repository permission "Actions": read',
      'Webhook event "Workflow job"',
    ]);
    expect(missingRunnerRequirements({ organization: "acme", organization_self_hosted_runners: "write", actions: "write", webhook_events: '["push","workflow_job"]' })).toEqual([]);
  });
  it("labels the statuses", () => {
    expect(RUNNER_STATUSES.map(runnerStatusLabel)).toEqual(["Queued", "Provisioning", "Waiting for job", "Running", "Completed", "Failed", "Cancelled", "Timed out"]);
  });
});

describe("InstallSysbox", () => {
  it("checks the kernel version", () => {
    expect(["5.15.0-91-generic", "5.12.0", "6.1", "10.1.2"].map(isKernelSupported)).toEqual([true, true, true, true]);
    expect(["5.4.0-169-generic", "5.9.16", "linux"].map(isKernelSupported)).toEqual([false, false, false]);
  });
  const pools = [...Array.from({ length: 15 }, (_, i) => ({ base: `172.${17 + i}.0.0/16`, size: 16 })), { base: "192.168.0.0/16", size: 20 }];
  it("writes Docker's network settings into the daemon configuration", () => {
    expect(daemonConfigWithNetworkSettings(null, "172.17.0.1 172.17.0.0/16")).toBe(JSON.stringify({ bip: "172.17.0.1/16", "default-address-pools": pools }, null, 4) + "\n");
    const kept = daemonConfigWithNetworkSettings('{"log-driver": "json-file", "ratio": 1.0, "empty": {}, "list": [], "path": "/var/lib/docker", "name": "Dépôt", "bip": ""}', " 10.10.0.1 10.10.0.0/24\n")!;
    expect(kept.startsWith('{\n    "log-driver": "json-file",\n    "ratio": 1,\n    "empty": {},\n    "list": [],\n    "path": "/var/lib/docker",\n    "name": "D\\u00e9p\\u00f4t",\n    "bip": "10.10.0.1/24",\n    "default-address-pools": [\n')).toBe(true);
    expect(daemonConfigWithNetworkSettings('{"bip": "10.0.0.1/24", "default-address-pools": [{"base": "10.20.0.0/16", "size": 24}]}', "")).toBeNull();
    expect(daemonConfigWithNetworkSettings('{"bip": "10.0.0.1/24"}', "garbage")).toBe(JSON.stringify({ bip: "10.0.0.1/24", "default-address-pools": pools }, null, 4) + "\n");
    expect(() => daemonConfigWithNetworkSettings("[1, 2]", "172.17.0.1 172.17.0.0/16")).toThrow("/etc/docker/daemon.json is not a valid JSON object. Fix it, then install Sysbox again.");
    expect(() => daemonConfigWithNetworkSettings("{log-driver", "x")).toThrow("is not a valid JSON object");
    expect(() => daemonConfigWithNetworkSettings("{}", "172.17.0.1")).toThrow("Could not read the address of the default Docker bridge network.");
  });
  it("installs the pinned package", () => {
    const config = '{\n    "bip": "172.17.0.1/16"\n}\n';
    expect(sysboxInstallCommands("amd64", config)).toEqual([
      "echo 'Installing Sysbox 0.7.1.'",
      "echo 'Saving the current Docker network settings in /etc/docker/daemon.json so that Docker does not restart.'",
      "mkdir -p /etc/docker",
      "cp /etc/docker/daemon.json /etc/docker/daemon.json.before-sysbox 2>/dev/null || true",
      `echo ${Buffer.from(config).toString("base64")} | base64 -d | tee /etc/docker/daemon.json > /dev/null`,
      "echo 'Downloading the Sysbox package.'",
      "curl -fsSL -o /tmp/sysbox-ce_0.7.1_amd64.deb https://github.com/nestybox/sysbox/releases/download/v0.7.1/sysbox-ce_0.7.1.linux_amd64.deb",
      "echo '9d6d5484f980d0a17f86c492c1262015c2afb66280bdb97215b79fde6a0261c5  /tmp/sysbox-ce_0.7.1_amd64.deb' | sha256sum -c -",
      "echo 'Installing the Sysbox package. Docker reloads its configuration, running containers are not restarted.'",
      "DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 update",
      "DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=300 install -y fuse3 /tmp/sysbox-ce_0.7.1_amd64.deb",
      "rm -f /tmp/sysbox-ce_0.7.1_amd64.deb",
      "systemctl is-active --quiet sysbox-mgr sysbox-fs",
      "test -x /usr/bin/fusermount3",
      "docker info --format '{{range $name, $runtime := .Runtimes}}{{$name}} {{end}}' | grep -qw sysbox-runc",
      "echo 'Sysbox is installed.'",
    ]);
    expect(sysboxInstallCommands("arm64", null)[1]).toBe("echo 'Downloading the Sysbox package.'");
    expect(SYSBOX_INSTALLED_CHECK).toBe("systemctl is-active --quiet sysbox-mgr sysbox-fs && test -x /usr/bin/fusermount3 && docker info --format '{{range $name, $runtime := .Runtimes}}{{$name}} {{end}}'");
    expect(sysboxInstalledFrom("io.containerd.runc.v2 runc sysbox-runc ")).toBe(true);
    expect(sysboxInstalledFrom("io.containerd.runc.v2 runc ")).toBe(false);
    expect(sysboxInstalledFrom(null)).toBe(false);
  });
  it("refuses servers it cannot install on", async () => {
    const answers = (a: Record<string, string>) => async (command: string) => Object.entries(a).find(([k]) => command.includes(k))?.[1] ?? "";
    await expect(prepareSysboxInstall(answers({}))).rejects.toThrow("Automatic Sysbox installation is only available on Debian and Ubuntu servers.");
    await expect(prepareSysboxInstall(answers({ "apt-get": "/usr/bin/apt-get", dpkg: "armhf" }))).rejects.toThrow("Sysbox packages are not available for the armhf architecture.");
    await expect(prepareSysboxInstall(answers({ "apt-get": "/usr/bin/apt-get", dpkg: "amd64", uname: "5.4.0-169-generic" }))).rejects.toThrow("Sysbox needs Linux kernel 5.12 or newer. This server runs 5.4.0-169-generic.");
    const ok = await prepareSysboxInstall(answers({ "apt-get": "/usr/bin/apt-get", dpkg: "arm64", uname: "5.15.0", cat: '{"bip":"10.0.0.1/24","default-address-pools":[{"base":"10.20.0.0/16","size":24}]}' }));
    expect(ok).toEqual({ architecture: "arm64", daemonConfig: null });
  });
});

// ── The page ────────────────────────────────────────────────────────────────────────────────────────────────

interface Sent {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function app(n: number, over: Partial<RunnerAppRow> = {}): RunnerAppRow {
  return { id: String(n), uuid: `app${String(n).padStart(22, "0")}`, name: `runner-app-${n}`, runner_group_id: null, ...READY, ...over };
}

function serverOf(role: "build" | "both" | "deployment", ip = "203.0.113.11"): RunnerServer {
  const row = { id: "7", uuid: "s1parityserveruuid000001", name: "parity-server-1", ip, server_role: role, is_build_server: role === "build", is_reachable: true, is_usable: true, force_disabled: false, proxy: {}, server_metadata: null } as unknown as DeployServerRow;
  return { id: "7", show: serverShow(row), canBuild: role !== "deployment", isBuildServer: role === "build" };
}

function world(opts: { apps?: RunnerAppRow[]; config?: Partial<RunnerConfigRow> | null; executions?: Array<Partial<RunnerExecutionRow>>; http?: Record<string, Array<{ status: number; body?: unknown }>>; ssh?: Record<string, string | null> } = {}) {
  const apps = opts.apps ?? [app(1)];
  const sent: Sent[] = [];
  let config: RunnerConfigRow | null = opts.config === undefined || opts.config === null ? null : ({ id: "1", uuid: "cfg1", server_id: "7", github_app_id: apps[0]!.id, labels: ["coolify"], is_enabled: true, is_dedicated: false, allow_pull_requests: false, max_runners: 2, docker_mode: "none", runner_image: null, cpu_limit: null, memory_limit: null, capacity_wait_timeout: 60, idle_timeout: 10, job_timeout: 360, ...opts.config } as RunnerConfigRow);
  const executions: RunnerExecutionRow[] = (opts.executions ?? []).map((e, i) => ({ id: String(i + 1), uuid: `exe${String(i + 1).padStart(22, "0")}`, github_app_id: apps[0]!.id, github_runner_config_id: null, server_id: null, status: "queued", trigger_workflow_job_id: 7000 + i, workflow_job_id: null, workflow_job_html_url: null, workflow_name: null, job_name: null, repository_full_name: null, labels: ["self-hosted", "coolify"], is_pull_request: false, runner_name: null, runner_id: null, conclusion: null, error_message: null, provision_attempts: 0, queued_at: null, ready_at: null, started_at: null, completed_at: null, created_at: "2026-11-20 10:00:00", updated_at: null, ...e }) as RunnerExecutionRow);
  const cleaned: string[] = [];
  const queued: string[] = [];
  const ssh: string[] = [];
  const installs: Array<[string, string | null]> = [];
  const used = new Map<string, number>();
  const deps: RunnerPageDeps = {
    store: {
      apps: async () => apps,
      config: async () => config,
      saveConfig: async (_serverId, f: ConfigFields) => void (config = { id: config?.id ?? "1", uuid: config?.uuid ?? "cfg1", server_id: "7", is_enabled: config?.is_enabled ?? true, ...f }),
      setEnabled: async (_id, enabled) => void (config = { ...config!, is_enabled: enabled }),
      idleExecutions: async () => executions.filter((e) => e.status === "idle" && e.github_runner_config_id === config?.id),
      recentExecutions: async (serverId, appId) => executions.filter((e) => e.server_id === serverId || (e.server_id === null && e.status === "queued" && e.github_app_id === appId)).reverse(),
      scopedExecution: async (serverId, appId, uuid) => executions.find((e) => e.uuid === uuid && (e.server_id === serverId || (e.server_id === null && e.status === "queued" && e.github_app_id === appId))) ?? null,
      finish: async (id, status, message) => {
        const e = executions.find((x) => x.id === id)!;
        Object.assign(e, { status, error_message: message, completed_at: e.completed_at ?? "2026-11-20 10:11:12" });
      },
    },
    api: async (a) => {
      const apiApp: RunnerApiApp = { id: a.id, uuid: a.uuid, runner_group_id: a.runner_group_id, name: a.name, organization: a.organization, api_url: "https://api.github.com", html_url: "https://github.com", app_id: 1, installation_id: 2, is_public: false, privateKey: null };
      return new GithubRunnerApi(apiApp, {
        http: {
          fetch: async (url, init) => {
            sent.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
            const key = `${init.method} ${url}`;
            const n = (used.get(key) ?? 0) + 1;
            used.set(key, n);
            const seq = opts.http?.[key] ?? [{ status: 599, body: { message: "unexpected" } }];
            const r = seq[n - 1] ?? seq[seq.length - 1]!;
            return new Response(r.body === undefined ? "" : JSON.stringify(r.body), { status: r.status });
          },
        },
        token: async () => "ghs_token",
        saveRunnerGroup: async (id, groupId) => void (apps.find((x) => x.id === id)!.runner_group_id = groupId),
      });
    },
    remote: async (command) => {
      ssh.push(command);
      const hit = Object.entries(opts.ssh ?? {}).find(([k]) => command.includes(k));
      return hit ? hit[1] : "";
    },
    cleanup: async (e) => void cleaned.push(e.uuid),
    dispatchQueued: async (id) => void queued.push(String(id)),
    startSysboxInstall: async (architecture, daemonConfig) => (installs.push([architecture, daemonConfig]), true),
  };
  return { deps, sent, apps, executions, cleaned, queued, ssh, installs, get config() { return config; } };
}

const GROUPS = "https://api.github.com/orgs/acme/actions/runner-groups";

describe("mount()", () => {
  it("picks the first ready App for a new configuration, else the first App", () => {
    expect(formOf(null, [app(1, { organization_self_hosted_runners: null }), app(2)]).githubAppId).toBe("2");
    expect(formOf(null, [app(1, { actions: null })]).githubAppId).toBe("1");
    expect(formOf(null, [])).toMatchObject({ githubAppId: null, labels: "coolify", maxRunners: 2, dockerMode: "none", capacityWaitTimeout: 60, idleTimeout: 10, jobTimeout: 360 });
  });
  it("shows a stored configuration and its recent runners", async () => {
    const w = world({ config: { labels: ["coolify", "gpu"], max_runners: 4, docker_mode: "dind" }, executions: [{ status: "completed", server_id: "7", conclusion: "success", workflow_name: "CI", job_name: "test", repository_full_name: "acme/app", workflow_job_html_url: "https://github.com/acme/app/actions/runs/1/job/2" }, { status: "queued" }, { status: "running", server_id: "8" }, { status: "timed_out", server_id: "7", workflow_job_html_url: "http://github.com/x" }] });
    const page = await runnerPage(w.deps, serverOf("build"), true);
    expect(page.form).toMatchObject({ githubAppId: "1", labels: "coolify, gpu", maxRunners: 4, dockerMode: "dind" });
    expect(page.apps).toEqual([{ id: "1", uuid: "app0000000000000000000001", label: "runner-app-1 (acme)", missing: [] }]);
    expect(page.executions!.map((e) => [e.uuid.slice(-1), e.label, e.badge, e.url, e.workflow, e.isActive])).toEqual([
      ["4", "Timed out", "error", null, null, false],
      ["2", "Queued", "warning", null, null, true],
      ["1", "Completed", "success", "https://github.com/acme/app/actions/runs/1/job/2", "CI / test", false],
    ]);
  });
  it("lists no runners while runners are disabled", async () => {
    expect((await runnerPage(world({ config: { is_enabled: false } }).deps, serverOf("build"), true)).executions).toBeNull();
  });
});

describe("submit()", () => {
  it("creates the runner group and saves the settings", async () => {
    const w = world({ http: { [`POST ${GROUPS}`]: [{ status: 201, body: { id: 55, default: false } }] } });
    const r = await submitRunnerForm(w.deps, serverOf("build"), { labels: "Coolify, self-hosted, gpu", memoryLimit: "4G" }, formOf(null, w.apps));
    expect(r.errors).toEqual([]);
    expect(r.toasts).toEqual([{ type: "success", message: "GitHub runner settings saved." }]);
    expect(w.sent).toEqual([
      {
        method: "POST",
        url: GROUPS,
        headers: { "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github.v3+json", Authorization: "Bearer ghs_token", "User-Agent": "Freeploy", "Content-Type": "application/json" },
        body: { name: "Freeploy app0000000000000000000001", visibility: "all", allows_public_repositories: true },
      },
    ]);
    expect(w.apps[0]!.runner_group_id).toBe(55);
    expect(w.config).toMatchObject({ labels: ["coolify", "gpu"], memory_limit: "4g", cpu_limit: null, runner_image: null, docker_mode: "none", max_runners: 2, allow_pull_requests: false });
  });
  it("keeps an existing group and warns about the Default group", async () => {
    const w = world({ apps: [app(1, { runner_group_id: 1 })], http: { [`GET ${GROUPS}/1`]: [{ status: 200, body: { id: 1, default: true } }] } });
    const r = await submitRunnerForm(w.deps, serverOf("build"), {}, formOf(null, w.apps));
    expect(r.toasts).toEqual([
      { type: "warning", message: "Runners use the Default runner group of the organization. Check which repositories can use that group on GitHub." },
      { type: "success", message: "GitHub runner settings saved." },
    ]);
    expect(w.sent.map((s) => `${s.method} ${s.url}`)).toEqual([`GET ${GROUPS}/1`]);
  });
  it("creates a new group when the stored one is gone", async () => {
    const w = world({ apps: [app(1, { runner_group_id: 77 })], http: { [`GET ${GROUPS}/77`]: [{ status: 404, body: { message: "Not Found" } }], [`POST ${GROUPS}`]: [{ status: 201, body: { id: 78 } }] } });
    await submitRunnerForm(w.deps, serverOf("build"), {}, formOf(null, w.apps));
    expect(w.apps[0]!.runner_group_id).toBe(78);
  });
  it("answers GitHub's refusal and saves nothing", async () => {
    const read = world({ apps: [app(1, { runner_group_id: 77 })], http: { [`GET ${GROUPS}/77`]: [{ status: 403, body: { message: "Resource not accessible by integration" } }] } });
    expect((await submitRunnerForm(read.deps, serverOf("build"), {}, formOf(null, read.apps))).toasts).toEqual([{ type: "error", message: "Could not read the runner group: Resource not accessible by integration" }]);
    expect(read.config).toBeNull();
    const create = world({ http: { [`POST ${GROUPS}`]: [{ status: 500 }] } });
    expect((await submitRunnerForm(create.deps, serverOf("build"), {}, formOf(null, create.apps))).toasts).toEqual([{ type: "error", message: "Could not create a runner group: HTTP 500" }]);
    expect(create.config).toBeNull();
  });
  it("saves an App that is not ready with a warning", async () => {
    const w = world({ apps: [app(1, { webhook_events: ["push"] })] });
    const r = await submitRunnerForm(w.deps, serverOf("build"), {}, formOf(null, w.apps));
    expect(r.toasts.map((t) => t.type)).toEqual(["warning", "success"]);
    expect(r.toasts[0]!.message).toBe("The GitHub App is not ready for runners. Freeploy cannot take workflow jobs until you update its permissions on GitHub.");
    expect(w.sent).toEqual([]);
  });
  it("answers the rules' messages", async () => {
    const w = world();
    const r = await submitRunnerForm(w.deps, serverOf("build"), { maxRunners: 0, cpuLimit: "2 --privileged", memoryLimit: "4g; reboot", runnerImage: "bad image; reboot", capacityWaitTimeout: 2000, idleTimeout: 0, jobTimeout: 7201, dockerMode: "weird", githubAppId: "9" }, formOf(null, w.apps));
    expect(Object.fromEntries(r.errors)).toEqual({
      githubAppId: ["The selected github app id is invalid."],
      maxRunners: ["The max runners field must be at least 1."],
      dockerMode: ["The selected docker mode is invalid."],
      runnerImage: ["The runner image format is invalid. Use image:tag or image@sha256:hash format."],
      cpuLimit: ["The cpu limit field format is invalid."],
      memoryLimit: ["The memory limit field format is invalid."],
      capacityWaitTimeout: ["The capacity wait timeout field must not be greater than 1440."],
      idleTimeout: ["The idle timeout field must be at least 1."],
      jobTimeout: ["The job timeout field must not be greater than 7200."],
    });
    expect(Object.fromEntries((await submitRunnerForm(w.deps, serverOf("build"), { githubAppId: null, labels: "" }, formOf(null, w.apps))).errors)).toEqual({
      githubAppId: ["The github app id field is required."],
      labels: ["The labels field is required."],
    });
    expect(Object.fromEntries((await submitRunnerForm(w.deps, serverOf("build"), { labels: "self-hosted" }, formOf(null, w.apps))).errors)).toEqual({ labels: ['Add at least one custom label, for example "coolify". Freeploy only takes jobs that ask for a custom label.'] });
    expect(w.config).toBeNull();
  });
  it("needs Sysbox for the isolated Docker mode", async () => {
    const missing = world({ ssh: { "sysbox-mgr": "io.containerd.runc.v2 runc " } });
    expect(Object.fromEntries((await submitRunnerForm(missing.deps, serverOf("build"), { dockerMode: "sysbox" }, formOf(null, missing.apps))).errors)).toEqual({ dockerMode: ["Sysbox is not installed on this server. Install it, then save again."] });
    const installed = world({ ssh: { "sysbox-mgr": "io.containerd.runc.v2 runc sysbox-runc " }, http: { [`POST ${GROUPS}`]: [{ status: 201, body: { id: 5 } }] } });
    await submitRunnerForm(installed.deps, serverOf("build"), { dockerMode: "sysbox" }, formOf(null, installed.apps));
    expect(installed.ssh).toEqual([SYSBOX_INSTALLED_CHECK]);
    expect(installed.config?.docker_mode).toBe("sysbox");
  });
  it("needs a server that can build", async () => {
    const w = world();
    expect((await submitRunnerForm(w.deps, serverOf("deployment"), {}, formOf(null, w.apps))).toasts).toEqual([{ type: "error", message: "GitHub Actions runners need a server with the Builds only or Deployments and builds role." }]);
    expect(w.config).toBeNull();
  });
  it("does not ask GitHub for a disabled configuration", async () => {
    const w = world({ config: { is_enabled: false, labels: ["old"] } });
    const r = await submitRunnerForm(w.deps, serverOf("build"), { labels: "new, other", maxRunners: 3, runnerImage: " ", cpuLimit: "1.5" }, formOf(w.config, w.apps));
    expect(r.toasts).toEqual([{ type: "success", message: "GitHub runner settings saved." }]);
    expect(w.sent).toEqual([]);
    expect(w.config).toMatchObject({ labels: ["new", "other"], max_runners: 3, cpu_limit: "1.5", runner_image: null, is_enabled: false });
  });
});

describe("toggleEnabled()", () => {
  it("saves the form on the first enable", async () => {
    const w = world({ http: { [`POST ${GROUPS}`]: [{ status: 201, body: { id: 55 } }] } });
    expect((await toggleRunners(w.deps, serverOf("build"), {}, formOf(null, w.apps))).toasts).toEqual([{ type: "success", message: "GitHub runner settings saved." }]);
    expect(w.config?.is_enabled).toBe(true);
  });
  it("disables, cancelling the idle runners and cleaning them up", async () => {
    const w = world({ config: {}, executions: [{ status: "idle", server_id: "7", github_runner_config_id: "1" }, { status: "running", server_id: "7", github_runner_config_id: "1" }, { status: "queued" }] });
    expect((await toggleRunners(w.deps, serverOf("build"), {}, formOf(w.config, w.apps))).toasts).toEqual([{ type: "success", message: "GitHub runners disabled. Running jobs continue until they finish." }]);
    expect(w.config?.is_enabled).toBe(false);
    expect(w.executions.map((e) => [e.status, e.error_message])).toEqual([
      ["cancelled", "Runners were disabled on this server."],
      ["running", null],
      ["queued", null],
    ]);
    expect(w.cleaned).toEqual(["exe0000000000000000000001"]);
  });
  it("enables, preparing the group and provisioning the queued jobs", async () => {
    const w = world({ apps: [app(1, { runner_group_id: 77 })], config: { is_enabled: false }, http: { [`GET ${GROUPS}/77`]: [{ status: 200, body: { id: 77, default: true } }] } });
    expect((await toggleRunners(w.deps, serverOf("build"), {}, formOf(w.config, w.apps))).toasts.map((t) => t.message)).toEqual([
      "Runners use the Default runner group of the organization. Check which repositories can use that group on GitHub.",
      "GitHub runners enabled.",
    ]);
    expect(w.queued).toEqual(["1"]);
    const refused = world({ config: { is_enabled: false }, http: { [`POST ${GROUPS}`]: [{ status: 403, body: { message: "Forbidden" } }] } });
    expect((await toggleRunners(refused.deps, serverOf("build"), {}, formOf(refused.config, refused.apps))).toasts).toEqual([{ type: "error", message: "Could not create a runner group: Forbidden" }]);
    expect(refused.config?.is_enabled).toBe(false);
    const deployment = world({ config: { is_enabled: false } });
    expect((await toggleRunners(deployment.deps, serverOf("deployment"), {}, formOf(deployment.config, deployment.apps))).toasts[0]!.type).toBe("error");
  });
});

describe("cancel()", () => {
  it("cancels an active runner of the server, and cleans up one that has a server", async () => {
    const w = world({ config: {}, executions: [{ status: "running", server_id: "7" }, { status: "queued" }, { status: "completed", server_id: "7", completed_at: "2026-11-20 09:00:00" }, { status: "idle", server_id: "8" }] });
    expect(await cancelRunner(w.deps, serverOf("build"), "exe0000000000000000000001")).toEqual([{ type: "success", message: "Runner cancelled." }]);
    expect(await cancelRunner(w.deps, serverOf("build"), "exe0000000000000000000002")).toEqual([{ type: "success", message: "Runner cancelled." }]);
    expect(await cancelRunner(w.deps, serverOf("build"), "exe0000000000000000000003")).toEqual([]);
    expect(await cancelRunner(w.deps, serverOf("build"), "exe0000000000000000000004")).toBeNull();
    expect(w.cleaned).toEqual(["exe0000000000000000000001"]);
    expect(w.executions.map((e) => e.error_message)).toEqual(["Cancelled by a user.", "Cancelled by a user.", null, null]);
  });
});

describe("installSysbox()", () => {
  it("runs the checks over SSH and starts the installation", async () => {
    const w = world({ ssh: { "command -v apt-get": "/usr/bin/apt-get", dpkg: "amd64", "uname -r": "6.1.0-18-amd64", "cat /etc/docker/daemon.json": '{"log-driver": "json-file"}', "docker network inspect": "172.17.0.1 172.17.0.0/16" } });
    expect(await installSysbox(w.deps)).toEqual({ started: true, toasts: [], activityId: null });
    expect(w.ssh).toEqual([
      "command -v apt-get || true",
      "dpkg --print-architecture",
      "uname -r",
      "cat /etc/docker/daemon.json 2>/dev/null || true",
      "docker network inspect bridge --format '{{range .IPAM.Config}}{{.Gateway}} {{.Subnet}}{{end}}'",
    ]);
    expect(w.installs[0]![0]).toBe("amd64");
    expect(JSON.parse(w.installs[0]![1]!)).toMatchObject({ "log-driver": "json-file", bip: "172.17.0.1/16" });
  });
  it("answers a refusal as the error toast", async () => {
    const w = world({ ssh: { "command -v apt-get": "" } });
    expect((await installSysbox(w.deps)).toasts[0]!.message).toMatch(/^Automatic Sysbox installation is only available on Debian and Ubuntu servers/);
    expect(w.installs).toEqual([]);
  });
});

// DP-269: GithubRunners' auditLog() lines and the Sysbox installation's activity.
describe("the audit lines (auditConfigSaved(), toggleEnabled())", () => {
  const goldens = (JSON.parse(readFileSync(join(process.cwd(), "fixtures", "audit", "goldens.json"), "utf8")) as { cases: Array<{ event: string; context: Record<string, unknown> }> }).cases;
  const golden = (event: string) => goldens.find((g) => g.event === event)!.context;
  const READY_GROUP = { [`POST ${GROUPS}`]: [{ status: 201, body: { id: 55, default: false } }], [`GET ${GROUPS}/55`]: [{ status: 200, body: { id: 55, default: false } }] };

  it("a new configuration: created, with every field fill() set, in its order", async () => {
    const w = world({ http: READY_GROUP });
    const r = await submitRunnerForm(w.deps, serverOf("build"), { labels: "coolify" }, formOf(null, w.apps));
    expect(r.audit).toEqual([
      { event: "ui.server.github_runners.created", context: { server_uuid: "s1parityserveruuid000001", server_name: "parity-server-1", github_app_uuid: "app0000000000000000000001", github_app_name: "runner-app-1", changed_fields: golden("ui.server.github_runners.created").changed_fields } },
    ]);
  });

  it("a stored one: updated, with the changed columns in the table's order; nothing when nothing changed", async () => {
    const w = world({ config: { labels: ["coolify"], max_runners: 2 }, http: READY_GROUP });
    const r = await submitRunnerForm(w.deps, serverOf("build"), { labels: "coolify, gpu", maxRunners: 4 }, formOf(w.config, w.apps));
    expect(r.audit).toEqual([{ event: "ui.server.github_runners.updated", context: { server_uuid: "s1parityserveruuid000001", server_name: "parity-server-1", github_app_uuid: "app0000000000000000000001", github_app_name: "runner-app-1", changed_fields: golden("ui.server.github_runners.updated").changed_fields } }]);
    const again = await submitRunnerForm(w.deps, serverOf("build"), { labels: "coolify, gpu", maxRunners: 4 }, formOf(w.config, w.apps));
    expect(again.audit).toEqual([]);
  });

  it("auditChangedFields() compares as PHP's ==", () => {
    const base: RunnerConfigRow = { id: "1", uuid: "c", server_id: "7", github_app_id: "1", labels: ["coolify"], is_enabled: true, is_dedicated: false, allow_pull_requests: false, max_runners: 2, docker_mode: "none", runner_image: null, cpu_limit: "1.5", memory_limit: null, capacity_wait_timeout: 60, idle_timeout: 10, job_timeout: 360 };
    const same: ConfigFields = { github_app_id: 1, labels: ["coolify"], max_runners: 2, docker_mode: "none", runner_image: null, cpu_limit: "1.50", memory_limit: null, capacity_wait_timeout: 60, idle_timeout: 10, job_timeout: 360, is_dedicated: false, allow_pull_requests: false };
    expect(runnerChangedFields(base, same)).toEqual([]);
    expect(runnerChangedFields(base, { ...same, is_dedicated: true, allow_pull_requests: true, runner_image: "img", labels: ["gpu"] })).toEqual(["labels", "is_dedicated", "runner_image", "allow_pull_requests"]);
    expect(phpLooseEquals(null, "")).toBe(true);
    expect(phpLooseEquals("1e1", "10")).toBe(true);
    expect(phpLooseEquals("abc", 0)).toBe(false);
  });

  it("toggleEnabled(): disabled and enabled, with the server only", async () => {
    const off = world({ config: { is_enabled: true } });
    expect((await toggleRunners(off.deps, serverOf("build"), {}, formOf(off.config, off.apps))).audit).toEqual([{ event: "ui.server.github_runners.disabled", context: { server_uuid: "s1parityserveruuid000001", server_name: "parity-server-1" } }]);
    const on = world({ config: { is_enabled: false }, http: READY_GROUP });
    expect((await toggleRunners(on.deps, serverOf("build"), {}, formOf(on.config, on.apps))).audit).toEqual([{ event: "ui.server.github_runners.enabled", context: { server_uuid: "s1parityserveruuid000001", server_name: "parity-server-1" } }]);
    // A refused enable writes nothing.
    const refused = world({ config: { is_enabled: false } });
    expect((await toggleRunners(refused.deps, serverOf("deployment"), {}, formOf(refused.config, refused.apps))).audit).toEqual([]);
    expect(Object.keys(golden("ui.server.github_runners.enabled"))).toEqual(["server_uuid", "server_name"]);
  });
});

describe("the Sysbox installation's activity (DP-269)", () => {
  it("installSysbox() answers the activity's id", async () => {
    const w = world({ ssh: { "command -v apt-get": "/usr/bin/apt-get", "dpkg --print-architecture": "amd64", "uname -r": "6.8.0-41-generic", "cat /etc/docker/daemon.json": "{}", "docker network inspect": "172.17.0.1 172.17.0.0/16" } });
    w.deps.startSysboxInstall = async () => "sysbox-install-s1parityserveruuid000001-abc";
    expect(await installSysbox(w.deps)).toEqual({ started: true, toasts: [], activityId: "sysbox-install-s1parityserveruuid000001-abc" });
  });

  it("the monitor reads the Workflow instance: queued, running, the log, the failure, a terminated one", async () => {
    const wf = (s: { status: string; output?: unknown; error?: unknown }) => ({ create: async () => undefined, get: async () => ({ status: async () => s }) });
    const id = "sysbox-install-s1parityserveruuid000001-abc";
    expect(await sysboxInstallActivity(wf({ status: "queued" }), id)).toEqual({ status: "queued", output: "", done: false });
    expect(await sysboxInstallActivity(wf({ status: "running" }), id)).toEqual({ status: "in_progress", output: "", done: false });
    expect(await sysboxInstallActivity(wf({ status: "complete", output: { ran: true, message: null, output: "Reading package lists...\nDone" } }), id)).toEqual({ status: "finished", output: "Reading package lists...\nDone", done: true });
    expect(await sysboxInstallActivity(wf({ status: "complete", output: { ran: false, message: "Command failed (exit 100)", output: "E: Unable to locate package" } }), id)).toEqual({ status: "error", output: "E: Unable to locate package\nCommand failed (exit 100)", done: true });
    expect(await sysboxInstallActivity(wf({ status: "errored", error: { message: "boom" } }), id)).toEqual({ status: "error", output: "boom", done: true });
    expect(await sysboxInstallActivity(wf({ status: "terminated" }), id)).toEqual({ status: "killed", output: "", done: true });
    expect(await sysboxInstallActivity({ create: async () => undefined }, id)).toBeNull();
    expect(isSysboxInstallOf("s1parityserveruuid000001", id)).toBe(true);
    expect(isSysboxInstallOf("s2otherserver", id)).toBe(false);
    expect(sysboxInstallLog(["a", "b", "c"], 3)).toBe("b\nc");
  });

  it("dispatchSysboxInstall() answers the instance id", async () => {
    const created: string[] = [];
    const at = new Date("2026-12-04T10:00:00Z");
    expect(await dispatchSysboxInstall({ create: async (o) => void created.push(o.id) }, "s1", { kind: "sysbox-install", orgId: "o", serverId: "7", architecture: "amd64", daemonConfig: null }, at)).toBe(sysboxInstallInstanceId("s1", at));
    expect(await dispatchSysboxInstall(undefined, "s1", { kind: "sysbox-install", orgId: "o", serverId: "7", architecture: "amd64", daemonConfig: null }, at)).toBeNull();
    expect(created).toEqual([sysboxInstallInstanceId("s1", at)]);
  });
});
