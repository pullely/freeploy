// DP-162: Coolify's server actions on a server reached as the SSH user `deploy`, replayed against Coolify's own runs of
// them (fixtures/sudo-actions/goldens.json, emitted by emit.php from Coolify's PHP with a fake remote): the validation's
// steps, the installation, the proxy's stop and start and an application's stop must send the same batches — each
// command through parseCommandsByLineForSudo(), as instant_remote_process() and remote_process() send it, but where
// Coolify passes no_sudo. The database starts and the Docker cleanup of a non-root server are replayed with their own
// goldens (database-start.test.ts, docker-cleanup.test.ts: the *.non-root and nonroot.* runs).
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DeployServerSshStateRow } from "@saas/db/deploy";
import type { ExecutorConn, ExecutorFetch } from "@deploy-core-worker/executor";
import { validateConnection, validateDockerCompose, validateDockerEngine, validateDockerEngineVersion, validateOS, validatePrerequisites, type ServerSsh, type ServerSshState } from "@deploy-core-worker/servers/connection";
import { installOnServer } from "@deploy-core-worker/servers/install";
import { prepareStartProxy, runProxyCommands, stopProxy, type ProxyDeps, type ProxyServer } from "@deploy-core-worker/servers/proxy";
import { serverRemote } from "@deploy-core-worker/servers/remote";
import { stopApplication } from "@deploy-core-worker/applications/stop";
import { serviceConfigFiles, serviceStartCommands } from "@deploy-core-worker/services/start";
import { serverDockerConfigPrefix } from "@deploy-core-worker/servers/proxy";
import { sudoScript } from "@deploy-core-worker/deployments/session-executor";

const here = dirname(fileURLToPath(import.meta.url));
const GOLDENS = JSON.parse(readFileSync(resolve(here, "../fixtures/sudo-actions/goldens.json"), "utf8")) as { now: string; actions: Record<string, { processes: Array<{ script: string }>; thrown: string | null }> };

/** What the faked server answers in emit.php (ANSWERS): the first rule whose text is in the batch. */
const ANSWERS: Array<[string, string]> = [
  ["cat /etc/os-release", 'PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nID=ubuntu\nID_LIKE=debian\n'],
  ["command -v", "/usr/bin/x\n"],
  ["docker version --format json", '{"Client":{"Version":"27.3.1"},"Server":{"Version":"27.3.1"}}\n'],
  ["docker compose version --short", "2.29.7\n"],
  ["docker compose version", "Docker Compose version v2.29.7\n"],
  ["docker version", "Client: Docker Engine\n"],
  ["label=coolify.applicationUuid", '{"ID":"c1","Names":"app0000000000000000000001-20261119T090000","State":"running","Labels":"coolify.managed=true,coolify.pullRequestId=0"}\n'],
];

const conn: ExecutorConn = { host: "10.0.0.5", port: 22, user: "deploy", privateKey: "key", hostKey: "ssh-ed25519 AAAA" };

