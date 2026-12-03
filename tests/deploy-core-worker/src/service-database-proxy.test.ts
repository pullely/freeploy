// DP-250: the TCP proxy of a service's public database, held to Coolify's own StartDatabaseProxy, StopDatabaseProxy
// and GetContainersStatus for a ServiceDatabase (fixtures/service-database-proxy/goldens.json, emitted by its
// emit.php): the processes byte for byte, what is thrown, the part made private when the port is taken and the
// ContainerRestarted message; the status check asks for the start or stop Coolify ran.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MonitoredResourceRow } from "@saas/db/deploy";
import { databaseProxyActions, dispatchDatabaseProxyJob, type ProxyCheckContainer } from "@deploy-core-worker/servers/database-proxy-check";
import { parseServerContainers } from "@deploy-core-worker/servers/status-check";
import { proxyStopCommand } from "@deploy-core-worker/databases/proxy-plan";
import type { DeploymentExecutor } from "@deploy-core-worker/deployments/engine";
import { startServiceDatabaseProxy, stopServiceDatabaseProxy, type ServiceDatabaseProxyTarget } from "@deploy-core-worker/services/database-proxy";

interface Rule {
  match: string;
  output?: string;
  errorOutput?: string;
  exitCode?: number;
}
interface Case {
  id: string;
  run: "start" | "stop" | "status";
  swarm?: boolean;
  database: { image: string; custom_type?: string; public_port_timeout?: number; is_public?: boolean };
  responses?: Rule[];
  containers?: Array<{ name: string; labels: Record<string, string> }>;
}
interface Golden {
  case: Case;
  processes: string[];
  thrown: string | null;
  isPublic: boolean;
  notifications: string[];
}

const goldens = Object.values(JSON.parse(readFileSync(join(process.cwd(), "fixtures", "service-database-proxy", "goldens.json"), "utf8")) as Record<string, Golden>);
const SVC = "svc0000000000000000000001";
const SDB = "sdb0000000000000000000001";

const target = (c: Case): ServiceDatabaseProxyTarget => ({
  uuid: SDB,
  name: "db",
  image: c.database.image,
  customType: c.database.custom_type ?? null,
  publicPort: 5433,
  publicPortTimeout: c.database.public_port_timeout ?? null,
  serviceUuid: SVC,
});

/** The server of a case: answers each process as the emitter's Process::fake() did, and records its script. */
function server(c: Case): { executor: DeploymentExecutor; scripts: string[] } {
  const scripts: string[] = [];
  const executor: DeploymentExecutor = {
    run: async ({ script }) => {
      scripts.push(script);
      const rule = (c.responses ?? []).find((r) => script.includes(r.match));
      return { exitCode: rule?.exitCode ?? 0, stdout: rule?.output ?? "", stderr: rule?.errorOutput ?? "" };
    },
  };
  return { executor, scripts };
}

/** What a thrown error reads as in the golden ("<class>: <message>"), less the class. */
const thrownMessage = (thrown: string | null): string | null => (thrown === null ? null : thrown.replace(/^[A-Za-z\\]+: /, ""));

describe("StartDatabaseProxy and StopDatabaseProxy of a service's database (DP-250)", () => {
  const actions = goldens.filter((g) => g.case.run !== "status");

  it("has the golden cases", () => {
    expect(actions.length).toBeGreaterThanOrEqual(15);
    expect(actions.some((g) => g.notifications.length === 1 && !g.isPublic)).toBe(true);
    expect(actions.some((g) => g.thrown?.includes("Unsupported database type"))).toBe(true);
  });

  it.each(actions.map((g) => [g.case.id, g] as const))("%s: the processes, the error and the row as Coolify's", async (_id, g) => {
    const { executor, scripts } = server(g.case);
    let isPublic = g.case.database.is_public ?? true;
    let disabled: string | null = null;
    let thrown: string | null = null;
    try {
      if (g.case.run === "start") {
        disabled = await startServiceDatabaseProxy(executor, target(g.case), async () => {
          isPublic = false;
        });
      } else {
        await stopServiceDatabaseProxy(executor, SDB);
      }
    } catch (e) {
      thrown = e instanceof Error ? e.message : String(e);
    }
    expect(scripts).toEqual(g.processes);
    expect(thrown).toBe(thrownMessage(g.thrown));
    expect(isPublic).toBe(g.isPublic);
    expect(disabled === null ? [] : [disabled]).toEqual(g.notifications);
  });
});

