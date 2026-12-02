// DP-147: the restart limit of the scheduled status check (servers/status-check.ts) — GetContainersStatus's
// RestartCountTracker::evaluate() with max_restart_count, the claim of restart_limit_reached, StopApplication (kept
// containers, kept counters) or StopServiceApplication, and RestartLimitReached once — over the API fixture's database
// (PGlite, migrations at head) and a fake SSH executor that plays the server's containers and records the stops.
// A deployment or a manual start resets the counters (DP-56/DP-134/DP-140), which the next limit needs.
import { checkServerOnce, containersStatusChanges, restartLimitReached, serverContainersScript, type ServerCheckDeps, type ServerContainer } from "@deploy-core-worker/servers/status-check";
import { stopApplication } from "@deploy-core-worker/applications/stop";
import { freeployContext } from "@deploy-core-worker/handlers/notifications";
import type { Env } from "@deploy-core-worker/env";
import type { ExecutorFetch } from "@deploy-core-worker/executor";
import type { Notification } from "@deploy-core-worker/notifications/notification";
import { listServerMonitoredResources, withOrg } from "@saas/db/deploy";
import type { SqlExecutor, TransactionalSqlExecutor } from "@saas/db/hyperdrive";
import { fixtureDatabase, ORG_UUID, TEST_KEK, type FixtureDatabase } from "./api-v1-database.js";

const ORG = ORG_UUID[1]!;
const APP = "a1parityimageapp00000001";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const env = { ENVIRONMENT: "test", DEPLOY_CONSOLE_URL: "https://stage.freeploy.io" } as Env;

const restarting = { Status: "restarting", Restarting: true, ExitCode: 0 };
const exited = { Status: "exited", Running: false, ExitCode: 0 };
const appContainer = (state: object, restartCount: number): ServerContainer => ({
  name: `${APP}-120000000000`,
  state: state as ServerContainer["state"],
  labels: { "coolify.managed": "true", "coolify.type": "application", "coolify.applicationUuid": APP, "coolify.pullRequestId": "0", "com.docker.compose.service": APP },
  restartCount,
});

interface Server {
  containers: ServerContainer[];
  scripts: string[];
  stopFails?: boolean;
}