function fakeServer() {
  const scripts: string[] = [];
  const fetcher: ExecutorFetch = async (_path, init) => {
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    scripts.push(script);
    const output = ANSWERS.find(([match]) => script.includes(match))?.[1] ?? "";
    const events = [...(output ? output.replace(/\n$/, "").split("\n").map((line) => ({ t: "out", line })) : []), { t: "exit", code: 0 }];
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
  return { scripts, fetcher };
}

/** The server row as the validation reads it: reachable, usable, its key pinned. */
const row = {
  id: 1, uuid: "srv0000000000000000000001", name: "srv", ip: "10.0.0.5", port: 22, user: "deploy", proxy: { type: "TRAEFIK", status: "running" },
  is_reachable: true, is_usable: true, force_disabled: false, is_swarm_manager: false, is_swarm_worker: false, server_role: "both", is_build_server: false,
  ssh_host_key: "ssh-ed25519 AAAA", ssh_host_key_pending: null, is_ssh_host_key_check_disabled: false, is_ssh_host_key_check_enforced: false, server_metadata: null,
} as unknown as DeployServerSshStateRow;

function sshOf(fetcher: ExecutorFetch): { ssh: ServerSsh; state: ServerSshState } {
  const state: ServerSshState = { row, conn };
  const ssh: ServerSsh = {
    fetcher,
    store: {
      load: async () => state,
      saveSettings: async () => undefined,
      pinHostKey: async () => true,
      setPendingHostKey: async () => undefined,
      saveServer: async () => undefined,
      mergeMetadata: async () => undefined,
      setPrivateKey: async () => undefined,
    },
  };
  return { ssh, state };
}

function proxyDeps(fetcher: ExecutorFetch): ProxyDeps {
  const server: ProxyServer = {
    id: 1, uuid: "srv0000000000000000000001", user: "deploy", proxy: { type: "TRAEFIK", status: "running" }, functional: true, swarm: false, swarmManager: false,
    buildServer: false, cloudflareTunnel: false, trafficAnalytics: false, dockerVersion: "27.3.1", destinationNetworks: ["coolify"],
  };
  return {
    ssh: sshOf(fetcher).ssh,
    store: { load: async () => ({ ...server, proxy: { ...server.proxy } }), saveProxy: async () => undefined, networkSources: async () => ({ services: [], composeApplications: [], composePreviews: [] }) },
    now: () => new Date(GOLDENS.now),
  };
}

/** Each action of emit.php, as Freeploy runs it over the fake server. */
const ACTIONS: Record<string, (fetcher: ExecutorFetch) => Promise<unknown>> = {
  "server.validate-connection": (f) => validateConnection(sshOf(f).ssh),
  "server.validate-os": (f) => validateOS(sshOf(f).ssh, sshOf(f).state),
  "server.validate-prerequisites": (f) => validatePrerequisites(sshOf(f).ssh, sshOf(f).state),
  "server.validate-docker-engine": (f) => validateDockerEngine(sshOf(f).ssh, sshOf(f).state),
  "server.validate-docker-compose": (f) => validateDockerCompose(sshOf(f).ssh, sshOf(f).state),
  "server.validate-docker-engine-version": (f) => validateDockerEngineVersion(sshOf(f).ssh, sshOf(f).state),
  "server.install-prerequisites": (f) =>
    installOnServer({ ssh: sshOf(f).ssh, store: { hasCaCertificate: async () => true, storeCaCertificate: async () => undefined, ensureDefaultDestination: async () => undefined, appendLog: async () => undefined } }, "prerequisites"),
  "server.install-docker": (f) =>
    installOnServer({ ssh: sshOf(f).ssh, store: { hasCaCertificate: async () => true, storeCaCertificate: async () => undefined, ensureDefaultDestination: async () => undefined, appendLog: async () => undefined } }, "docker"),
  "proxy.stop": (f) => stopProxy(proxyDeps(f)),
  "proxy.start": async (f) => {
    const deps = proxyDeps(f);
    const commands = await prepareStartProxy(deps, true);
    return commands ? runProxyCommands(deps, commands) : null;
  },
  "application.stop": (f) =>
    stopApplication(
      (commands, throwError) => serverRemote(f, async () => conn).run(commands, throwError),
      { uuid: "app0000000000000000000001", build_pack: "dockerimage", stop_grace_period: null, server_name: "srv", server_ip: "10.0.0.5", server_is_reachable: true, server_is_usable: true, server_force_disabled: false, server_is_swarm_manager: false, server_is_swarm_worker: false, server_docker_version: "27.3.1" },
      { dockerCleanup: false },
    ),
};

describe("server actions on a server reached as a non-root SSH user, replayed against Coolify's (DP-162)", () => {
  it("has a golden run of each action", () => {
    expect(Object.keys(GOLDENS.actions).sort()).toEqual(Object.keys(ACTIONS).sort());
    for (const golden of Object.values(GOLDENS.actions)) expect(golden.thrown).toBeNull();
  });

  it.each(Object.keys(ACTIONS))("%s: the same batches, with sudo", async (id) => {
    const { scripts, fetcher } = fakeServer();
    await ACTIONS[id]!(fetcher);
    expect(scripts).toEqual(GOLDENS.actions[id]!.processes.map((p) => p.script));
  });

  it("a service's start: its files written with `sudo tee` (instant_remote_write_file()), Docker Compose with the SSH user's registry logins", () => {
    const input = { uuid: "svc0000000000000000000001", docker_compose: "services:\n  web:\n    image: nginx\n", docker_compose_raw: null, connect_to_docker_network: false, destinationNetwork: "coolify", partNames: ["web"], storageNames: [], variables: [], dockerVersion: "27.3.1" };
    const files = serviceConfigFiles(input, "tmp", "deploy");
    expect(files.map((f) => f.script)).toEqual([
      "mkdir -p /data/coolify/services/svc0000000000000000000001",
      "sudo tee '/data/coolify/services/svc0000000000000000000001/docker-compose.yml' > /dev/null",
      "sudo tee '/data/coolify/services/svc0000000000000000000001/tmp.env.tmp' > /dev/null",
      "mv /data/coolify/services/svc0000000000000000000001/tmp.env.tmp /data/coolify/services/svc0000000000000000000001/.env",
    ]);
    expect(serviceConfigFiles(input, "tmp").map((f) => f.script)[1]).toBe("tee '/data/coolify/services/svc0000000000000000000001/docker-compose.yml' > /dev/null");
    const commands = serviceStartCommands(input, { pullLatestImages: true, stopBeforeStart: false, contentFileEchoes: [], projectMounts: "", user: "deploy" });
    expect(commands).toContain(`${serverDockerConfigPrefix({ user: "deploy" })}docker compose --project-directory /data/coolify/services/svc0000000000000000000001 -f /data/coolify/services/svc0000000000000000000001/docker-compose.yml --project-name svc0000000000000000000001 pull < /dev/null`);
    // The batch remote_process() sends: every line through the sudo parser.
    expect(sudoScript({ nonRootUser: "deploy" }, ["touch /data/coolify/services/x/.env"])).toBe("sudo touch /data/coolify/services/x/.env");
    expect(sudoScript({}, ["touch /data/coolify/services/x/.env"])).toBe("touch /data/coolify/services/x/.env");
  });

  it("asks sudo of every command but Coolify's no_sudo ones and shell keywords", () => {
    const all = Object.values(GOLDENS.actions).flatMap((a) => a.processes.map((p) => p.script));
    expect(all).toContain("sudo ls /");
    // Server::validateDockerEngine(): `command -v docker` with no_sudo.
    expect(all).toContain("command -v docker");
    expect(all).toContain("sudo docker version");
  });
});