describe("the TCP proxy of a service's database in the status check (DP-250)", () => {
  const statuses = goldens.filter((g) => g.case.run === "status");

  const part = (isPublic: boolean): MonitoredResourceRow =>
    ({ kind: "service_database", table: "service_databases", morph_class: "App\\Models\\ServiceDatabase", id: "1", uuid: SDB, name: "db", status: "running:healthy", service_id: "1", service_uuid: SVC, is_public: isPublic }) as unknown as MonitoredResourceRow;

  function containersOf(c: Case): ProxyCheckContainer[] {
    const lines = c.swarm
      ? [...(c.containers ?? []).map((s) => JSON.stringify({ Service: s.name, Labels: s.labels })), ...(c.containers ?? []).map((s) => JSON.stringify({ ReplicasOf: s.name, Replicas: "1/1" }))]
      : (c.containers ?? []).map((x) => JSON.stringify({ Name: `/${x.name}`, State: { Status: "running" }, Labels: x.labels, RestartCount: 0 }));
    const read = parseServerContainers(lines.join("\n"));
    if (!read.dockerAvailable) throw new Error("no containers");
    return read.containers;
  }

  function coolifyAction(g: Golden): "proxy-start" | "proxy-stop" | null {
    if (g.processes.some((p) => p.includes(`/data/coolify/databases/${SDB}/proxy/docker-compose.yaml up -d`))) return "proxy-start";
    if (g.processes.length === 1 && g.processes[0] === proxyStopCommand(SDB)) return "proxy-stop";
    expect(g.processes).toEqual([]);
    return null;
  }

  it("has golden cases that start, stop and keep the proxy, on a standalone server and a Swarm manager", () => {
    expect(new Set(statuses.map(coolifyAction))).toEqual(new Set(["proxy-start", "proxy-stop", null]));
    expect(statuses.some((g) => g.case.swarm)).toBe(true);
  });

  it.each(statuses.map((g) => [g.case.id, g] as const))("%s: the check asks for what Coolify ran, and the start runs its processes", async (_id, g) => {
    expect(g.thrown).toBeNull();
    const found = databaseProxyActions(containersOf(g.case), [part(g.case.database.is_public ?? true)], g.case.swarm === true);
    const expected = coolifyAction(g);
    expect(found.map((a) => a.job)).toEqual(expected === null ? [] : [expected]);
    expect(found.every((a) => a.database.kind === "service_database")).toBe(true);
    expect(found.some((a) => a.refresh)).toBe(g.case.id === "status.outdated");
    if (expected === "proxy-start") {
      const { executor, scripts } = server(g.case);
      await startServiceDatabaseProxy(executor, target(g.case), async () => undefined);
      expect(scripts).toEqual(g.processes);
    }
  });

  it("queues the proxy job of the service, the part named", async () => {
    const params: unknown[] = [];
    const workflow = { create: async (o: { id: string; params: unknown }) => void params.push(o.params) };
    await dispatchDatabaseProxyJob(workflow, "org", { job: "proxy-start", uuid: SDB, refresh: false, service: SVC });
    await dispatchDatabaseProxyJob(workflow, "org", { job: "proxy-stop", uuid: "pgs0000000000000000000001", refresh: false });
    expect(params).toEqual([
      { orgId: "org", resource: "service", job: "proxy-start", uuid: SVC, part: SDB, pullLatestImages: false, dockerCleanup: false },
      { orgId: "org", resource: "database", job: "proxy-stop", uuid: "pgs0000000000000000000001", dockerCleanup: false },
    ]);
  });
});