/** The server: the check's batch answers its containers; `docker ps` of the application lists its container; stops are recorded. */
function fakeExecutor(server: Server): ExecutorFetch {
  return async (_path, init) => {
    const script = (JSON.parse(init.body) as { commands: string[] }).commands.join("\n");
    const lines: string[] = [];
    let code = 0;
    if (script === serverContainersScript()) {
      lines.push(`server_containers=${server.containers.length}`, ...server.containers.map((c) => JSON.stringify({ Name: `/${c.name}`, State: c.state, Labels: c.labels, RestartCount: c.restartCount })));
    } else {
      server.scripts.push(script);
      if (script.startsWith("docker ps -a")) for (const c of server.containers) lines.push(JSON.stringify({ ID: c.name.slice(0, 12), Names: c.name, Labels: Object.entries(c.labels).map(([k, v]) => `${k}=${String(v)}`).join(",") }));
      if (script.startsWith("docker stop") && server.stopFails) code = 1;
    }
    const events = [{ t: "hostkey", key: KEY }, ...lines.map((line) => ({ t: "out", line })), ...(code ? [{ t: "err", line: "Error response from daemon: cannot stop container" }] : []), { t: "exit", code }];
    return new Response(events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };
}

const rows = async (db: TransactionalSqlExecutor, sql: string, params: unknown[] = []) => withOrg(db, ORG, async (tx: SqlExecutor) => (await tx.execute(sql, params)).rows as Array<Record<string, unknown>>);

function depsOf(db: TransactionalSqlExecutor, server: Server) {
  const sent: Notification[] = [];
  const deps: ServerCheckDeps = {
    db: () => ({ ...db, dispose: async () => undefined }) as TransactionalSqlExecutor & { dispose(): Promise<void> },
    executorFetch: () => fakeExecutor(server),
    secret: TEST_KEK,
    ctx: freeployContext(env),
    notify: async (_org, n) => void sent.push(n),
    enabledChannels: async () => ["discord"] as never,
  };
  return { deps, sent };
}

/** Server 1 usable; the image application running with a restart limit of 3; nothing else on it running. */
async function world(db: TransactionalSqlExecutor, maxRestartCount: number) {
  await rows(db, "UPDATE deploy.server_settings SET is_reachable = true, is_usable = true, force_disabled = false WHERE server_id = 1");
  await rows(db, "UPDATE deploy.applications SET status = CASE WHEN uuid = $1 THEN 'running:healthy' ELSE 'exited' END, restart_count = 0, restart_limit_reached = false, max_restart_count = $2", [APP, maxRestartCount]);
  for (const t of ["standalone_postgresqls", "standalone_redis", "standalone_mongodbs", "standalone_mysqls", "standalone_mariadbs", "standalone_keydbs", "standalone_dragonflies", "standalone_clickhouses", "service_applications", "service_databases", "application_previews"]) {
    await rows(db, `UPDATE deploy.${t} SET status = 'exited'`);
  }
}

const application = async (db: TransactionalSqlExecutor) => (await rows(db, "SELECT status, restart_count, restart_limit_reached, container_present, last_restart_type FROM deploy.applications WHERE uuid = $1", [APP]))[0]!;
const PARAMS = { orgId: ORG, serverId: "1" };

let fixture: FixtureDatabase;
beforeAll(async () => {
  fixture = await fixtureDatabase();
}, 120_000);
afterAll(async () => fixture?.pg.close());

describe("RestartCountTracker's limit", () => {
  it("is reached when a limit is set and the containers restarted that often", () => {
    expect(restartLimitReached(3, 3)).toBe(true);
    expect(restartLimitReached(4, 3)).toBe(true);
    expect(restartLimitReached(2, 3)).toBe(false);
    expect(restartLimitReached(10, 0)).toBe(false);
    expect(restartLimitReached(10, null)).toBe(false);
  });

  it("an application at its limit is named, with whether a container still runs", async () => {
    await fixture.inCase(async (db) => {
      await world(db, 3);
      const resources = await withOrg(db, ORG, (tx) => listServerMonitoredResources(tx, 1));
      const changes = containersStatusChanges([appContainer(restarting, 3)], resources);
      expect(changes.restartLimited.map((r) => [r.resource.uuid, r.restartCount, r.stillRunning])).toEqual([[APP, 3, true]]);
      expect(containersStatusChanges([appContainer(restarting, 2)], resources).restartLimited).toEqual([]);
    });
  });

  it("a service application at its limit is stopped instead of aggregated", async () => {
    await fixture.inCase(async (db) => {
      await world(db, 0);
      await rows(db, "UPDATE deploy.service_applications SET max_restart_count = 2, status = 'running:healthy'");
      const resources = await withOrg(db, ORG, (tx) => listServerMonitoredResources(tx, 1));
      const part = resources.find((r) => r.kind === "service_application")!;
      const container: ServerContainer = {
        name: `${part.name}-${part.service_uuid}`,
        state: restarting as ServerContainer["state"],
        labels: { "coolify.managed": "true", "coolify.type": "service", "coolify.serviceUuid": part.service_uuid, "coolify.service.subType": "application", "coolify.service.subUuid": part.uuid, "com.docker.compose.service": part.name },
        restartCount: 2,
      };
      const changes = containersStatusChanges([container], resources);
      expect(changes.restartLimited.map((r) => r.resource.uuid)).toEqual([part.uuid]);
      expect(changes.updates.find((u) => u.resource === part)!.changes).toEqual({ restart_count: 2, last_restart_at: "now", last_restart_type: "crash" });

      const server: Server = { containers: [container], scripts: [] };
      const { deps, sent } = depsOf(db, server);
      const first = await checkServerOnce(deps, PARAMS);
      expect(server.scripts).toEqual([`docker stop '${part.name}-${part.service_uuid}'`]);
      expect(first.notified).toEqual([`RestartLimitReached:${part.uuid}`]);
      expect(sent.map((n) => n.kind)).toEqual(["RestartLimitReached"]);
      expect((await rows(db, "SELECT status, restart_count, restart_limit_reached FROM deploy.service_applications WHERE id = $1", [part.id]))[0]).toEqual({ status: "exited", restart_count: 2, restart_limit_reached: true });
      // Claimed once: the next check aggregates its status again and stops nothing.
      server.containers = [{ ...container, state: exited as ServerContainer["state"] }];
      await checkServerOnce(deps, PARAMS);
      expect(server.scripts).toHaveLength(1);
      expect(sent).toHaveLength(1);
    });
  });
});

describe("the check stops an application at its restart limit", () => {
  it("claims the limit, stops the containers without removing them, keeps the counters, and tells the team once", async () => {
    await fixture.inCase(async (db) => {
      await world(db, 3);
      const server: Server = { containers: [appContainer(restarting, 3)], scripts: [] };
      const { deps, sent } = depsOf(db, server);
      const result = await checkServerOnce(deps, PARAMS);
      expect(result.notified).toEqual([`RestartLimitReached:${APP}`]);
      expect(sent.map((n) => n.kind)).toEqual(["RestartLimitReached"]);
      expect(server.scripts[0]).toMatch(/^docker ps -a /);
      expect(server.scripts.slice(1)).toEqual([`docker stop --time=30 '${APP}-120000000000'`]);
      expect(await application(db)).toEqual({ status: "exited", restart_count: 3, restart_limit_reached: true, container_present: true, last_restart_type: "crash" });
      // RestartLimitReached names the count it stopped at.
      expect(JSON.stringify(sent[0]!.toWebhook())).toContain('"restart_count":3');

      // The container stays exited: the limit is reached but held, nothing is stopped or sent again, and the
      // stopped application is not reported as crashed.
      server.containers = [appContainer(exited, 3)];
      server.scripts = [];
      const again = await checkServerOnce(deps, PARAMS);
      expect(server.scripts).toEqual([]);
      expect(again.notified).toEqual([]);
      expect(again.stopped).toEqual([]);
      expect(sent).toHaveLength(1);
      expect(await application(db)).toMatchObject({ status: "exited", restart_limit_reached: true });
    });
  });

  it("stops again while a container still runs, without a second notification", async () => {
    await fixture.inCase(async (db) => {
      await world(db, 3);
      const server: Server = { containers: [appContainer(restarting, 4)], scripts: [], stopFails: true };
      const { deps, sent } = depsOf(db, server);
      await checkServerOnce(deps, PARAMS);
      expect(sent).toHaveLength(1);
      // The stop failed: the application keeps its containers' status, and the next check stops it again.
      expect((await application(db)).restart_limit_reached).toBe(true);
      server.stopFails = false;
      server.scripts = [];
      await checkServerOnce(deps, PARAMS);
      expect(server.scripts.filter((s) => s.startsWith("docker stop"))).toHaveLength(1);
      expect(sent).toHaveLength(1);
      expect((await application(db)).status).toBe("exited");
    });
  });

  it("without a limit (max_restart_count 0, Coolify's default) nothing is stopped", async () => {
    await fixture.inCase(async (db) => {
      await world(db, 0);
      const server: Server = { containers: [appContainer(restarting, 25)], scripts: [] };
      const { deps, sent } = depsOf(db, server);
      await checkServerOnce(deps, PARAMS);
      expect(server.scripts).toEqual([]);
      expect(sent).toEqual([]);
      expect(await application(db)).toMatchObject({ restart_count: 25, restart_limit_reached: false, last_restart_type: "crash" });
    });
  });
});

describe("StopApplication for the restart limit", () => {
  it("keeps the counters and the containers when asked; a manual stop resets them", async () => {
    const remote = async (commands: string[]) => (commands[0]!.startsWith("docker ps") ? JSON.stringify({ ID: "c1", Names: "web-1", Labels: "coolify.pullRequestId=0" }) : "");
    const target = { uuid: "u", build_pack: "dockerimage", stop_grace_period: null, server_name: "s", server_ip: "203.0.113.10", server_is_reachable: true, server_is_usable: true, server_force_disabled: false, server_is_swarm_manager: false, server_is_swarm_worker: false, server_docker_version: null } as unknown as Parameters<typeof stopApplication>[1];
    expect((await stopApplication(remote, target, { resetRestartCount: false, removeContainers: false })).state).toEqual({ status: "exited", container_present: true });
    expect((await stopApplication(remote, target)).state).toEqual({ status: "exited", container_present: false, restart_count: 0, last_restart_at: null, last_restart_type: null, restart_limit_reached: false });
  });
});
