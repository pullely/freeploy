// DP-183: what Freeploy does on a Docker Swarm server after a deployment, held to Coolify's own PHP
// (fixtures/swarm/goldens.json, emitted by fixtures/swarm/emit.php): GetContainersStatus over Server::getContainers()'s
// services (the scheduled check's containersStatusChanges() and the deployment's applicationStatusChanges()), the stack
// a closed pull request removes (CleanupPreviewDeployment) and the one StopApplication removes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { containersStatusChanges, parseServerContainers, serverContainersScript } from "@deploy-core-worker/servers/status-check";
import { applicationContainersScript, applicationStatusChanges, previewStatusFrom, swarmServicesFrom } from "@deploy-core-worker/deployments/containers-status";
import { storedApplicationStatus } from "@deploy-core-worker/deployments/engine";
import { cleanupPreviewOnServer, stopPreviewContainers } from "@deploy-core-worker/deployments/preview-jobs";
import { stopApplication } from "@deploy-core-worker/applications/stop";
import type { MonitoredResourceRow } from "@saas/db/deploy";

interface SwarmCase {
  id: string;
  run: "status" | "cleanup" | "stop";
  appStatus?: string;
  preview?: boolean;
  services?: Array<{ name: string; labels: Record<string, string> }>;
  replicas?: string[];
}
interface SwarmGolden {
  case: SwarmCase;
  application: { status: string };
  preview: { status: string } | null;
  processes: string[];
  thrown: string | null;
}

const goldens = JSON.parse(readFileSync(join(process.cwd(), "fixtures", "swarm", "goldens.json"), "utf8")) as Record<string, SwarmGolden>;
const APP = "app0000000000000000000001";
const NOW = new Date("2026-11-20T10:11:12Z");

/** What swarmServicesScript() prints for the case's services: their count, each inspect line, then `docker service ls`. */
function scriptOutput(c: SwarmCase): string {
  const services = c.services ?? [];
  return [
    `server_containers=${services.length}`,
    ...services.map((s) => JSON.stringify({ Service: s.name, Labels: s.labels })),
    ...(c.replicas ?? []).map((r, i) => JSON.stringify({ ReplicasOf: services[i]?.name ?? "gone", Replicas: r })),
  ].join("\n");
}

const row = (over: Partial<MonitoredResourceRow>): MonitoredResourceRow => ({
  kind: "application",
  table: "applications",
  morph_class: "App\\Models\\Application",
  id: "1",
  uuid: APP,
  name: "app",
  status: "exited:unhealthy",
  fqdn: null,
  restart_count: 0,
  max_restart_count: null,
  restart_limit_reached: false,
  last_restart_at: null,
  docker_compose_raw: null,
  git_branch: "main",
  service_id: null,
  service_uuid: null,
  environment_uuid: null,
  environment_name: null,
  project_uuid: null,
  project_name: null,
  deploying: false,
  additional_servers: false,
  ...over,
});

// DP-208's proxy.* cases are database-proxy-check.test.ts's.
const statusCases = Object.values(goldens).filter((g) => g.case.run === "status" && !g.case.id.startsWith("proxy."));

describe("GetContainersStatus on a Swarm manager, against Coolify's", () => {
  it("has the cases", () => {
    expect(statusCases.length).toBeGreaterThanOrEqual(9);
    for (const g of Object.values(goldens)) expect(g.thrown).toBeNull();
  });

  it.each(statusCases.map((g) => [g.case.id, g] as const))("%s: the scheduled check", (_id, g) => {
    const read = parseServerContainers(scriptOutput(g.case));
    expect(read.dockerAvailable).toBe(true);
    if (!read.dockerAvailable) return;
    // The application row as the Application model stored its status (the mutator's "exited:unhealthy").
    const application = row({ status: storedApplicationStatus(g.case.appStatus ?? "exited") });
    const preview = g.case.preview ? row({ kind: "preview", table: "application_previews", id: "1", uuid: "prv0000000000000000000001", status: "exited", application_id: "1", pull_request_id: 7 }) : null;
    const changes = containersStatusChanges(read.containers, preview ? [application, preview] : [application], NOW);
    const last = (r: MonitoredResourceRow): string => [...changes.updates].reverse().find((u) => u.resource === r && u.changes.status !== undefined)?.changes.status ?? r.status;
    expect(storedApplicationStatus(last(application))).toBe(g.application.status);
    if (preview) expect(last(preview)).toBe(g.preview!.status);
  });

  it.each(statusCases.map((g) => [g.case.id, g] as const))("%s: the deployment's status read", (_id, g) => {
    const output = scriptOutput(g.case);
    const before = storedApplicationStatus(g.case.appStatus ?? "exited");
    const changes = applicationStatusChanges(output, { uuid: APP, status: before }, NOW, true);
    expect(storedApplicationStatus(changes?.status ?? before)).toBe(g.application.status);
    if (g.case.preview) expect(previewStatusFrom(output, APP, 7, true) ?? "exited").toBe(g.preview!.status);
  });

  it("reads the services where it reads containers elsewhere", () => {
    expect(serverContainersScript(true)).toContain("docker service inspect --format");
    expect(serverContainersScript(true)).toContain("docker service ls --format");
    expect(applicationContainersScript(APP, true)).toContain("docker service ls -q");
    expect(applicationContainersScript(APP)).toContain("docker ps -a");
    // Server::getContainers()'s replicas: "running/total", the rest of the text kept.
    expect(swarmServicesFrom(['{"Service":"a","Labels":null}', '{"ReplicasOf":"a","Replicas":"2/2"}']).map((s) => s.state)).toEqual([{ Status: "running", Health: { Status: "healthy" } }]);
  });
});

describe("the stacks Coolify removes on a Swarm server", () => {
  const swarmApp = { uuid: APP, stop_grace_period: null, server_docker_version: "27.0.3", server_is_swarm_manager: true, server_is_swarm_worker: false };
  const recorder = () => {
    const asked: string[] = [];
    return { asked, remote: async (commands: string[]) => (asked.push(...commands), "") };
  };

  it("a closed pull request: CleanupPreviewDeployment's stack, then DeleteResourceJob's", async () => {
    const r = recorder();
    await cleanupPreviewOnServer(r.remote, swarmApp, { pullRequestId: 7, cancelledDeploymentUuids: [], closed: true, storages: [] });
    expect(r.asked.slice(0, goldens["cleanup.preview"]!.processes.length)).toEqual(goldens["cleanup.preview"]!.processes);
    // DeleteResourceJob::deleteApplicationPreview() removes the same stack.
    expect(r.asked[1]).toBe(goldens["cleanup.preview"]!.processes[0]);
  });

  it("a preview's Stop (Previews::stop): the stack, unquoted as Coolify writes it", async () => {
    const r = recorder();
    await stopPreviewContainers(r.remote, swarmApp, 7);
    expect(r.asked).toEqual([`docker stack rm ${APP}-7`]);
  });

  it("StopApplication: the application's stack", async () => {
    const r = recorder();
    const out = await stopApplication(r.remote, {
      ...swarmApp,
      build_pack: "dockerimage",
      server_name: "srv",
      server_ip: "10.0.0.5",
      server_is_reachable: true,
      server_is_usable: true,
      server_force_disabled: false,
    });
    expect(out.error).toBeNull();
    expect(r.asked).toEqual(goldens["stop.application"]!.processes);
  });
});
