// DP-207: an application on several servers, outside its deployments — StopApplication on its additional servers after
// its own, StopApplicationOneServer, and ComplexStatusCheck's status on each server. Ported line by line from
// coollabsio/coolify@91b7e3e's app/Actions/Application/StopApplication.php, StopApplicationOneServer.php and
// app/Actions/Shared/ComplexStatusCheck.php; the commands are the ones the single-server stop already holds to Coolify's.
import { stopApplication, stopApplicationOneServer, type StopServer, type StopTarget } from "@deploy-core-worker/applications/stop";
import { dockerRemoveCommand } from "@deploy-core-worker/helpers/docker";
import { complexStatusCheck, complexStatusFrom, complexStatusScript, type StatusServer } from "@deploy-core-worker/applications/complex-status";

const server = (name: string, over: Partial<StopServer> = {}): StopServer => ({
  server_id: name === "main" ? 1 : 2,
  server_name: name,
  server_ip: "203.0.113.10",
  server_is_reachable: true,
  server_is_usable: true,
  server_force_disabled: false,
  server_is_swarm_manager: false,
  server_is_swarm_worker: false,
  server_docker_version: "27.3.1",
  ...over,
});
const target = (over: Partial<StopTarget> = {}): StopTarget => ({ uuid: "app1", build_pack: "dockerimage", stop_grace_period: null, ...server("main"), ...over });

/** instant_remote_process() over one server, every call recorded. */
function recording(name: string, log: string[], outputs: Record<string, string> = {}) {
  return async (commands: string[], throwError = true) => {
    log.push(`${name}: ${commands.join(" && ")}${throwError ? "" : " (no throw)"}`);
    return Object.entries(outputs).find(([prefix]) => commands[0]!.startsWith(prefix))?.[1] ?? null;
  };
}
const PS = JSON.stringify({ ID: "a", Names: "app1-1", Labels: "coolify.applicationUuid=app1" });

describe("StopApplication on an application's additional servers", () => {
  it("stops the containers on its own server, then on each additional server, and cleans up after each", async () => {
    const log: string[] = [];
    const cleaned: string[] = [];
    const outcome = await stopApplication(recording("main", log, { "docker ps -a": PS }), target(), {
      dockerCleanup: true,
      additionalServers: [{ remote: recording("srv2", log, { "docker ps -a": PS }), server: server("srv2", { server_docker_version: "28.1.0" }) }],
      afterStop: (s) => void cleaned.push(String(s.server_name)),
    });
    expect(outcome).toMatchObject({ error: null, state: { status: "exited", container_present: false } });
    expect(log.filter((l) => !l.includes("docker ps"))).toEqual([
      "main: docker stop --time=30 'app1-1' && docker rm -f 'app1-1'",
      // Each server's Docker version decides the stop flag.
      "srv2: docker stop --timeout=30 'app1-1' && docker rm -f 'app1-1'",
    ]);
    expect(cleaned).toEqual(["main", "srv2"]);
  });

  it("names an additional server that is not functional, and leaves the status to the containers", async () => {
    const log: string[] = [];
    const outcome = await stopApplication(recording("main", log, { "docker ps -a": PS }), target(), {
      additionalServers: [{ remote: recording("srv2", log), server: server("srv2", { server_is_reachable: false }) }],
    });
    expect(outcome).toEqual({ error: "Server srv2 is not functional.", state: null });
    expect(log.some((l) => l.startsWith("srv2:"))).toBe(false);
  });
});

describe("StopApplicationOneServer", () => {
  it("stops and removes the application's containers on that server only", async () => {
    const log: string[] = [];
    expect(await stopApplicationOneServer(recording("srv2", log, { "docker ps -a": PS }), target({ stop_grace_period: 60 }), server("srv2"))).toBeNull();
    // dockerRemoveCommand(): a container that is gone already is no error.
    expect(log.slice(1)).toEqual([`srv2: docker stop --time=60 'app1-1' && ${dockerRemoveCommand("app1-1")}`]);
  });

  it("does nothing for a Swarm application, and refuses a server that is not functional", async () => {
    const log: string[] = [];
    expect(await stopApplicationOneServer(recording("srv2", log), target({ server_is_swarm_manager: true }), server("srv2"))).toBeNull();
    expect(await stopApplicationOneServer(recording("srv2", log), target(), server("srv2", { server_is_usable: false }))).toBe("Server is not functional");
    expect(log).toEqual([]);
  });
});

describe("ComplexStatusCheck", () => {
  const inspect = (status: string, health: string | null, service?: string) => JSON.stringify({ State: { Status: status, Health: health === null ? null : { Status: health } }, Config: { Labels: service ? { "com.docker.compose.service": service } : {} } });

  it("reads the application's containers of no preview on a server", () => {
    expect(complexStatusScript("app1")).toBe(
      `sh -c 'container_ids=$({ docker ps --filter '\\''label=coolify.applicationUuid=app1'\\'' --filter '\\''label=coolify.pullRequestId=0'\\'' --format '\\''{{.ID}}'\\''; docker ps --filter '\\''label=coolify.applicationId'\\'' --filter '\\''label=com.docker.compose.project=app1'\\'' --filter '\\''label=coolify.pullRequestId=0'\\'' --format '\\''{{.ID}}'\\''; docker ps --filter '\\''label=coolify.applicationId'\\'' --filter '\\''name=app1'\\'' --filter '\\''label=coolify.pullRequestId=0'\\'' --format '\\''{{.ID}}'\\''; } | sort -u); [ -z "$container_ids" ] || docker container inspect $container_ids --format '\\''{{json .}}'\\'''`,
    );
  });

  it("aggregates as the aggregator does, the excluded services left out", () => {
    expect(complexStatusFrom(inspect("running", "healthy"), null)).toBe("running:healthy");
    expect(complexStatusFrom([inspect("running", null), inspect("exited", null)].join("\n"), null)).toBe("degraded:unhealthy");
    expect(complexStatusFrom([inspect("running", "healthy", "web"), inspect("exited", null, "worker")].join("\n"), "services:\n  web:\n    image: a\n  worker:\n    image: b\n    exclude_from_hc: true\n")).toBe("running:healthy");
    expect(complexStatusFrom(inspect("running", "healthy", "worker"), "services:\n  worker:\n    image: b\n    exclude_from_hc: true\n")).toBe("running:healthy:excluded");
    expect(complexStatusFrom("", null)).toBeNull();
    expect(complexStatusFrom("not json", null)).toBeNull();
  });

  it("sets the status of each server: the additional ones first, a server that is not functional or has no container exited", async () => {
    const log: string[] = [];
    const servers: StatusServer[] = [
      { ...server("srv2"), main: false, remote: recording("srv2", log, { "sh -c": inspect("running", "healthy") }) },
      { ...server("srv3", { server_id: 3, server_is_reachable: false }), main: false, remote: recording("srv3", log) },
      { ...server("main"), main: true, remote: recording("main", log) },
    ];
    expect(await complexStatusCheck("app1", null, servers)).toEqual([
      { main: false, serverId: 2, status: "running:healthy" },
      { main: false, serverId: 3, status: "exited" },
      { main: true, status: "exited" },
    ]);
    // Each read may fail: instant_remote_process(…, false).
    expect(log.map((l) => l.split(":")[0])).toEqual(["srv2", "main"]);
    expect(log.every((l) => l.endsWith("(no throw)"))).toBe(true);
  });
});
