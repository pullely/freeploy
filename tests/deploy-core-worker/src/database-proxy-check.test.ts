// DP-208: the TCP proxy of a public database in the scheduled status check, held to Coolify's own GetContainersStatus
// (fixtures/swarm/goldens.json's `proxy.*` cases, emitted by fixtures/swarm/emit.php): on a Swarm manager the proxy is
// the service coolify-proxy_<uuid>, on a standalone server the container <uuid>-proxy with its configuration version.
// Coolify runs StartDatabaseProxy or StopDatabaseProxy there and then; the check answers which, and the server's
// Workflow queues it (the proxy-start and proxy-stop resource jobs, whose commands database-start.test.ts holds).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { databaseProxyActions, dispatchDatabaseProxyJob, tcpProxyName, type ProxyCheckContainer } from "@deploy-core-worker/servers/database-proxy-check";
import { parseServerContainers } from "@deploy-core-worker/servers/status-check";
import { proxyStopCommand } from "@deploy-core-worker/databases/proxy-plan";
import type { MonitoredResourceRow } from "@saas/db/deploy";

interface ProxyCase {
  id: string;
  swarm?: boolean;
  database: { is_public: boolean };
  services?: Array<{ name: string; labels: Record<string, string> }>;
  replicas?: string[];
  containers?: Array<{ name: string; labels: Record<string, string> }>;
}
interface ProxyGolden {
  case: ProxyCase;
  processes: string[];
  database: { is_public: boolean; status: string };
  thrown: string | null;
}

const goldens = Object.values(JSON.parse(readFileSync(join(process.cwd(), "fixtures", "swarm", "goldens.json"), "utf8")) as Record<string, ProxyGolden>).filter((g) => g.case.id.startsWith("proxy."));
const DB = "pgs0000000000000000000001";

const database = (isPublic: boolean): MonitoredResourceRow =>
  ({ kind: "database", table: "standalone_postgresqls", morph_class: "App\\Models\\StandalonePostgresql", id: "1", uuid: DB, name: "pg", status: "running:healthy", is_public: isPublic }) as unknown as MonitoredResourceRow;

/** The server as the check reads it: a Swarm manager's services (swarmServicesScript()), or the containers' inspect lines. */
function containersOf(c: ProxyCase): ProxyCheckContainer[] {
  const swarm = c.swarm !== false;
  const lines = swarm
    ? [...(c.services ?? []).map((s) => JSON.stringify({ Service: s.name, Labels: s.labels })), ...(c.replicas ?? []).map((r, i) => JSON.stringify({ ReplicasOf: c.services?.[i]?.name ?? "gone", Replicas: r }))]
    : (c.containers ?? []).map((x) => JSON.stringify({ Name: `/${x.name}`, State: { Status: "running" }, Labels: x.labels, RestartCount: 0 }));
  const read = parseServerContainers(lines.join("\n"));
  if (!read.dockerAvailable) throw new Error("no containers");
  return read.containers;
}

/** What Coolify ran: StartDatabaseProxy (its files and `docker compose up`), StopDatabaseProxy (`docker rm -f`), or nothing. */
function coolifyAction(g: ProxyGolden): "proxy-start" | "proxy-stop" | null {
  if (g.processes.some((p) => p.includes(`/data/coolify/databases/${DB}/proxy/docker-compose.yaml up -d`))) return "proxy-start";
  if (g.processes.length === 1 && g.processes[0] === proxyStopCommand(DB)) return "proxy-stop";
  expect(g.processes).toEqual([]);
  return null;
}

describe("the TCP proxy of a public database in the status check (DP-208)", () => {
  it("has golden cases on a Swarm manager and on a standalone server, that start, stop and keep the proxy", () => {
    expect(goldens.filter((g) => g.case.swarm !== false).length).toBeGreaterThanOrEqual(4);
    expect(goldens.filter((g) => g.case.swarm === false).length).toBeGreaterThanOrEqual(4);
    expect(new Set(goldens.map(coolifyAction))).toEqual(new Set(["proxy-start", "proxy-stop", null]));
  });

  it.each(goldens.map((g) => [g.case.id, g] as const))("%s: the check asks for what Coolify ran", (_id, g) => {
    expect(g.thrown).toBeNull();
    const actions = databaseProxyActions(containersOf(g.case), [database(g.case.database.is_public)], g.case.swarm !== false);
    expect(actions.map((a) => a.job)).toEqual(coolifyAction(g) === null ? [] : [coolifyAction(g)]);
    // Only a standalone server's proxy with an older configuration is a refresh (claimed once in ten minutes).
    expect(actions.some((a) => a.refresh)).toBe(g.case.id === "proxy.standalone.outdated");
  });

  it("names the proxy as GetContainersStatus looks for it", () => {
    expect(tcpProxyName(DB, true)).toBe(`coolify-proxy_${DB}`);
    expect(tcpProxyName(DB, false)).toBe(`${DB}-proxy`);
  });

  it("queues the database's proxy job, and claims a refresh once in ten minutes", async () => {
    const created = new Set<string>();
    const params: unknown[] = [];
    const workflow = {
      create: async (o: { id: string; params: unknown }) => {
        if (created.has(o.id)) throw new Error("instance already exists");
        created.add(o.id);
        params.push(o.params);
      },
    };
    const at = new Date("2026-11-20T10:11:12Z");
    const org = "00000000-0000-4000-8000-00000000000a";
    expect(await dispatchDatabaseProxyJob(workflow, org, { job: "proxy-start", uuid: DB, refresh: false }, at)).toBe(true);
    expect(params[0]).toEqual({ orgId: org, resource: "database", job: "proxy-start", uuid: DB, dockerCleanup: false });
    expect(await dispatchDatabaseProxyJob(workflow, org, { job: "proxy-start", uuid: DB, refresh: true }, at)).toBe(true);
    // The same window: claimed already.
    expect(await dispatchDatabaseProxyJob(workflow, org, { job: "proxy-start", uuid: DB, refresh: true }, new Date(at.getTime() + 60_000))).toBe(false);
    expect(await dispatchDatabaseProxyJob(workflow, org, { job: "proxy-start", uuid: DB, refresh: true }, new Date(at.getTime() + 600_000))).toBe(true);
    expect(await dispatchDatabaseProxyJob(workflow, org, { job: "proxy-stop", uuid: DB, refresh: false }, at)).toBe(true);
    expect(await dispatchDatabaseProxyJob(undefined, org, { job: "proxy-stop", uuid: DB, refresh: false }, at)).toBe(false);
  });

  it("leaves applications', previews' and services' containers alone", () => {
    const containers: ProxyCheckContainer[] = [
      { name: "a", labels: { "coolify.applicationUuid": DB, "com.docker.compose.service": DB } },
      { name: "b", labels: { "coolify.type": "service", "com.docker.compose.service": DB } },
      { name: "c", labels: { "com.docker.compose.service": DB, "com.docker.compose.oneoff": "True" } },
    ];
    expect(databaseProxyActions(containers, [database(true)], false)).toEqual([]);
  });
});
